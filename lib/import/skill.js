// A Claude/Codex-style skill is a folder with SKILL.md: instructions, not code.
// The honest DSH mapping is a plugin that serves those instructions as a tool —
// the text stays verbatim in vendor/, the tool just hands it to the agent.
import { copyFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ensureDir, fileExists, nowIso, writeJson } from '../util.js';
import { ICON, banner, detailDoc, localeFiles, noticeDoc, outputDef } from '../engine/emit.js';

function indexJs({ plan, facts }) {
  const toolName = plan.toolNames?.[0] ?? ('skill_' + plan.slug).replace(/-/g, '_').slice(0, 60);
  return [
    banner({ authorName: facts.authorName ?? null }, { sourceUrl: '（见 NOTICE）' }),
    '// 源技能是纯文本（SKILL.md），这里只把它作为工具交给智能体，不改一个字。',
    'import { readFile } from \'node:fs/promises\';',
    'import { dirname, join } from \'node:path\';',
    'import { fileURLToPath } from \'node:url\';',
    '',
    'const HERE = dirname(fileURLToPath(import.meta.url));',
    'const SKILL = join(HERE, \'vendor\', \'SKILL.md\');',
    '',
    outputDef(),
    '',
    'export const tools = [',
    '  {',
    '    name: ' + JSON.stringify(toolName) + ',',
    '    description: ' + JSON.stringify(`读取源技能「${plan.labels.title}」的操作说明（SKILL.md 原文）。传 query 可只取相关段落。`) + ',',
    '    parameters: {',
    '      type: \'object\',',
    '      properties: {',
    '        query: { type: \'string\', description: \'可选：只返回包含该关键词的段落\' },',
    '      },',
    '      additionalProperties: false,',
    '    },',
    '    timeoutMs: 20000,',
    '    async execute(args) {',
    '      const text = await readFile(SKILL, \'utf8\');',
    '      const query = String(args?.query || \'\').trim().toLowerCase();',
    '      if (!query) return { ok: true, summary: text.slice(0, 4000), data: { length: text.length, full: text } };',
    '      const hits = text.split(/\\n{2,}/).filter((p) => p.toLowerCase().includes(query));',
    '      return {',
    '        ok: true,',
    '        summary: hits.length ? hits.join(\'\\n\\n\').slice(0, 4000) : \'没有段落包含该关键词\',',
    '        data: { hits: hits.length, full: hits.join(\'\\n\\n\') },',
    '      };',
    '    },',
    '    output: OUTPUT,',
    '  },',
    '];',
    '',
    'export const name = ' + JSON.stringify(plan.slug) + ';',
    'export const inject = [\'tools\'];',
    '',
    '// Cordis 只认 apply(ctx)；inject 必须挂在模块对象上，不能塞进 default 导出。',
    'export function apply(ctx) {',
    '  const service = ctx.tools;',
    '  const register = () => tools.map((def) => service.register(def));',
    '  if (typeof ctx.effect === \'function\') return ctx.effect(register, ' + JSON.stringify('dsh-autofit:' + plan.slug) + ');',
    '  register();',
    '}',
  ].join('\n') + '\n';
}

function skillDetail({ plan, facts, provenance }) {
  return [
    '# ' + plan.labels.title,
    '',
    '> 由 DSH AutoFit 从源技能导入。源技能文本逐字节保留在 `vendor/SKILL.md`。',
    '',
    '## 来源',
    '',
    '- 源：' + (provenance.sourceUrl || provenance.localPath),
    '- 来源软件：' + (provenance.agentLabel || '（未记录）'),
    '- 原作者：' + (facts.authorName || facts.author || '（源未声明）'),
    '- 许可证：' + (facts.license || '（源未声明）'),
    '',
    '## 用法',
    '',
    '插件注册一个工具 `' + (plan.toolNames?.[0] ?? plan.slug) + '`：调用即返回 SKILL.md 原文；',
    '传 `query` 只返回包含该关键词的段落。智能体可直接按说明操作，不再需要手工复制技能文本。',
    '',
    '## 与源技能的差异',
    '',
    '- 没有任何改写：SKILL.md 保持逐字节一致。',
    '- 补的是 DSH 侧包装：包清单、`cordis.patch.yml` 注册行、中英文 `meta`、图标与签名。',
  ].join('\n') + '\n';
}

