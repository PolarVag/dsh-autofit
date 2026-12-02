// Batch import: archive the source verbatim, rewrite it into a DSH plugin, verify,
// then optionally install. Nothing is executed from the source; nothing is written
// back into the source folder.
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { analyzeProject } from '../engine/analyze.js';
import { detectProject } from '../engine/detect.js';
import { emitBundle } from '../engine/emit.js';
import { installBundle } from '../engine/install.js';
import { buildPlan } from '../engine/plan.js';
import { verifyBundle } from '../engine/verify.js';
import { copyTree, ensureDir, fileExists, nowIso, slugify, writeJson } from '../util.js';
import { applyDecision, detectConflicts, plannedNames } from './conflicts.js';
import { collectDshFacts } from './facts.js';
import { emitSkillBundle } from './skill.js';

function newBatchId() {
  return `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

async function skillFacts(dir, item) {
  const text = await readFile(join(dir, 'SKILL.md'), 'utf8').catch(() => '');
  const fm = {};
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.+)$/.exec(line.trim());
      if (kv) fm[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '').trim();
    }
  }
  return {
    kind: 'skill',
    rootDir: dir,
    name: fm.name || item.name,
    label: fm.name || item.title,
    version: '0.1.0',
    description: fm.description || '',
    author: fm.author || null,
    authorRaw: fm.author || null,
    authorName: fm.author || null,
    contributors: [],
    repository: fm.repository || null,
    license: fm.license || null,
    licenseFile: null,
    commands: [],
    uiAssets: [],
    unmapped: [],
  };
}

function skillPlan({ names, facts, requirement }) {
  return {
    targetName: names.targetName,
    slug: names.slug,
    panelId: names.panelId,
    toolNames: names.tools,
    kind: 'skill',
    requirement,
    modules: [
      { source: 'SKILL.md', target: 'tool', how: '把技能说明注册成 DSH 工具（只读原文，不改写）', risk: 'low' },
    ],
    unmapped: [],
    notes: ['技能文本逐字节保留在 vendor/SKILL.md'],
    labels: {
      title: names.title,
      description: facts.description || `由技能「${facts.name}」导入的 DSH 插件（原说明见 vendor/SKILL.md）`,
    },
  };
}

/**
 * @param {{items:Array<{path:string,name:string,title:string,kind:string,agentLabel?:string,decision?:'keep'|'rename'|'skip',requirement?:string}>, outputRoot:string, profileDir:string, autoInstall?:boolean, log?:(line:string)=>void}} options
 */
export async function importBatch({ items, outputRoot, profileDir, autoInstall = true, log = () => {} }) {
  const list = Array.isArray(items) ? items.filter((item) => item?.path) : [];
  if (!list.length) throw new Error('没有勾选任何插件');

  const batchId = newBatchId();
  const batchDir = join(dirname(outputRoot), 'import', batchId);
  const rawRoot = join(batchDir, 'raw');
  const pkgRoot = join(batchDir, 'packages');
  await ensureDir(rawRoot);
  await ensureDir(pkgRoot);

  const dsh = await collectDshFacts(profileDir);
  const taken = {
    packages: new Set(dsh.packages.map((p) => p.name)),
    tools: new Set(dsh.toolNames),
    sidebars: new Set(dsh.sidebarIds),
  };

  const results = [];
  for (const item of list) {
    const baseName = item.name || item.title || basename(item.path);
    const slug = slugify(baseName);
    const entry = {
      path: item.path,
      slug,
      agent: item.agentLabel ?? null,
      name: item.name ?? slug,
      title: item.title ?? item.name ?? slug,
      kind: item.kind ?? null,
      decision: item.decision ?? 'rename',
      status: 'pending',
      targetName: null,
      dir: null,
      rawDir: null,
      conflicts: [],
      notes: [],
      error: null,
      installed: false,
    };
    results.push(entry);
    try {
      entry.rawDir = join(rawRoot, slug);
      log(`另存为：${item.path} → ${entry.rawDir}`);
      await copyTree(item.path, entry.rawDir, { skip: (name) => name === '.dsh-autofit' });

      let kind = item.kind;
      let facts;
      // A bare directory holding only SKILL.md is a skill even when the caller did
      // not say so (the panel sends kind, the tool call may not).
      if (!kind && (await fileExists(join(entry.rawDir, 'SKILL.md')))) kind = 'skill';
      if (kind === 'skill') {
        entry.kind = 'skill';
        facts = await skillFacts(entry.rawDir, item);
      } else {
        const detection = await detectProject(entry.rawDir);
        if (detection.kind === 'unknown') {
          throw new Error(`无法识别项目类型：${detection.evidence.length ? detection.evidence.join('；') : '没有清单文件'}`);
        }
        kind = detection.kind;
        entry.kind = kind;
        facts = await analyzeProject(entry.rawDir, kind, { log: (line) => log('  ' + line) });
        if (facts.signatureNote) entry.notes.push(facts.signatureNote);
      }

      const planned = plannedNames({ slug, kind, title: entry.title, commands: facts.commands, name: entry.name });
      const conflicts = detectConflicts(planned, {
        packages: [...taken.packages].map((name) => ({ name })),
        toolNames: [...taken.tools],
        sidebarIds: [...taken.sidebars],
      });
      entry.conflicts = conflicts;
      const names = applyDecision({ planned, conflicts, decision: entry.decision, taken });
      entry.notes.push(...(names.notes ?? []));
      if (names.skipped) {
        entry.status = 'skipped';
        entry.targetName = null;
        log(`跳过：${entry.name}`);
        continue;
      }
      if (kind === 'dsh-plugin' && names.panelId !== planned.panelId) {
        names.panelId = planned.panelId;
        entry.notes.push('继承模式不改源插件源码，侧栏 id 无法自动改名（冲突未消除）');
      }

      const plan = kind === 'skill'
        ? skillPlan({ names, facts, requirement: item.requirement ?? '' })
        : buildPlan({ kind, facts, requirement: item.requirement ?? '', targetName: names.targetName, slug: names.slug });
      if (kind !== 'skill') {
        plan.panelId = names.panelId;
        plan.toolNames = names.tools;
      }
      plan.labels = { ...plan.labels, title: names.title };
      entry.title = names.title;
      entry.targetName = names.targetName;

      const outDir = join(pkgRoot, names.slug);
      log(`改写：${entry.name} → ${names.targetName}（${outDir}）`);
      const provenance = {
        localPath: item.path,
        sourceUrl: item.sourceUrl ?? null,
        agentLabel: item.agentLabel ?? null,
        generatedAt: nowIso(),
        confidence: 'high',
      };
      if (kind === 'skill') {
        await emitSkillBundle({
          outDir,
          plan,
          facts,
          provenance,
          skillFile: join(entry.rawDir, 'SKILL.md'),
        });
      } else {
        await emitBundle({ outDir, plan, facts, sourceRoot: entry.rawDir, provenance });
      }

      const verdict = await verifyBundle({ outDir, expect: { name: names.targetName, kind } });
      entry.notes.push(...verdict.warnings);
      if (!verdict.ok) throw new Error(`校验未通过：${verdict.errors.join('；')}`);

      entry.targetName = names.targetName;
      entry.dir = outDir;
      taken.packages.add(names.targetName);
      for (const tool of names.tools) taken.tools.add(tool);
      taken.sidebars.add(names.panelId);

      if (autoInstall) {
        const install = await installBundle({ pkgDir: outDir, profileDir, name: names.targetName });
        entry.installed = Boolean(install.ok);
        entry.notes.push(install.message);
        if (!install.ok) entry.status = 'installed-failed';
      }
      entry.status = entry.status === 'installed-failed' ? entry.status : 'done';
      log(`完成：${names.targetName}（校验通过${entry.installed ? '，已安装' : '，未安装'}）`);
    } catch (error) {
      entry.status = 'failed';
      entry.error = error?.message || String(error);
      log(`失败：${entry.name} — ${entry.error}`);
    }
  }

  const summary = {
    batchId,
    dir: batchDir,
    rawRoot,
    packageRoot: pkgRoot,
    total: results.length,
    done: results.filter((r) => r.status === 'done').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    failed: results.filter((r) => r.status === 'failed' || r.status === 'installed-failed').length,
    needsRestart: results.some((r) => r.installed),
    conflicts: results.filter((r) => r.conflicts.length).length,
  };
  await writeJson(join(batchDir, 'batch.json'), { generatedAt: nowIso(), profileDir, summary, items: results });
  log(`批次完成：${summary.done} 个成功，${summary.skipped} 个跳过，${summary.failed} 个失败`);
  return { ...summary, items: results, dsh: { toolCount: dsh.toolNames.length, sidebarIds: dsh.sidebarIds } };
}