/**
 * @param {{outDir:string, plan:object, facts:object, provenance:object, skillFile:string}} input
 */
export async function emitSkillBundle({ outDir, plan, facts, provenance, skillFile }) {
  const warnings = [];
  await ensureDir(join(outDir, 'vendor'));
  await ensureDir(join(outDir, 'locale'));
  await ensureDir(join(outDir, 'docs'));

  await copyFile(skillFile, join(outDir, 'vendor', 'SKILL.md'));
  const sourceText = await readFileSafe(skillFile);
  if (sourceText && !/^---\r?\n/.test(sourceText)) {
    warnings.push('源 SKILL.md 没有 frontmatter：meta 说明为空，已用目录名作为标题');
  }

  const hasPanel = false;
  const pkg = {
    name: plan.targetName,
    version: facts.version || '0.1.0',
    private: true,
    type: 'module',
    description: plan.labels.description,
    main: './index.js',
    license: facts.license || 'UNLICENSED',
    author: facts.authorRaw ?? facts.author ?? undefined,
    repository: facts.repository ? { type: 'git', url: facts.repository } : undefined,
    files: ['index.js', 'vendor/', 'docs/', 'locale/', 'icon.svg', 'cordis.patch.yml', 'NOTICE', 'LICENSE', '.dsh-autofit/'],
    exports: { '.': './index.js', './icon': './icon.svg', './locale/*.json': './locale/*.json', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  };
  if (pkg.author === undefined) delete pkg.author;
  if (pkg.repository === undefined) delete pkg.repository;

  await writeJson(join(outDir, 'package.json'), pkg);
  await writeFile(join(outDir, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: auto-fit-' + plan.slug,
    '      name: ' + JSON.stringify(plan.targetName),
    '      config:',
    '        sourceArchive: ".dsh-autofit/manifest.json"',
    '',
  ].join('\n'));
  await writeFile(join(outDir, 'index.js'), indexJs({ plan, facts }));
  for (const [rel, body] of Object.entries(localeFiles({ plan, facts }))) {
    await ensureDir(dirname(join(outDir, rel)));
    await writeFile(join(outDir, rel), JSON.stringify(body, null, 2) + '\n');
  }
  await writeFile(join(outDir, 'icon.svg'), ICON);
  await writeFile(join(outDir, 'docs', 'DETAIL.md'), skillDetail({ plan, facts, provenance }));
  await writeFile(join(outDir, 'NOTICE'), noticeDoc({ plan, facts, provenance, mode: 'skill' }));
  if (facts.licenseFile) {
    const src = await readFileSafe(facts.licenseFile);
    if (src) await writeFile(join(outDir, 'LICENSE'), src);
  }
  await writeJson(join(outDir, '.dsh-autofit', 'manifest.json'), {
    source: provenance.sourceUrl || provenance.localPath || null,
    kind: 'skill',
    mode: 'skill',
    importedFrom: provenance.sourceUrl || provenance.localPath || null,
    importedVia: provenance.agentLabel ?? null,
    generatedAt: provenance.generatedAt || nowIso(),
    target: plan.targetName,
    slug: plan.slug,
    requirement: plan.requirement,
    entry: {
      panelId: null,
      toolNames: [plan.toolNames?.[0] ?? ('skill_' + String(plan.slug ?? 'skill').replace(/-/g, '_')).slice(0, 60)],
    },
    signature: {
      author: facts.authorRaw ?? facts.author ?? null,
      authorName: facts.authorName ?? null,
      repository: facts.repository ?? null,
      license: facts.license ?? null,
      licenseFile: facts.licenseFile ?? null,
    },
  });
  await writeJson(join(outDir, '.dsh-autofit', 'unmapped.json'), { items: plan.unmapped ?? [] });
  await ensureDir(join(outDir, '.dsh-autofit'));
  return { mode: 'skill', warnings, hasPanel };
}

async function readFileSafe(path) {
  if (!path || !(await fileExists(path))) return null;
  const { readFile } = await import('node:fs/promises');
  return readFile(path, 'utf8').catch(() => null);
}
