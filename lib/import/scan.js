// Discovery of other agent software installed on this machine, and of the
// plugin-shaped things inside them. Read-only: a scan never executes third-party
// code and never writes outside the AutoFit workspace.
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { dirExists, fileExists, readJson, slugify } from '../util.js';
import { detectConflicts, plannedNames } from './conflicts.js';
import { collectDshFacts, namesFromToolTexts } from './facts.js';

const MAX_PER_ROOT = 300;

function home() {
  return process.env.USERPROFILE || homedir();
}
function appData() {
  return process.env.APPDATA || join(home(), 'AppData', 'Roaming');
}
function localAppData() {
  return process.env.LOCALAPPDATA || join(home(), 'AppData', 'Local');
}

/**
 * Where each agent keeps its plugins/extensions. `mode` decides how entries are
 * enumerated; `kindHint` is only a hint — the real kind is read from metadata.
 */
export function agentRegistry({ home: homeOverride, appData: appDataOverride } = {}) {
  const h = homeOverride || home();
  const a = appDataOverride || appData();
  const l = appDataOverride ? join(appDataOverride, '..', 'Local') : localAppData();
  return [
    {
      id: 'claude-code',
      label: 'Claude Code',
      software: 'Anthropic Claude Code',
      roots: [
        { path: join(h, '.claude', 'plugins'), mode: 'plugin-dir' },
        { path: join(h, '.claude', 'skills'), mode: 'skill-dir' },
      ],
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      software: 'Anthropic Claude Desktop',
      roots: [{ path: join(a, 'Claude', 'claude_desktop_config.json'), mode: 'mcp-json' }],
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      software: 'OpenAI Codex',
      roots: [
        { path: join(h, '.codex', 'plugins'), mode: 'plugin-dir' },
        { path: join(h, '.codex', 'skills'), mode: 'skill-dir' },
      ],
    },
    {
      id: 'copilot',
      label: 'GitHub Copilot CLI',
      software: 'GitHub Copilot',
      roots: [{ path: join(h, '.copilot', 'installed-plugins'), mode: 'plugin-dir' }],
    },
    {
      id: 'vscode',
      label: 'VS Code',
      software: 'Visual Studio Code',
      roots: [{ path: join(h, '.vscode', 'extensions'), mode: 'ext-dir' }],
    },
    {
      id: 'cursor',
      label: 'Cursor',
      software: 'Cursor',
      roots: [
        { path: join(h, '.cursor', 'extensions'), mode: 'ext-dir' },
        { path: join(h, '.cursor', 'mcp.json'), mode: 'mcp-json' },
      ],
    },
    {
      id: 'windsurf',
      label: 'Windsurf',
      software: 'Codeium Windsurf',
      roots: [
        { path: join(h, '.windsurf', 'extensions'), mode: 'ext-dir' },
        { path: join(h, '.codeium', 'windsurf', 'extensions'), mode: 'ext-dir' },
      ],
    },
    {
      id: 'trae',
      label: 'Trae',
      software: 'ByteDance Trae',
      roots: [
        { path: join(h, '.trae', 'extensions'), mode: 'ext-dir' },
        { path: join(a, 'Trae', 'extensions'), mode: 'ext-dir' },
      ],
    },
    {
      id: 'qoder',
      label: 'Qoder',
      software: 'Alibaba Qoder',
      roots: [{ path: join(h, '.qoder', 'extensions'), mode: 'ext-dir' }],
    },
    {
      id: 'kiro',
      label: 'Kiro',
      software: 'AWS Kiro',
      roots: [{ path: join(h, '.kiro', 'extensions'), mode: 'ext-dir' }],
    },
    {
      id: 'zed',
      label: 'Zed',
      software: 'Zed',
      roots: [
        { path: join(l, 'Zed', 'extensions'), mode: 'ext-dir' },
        { path: join(a, 'Zed', 'extensions', 'installed'), mode: 'ext-dir' },
      ],
    },
    {
      id: 'jetbrains',
      label: 'JetBrains IDE',
      software: 'JetBrains',
      roots: [{ path: join(a, 'JetBrains'), mode: 'jar-dir' }],
    },
    {
      id: 'npm-global',
      label: 'npm 全局包',
      software: 'Node.js 全局安装',
      roots: [
        { path: join(a, 'npm', 'node_modules'), mode: 'node-modules' },
        { path: join(h, '.bun', 'install', 'global', 'node_modules'), mode: 'node-modules' },
      ],
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      software: 'OpenCode',
      roots: [{ path: join(h, '.config', 'opencode'), mode: 'plugin-dir' }],
    },
  ];
}

function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text ?? '');
  if (!match) return {};
  const out = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.+)$/.exec(line.trim());
    if (kv) out[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '').trim();
  }
  return out;
}

async function readSkill(dir) {
  const file = join(dir, 'SKILL.md');
  if (!(await fileExists(file))) return null;
  const text = await readFile(file, 'utf8').catch(() => '');
  const fm = frontMatter(text);
  return { name: fm.name || basename(dir), description: fm.description || '', hasSkill: true };
}

async function readManifest(dir) {
  const file = join(dir, 'package.json');
  if (!(await fileExists(file))) return null;
  return readJson(file).catch(() => null);
}

function kindOf(pkg, mode) {
  if (mode === 'ext-dir') return 'vscode-ext';
  if (pkg) {
    if (pkg.dsh || pkg.cordis || pkg.name?.startsWith('@deepseek-ai/')) return 'dsh-plugin';
    if (pkg.mcp || pkg.name?.includes('mcp')) return 'mcp-server';
    if (pkg.engines?.vscode || Array.isArray(pkg.contributes?.commands)) return 'vscode-ext';
    if (pkg.bin) return 'cli';
  }
  return 'unknown';
}

async function hasCordisPatch(dir) {
  return fileExists(join(dir, 'cordis.patch.yml'));
}

async function cliCommands(dir, pkg) {
  // Commander/yargs definitions live in source; at scan time only the bin name is
  // known, so the preview reports a tool-name prefix instead of exact names.
  const bin = typeof pkg?.bin === 'string' ? [pkg.bin] : Object.values(pkg?.bin ?? {}).filter((v) => typeof v === 'string');
  return bin;
}

async function sourceToolNames(dir, pkg) {
  const candidates = [];
  if (pkg && typeof pkg.main === 'string') candidates.push(pkg.main);
  candidates.push('index.js', 'lib/index.js');
  for (const rel of candidates) {
    const file = join(dir, rel);
    if (!(await fileExists(file))) continue;
    const text = await readFile(file, 'utf8').catch(() => '');
    const names = namesFromToolTexts([text]);
    if (names.length) return names;
  }
  return [];
}

/**
 * Cheap preview of one candidate: metadata + the names it would take + conflicts.
 * The real pipeline (detect → analyze → emit) re-runs at import time.
 */
async function preview({ agent, root, dir, mode, dsh }) {
  const pkg = await readManifest(dir);
  const skill = mode === 'skill-dir' ? await readSkill(dir) : null;
  if (!pkg && !skill) return null;

  const kind = skill ? 'skill' : (await hasCordisPatch(dir)) ? 'dsh-plugin' : kindOf(pkg, mode);
  const title = skill?.name || pkg?.displayName || pkg?.name || basename(dir);
  const name = skill?.name || pkg?.name || basename(dir);
  const version = pkg?.version || '';
  const slug = slugify(name);

  let commands = [];
  let toolPrefix = '';
  let tools = [];
  if (kind === 'vscode-ext') {
    commands = (pkg?.contributes?.commands ?? [])
      .map((c) => ({ id: c?.command, title: c?.title }))
      .filter((c) => c.id);
    tools = plannedNames({ slug, kind, title, commands, name }).tools;
  } else if (kind === 'cli') {
    const bins = await cliCommands(dir, pkg);
    toolPrefix = 'autofit_' + slug + '_';
    tools = [];
    if (!bins.length) {
      return {
        candidate: buildCandidate({ agent, root, dir, kind, name, title, version, slug, commands, tools, toolPrefix, selectable: false, reason: '没有 bin 入口，无法确定可执行命令' }),
      };
    }
  } else if (kind === 'dsh-plugin') {
    tools = await sourceToolNames(dir, pkg);
  } else if (kind === 'mcp-server') {
    tools = plannedNames({ slug, kind, title, name }).tools;
  } else if (kind === 'skill') {
    tools = plannedNames({ slug, kind, title, name }).tools;
  }

  const planned = { ...plannedNames({ slug, kind, title, commands, name }), tools, toolPrefix };
  const conflicts = detectConflicts(planned, dsh);
  if (toolPrefix && !conflicts.some((c) => c.klass === 'tool')) {
    const hit = (dsh.toolNames ?? []).find((n) => n.startsWith(toolPrefix));
    if (hit) conflicts.push({ klass: 'tool', key: toolPrefix + '*', existing: hit });
  }
  const selectable = kind !== 'unknown';
  return {
    candidate: buildCandidate({
      agent, root, dir, kind, name, title, version, slug, commands, tools, toolPrefix,
      selectable,
      reason: selectable ? '' : '无法识别为可改造的项目（无 package.json / SKILL.md / cordis.patch.yml）',
      conflicts,
      planned,
      description: skill?.description || pkg?.description || '',
      author: typeof pkg?.author === 'string' ? pkg.author : pkg?.author?.name || '',
      license: pkg?.license || '',
    }),
  };
}

function buildCandidate(base) {
  const { agent, root, dir } = base;
  return {
    id: `${agent.id}:${basename(dir)}`,
    agentId: agent.id,
    agentLabel: agent.label,
    root: root.path,
    mode: root.mode,
    path: dir,
    name: base.name ?? basename(dir),
    title: base.title ?? base.name ?? basename(dir),
    version: base.version ?? '',
    kind: base.kind ?? 'unknown',
    description: base.description ?? '',
    author: base.author ?? '',
    license: base.license ?? '',
    commands: base.commands ?? [],
    tools: base.tools ?? [],
    toolPrefix: base.toolPrefix ?? '',
    selectable: base.selectable !== false,
    reason: base.reason ?? '',
    conflicts: base.conflicts ?? [],
    planned: base.planned ?? null,
  };
}

async function listDirs(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.'))
    .map((e) => join(path, e.name))
    .slice(0, MAX_PER_ROOT);
}

async function enumExtDir(root, agent) {
  const dirs = await listDirs(root.path);
  return dirs.map((dir) => ({ dir, mode: 'ext-dir', source: root.path }));
}

async function enumPluginDir(root, agent) {
  const dirs = await listDirs(root.path);
  return dirs.map((dir) => ({ dir, mode: 'plugin-dir', source: root.path }));
}

async function enumSkillDir(root) {
  const dirs = await listDirs(root.path);
  const out = [];
  for (const dir of dirs) {
    if (await fileExists(join(dir, 'SKILL.md'))) out.push({ dir, mode: 'skill-dir', source: root.path });
  }
  return out;
}

async function enumNodeModules(root) {
  const out = [];
  for (const dir of await listDirs(root.path)) {
    if (basename(dir).startsWith('@')) {
      for (const inner of await listDirs(dir)) {
        if (await fileExists(join(inner, 'package.json'))) out.push({ dir: inner, mode: 'node-modules', source: root.path });
      }
      continue;
    }
    if (await fileExists(join(dir, 'package.json'))) out.push({ dir, mode: 'node-modules', source: root.path });
  }
  return out;
}

async function enumJarDir(root) {
  const entries = await readdir(root.path, { withFileTypes: true }).catch(() => []);
  const jars = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const plugins = join(root.path, entry.name, 'plugins');
    if (!(await dirExists(plugins))) continue;
    for (const jar of await readdir(plugins).catch(() => [])) {
      if (jar.endsWith('.jar')) jars.push(join(plugins, jar));
    }
  }
  return jars.map((dir) => ({ dir, mode: 'jar', source: root.path, unsupported: 'JetBrains 插件是 JAR（Java 字节码），不能直接改写成 DSH 插件' }));
}

async function enumMcpJson(root, agent) {
  const data = await readJson(root.path).catch(() => null);
  const servers = data?.mcpServers ?? {};
  return Object.entries(servers).map(([name, spec]) => ({
    dir: root.path,
    mode: 'mcp-json',
    serverName: name,
    spec,
    unsupported: '声明式 MCP server（command/args），暂不支持打包导入；在 DSH 里配置 MCP 连接即可直接使用',
  }));
}

async function candidatesFor(agent, root, dsh) {
  const exists = await dirExists(root.path).then((ok) => ok || fileExists(root.path));
  if (!exists) return { installed: false, entries: [], candidates: [] };
  let raw = [];
  if (root.mode === 'ext-dir') raw = await enumExtDir(root, agent);
  else if (root.mode === 'plugin-dir') raw = await enumPluginDir(root, agent);
  else if (root.mode === 'skill-dir') raw = await enumSkillDir(root);
  else if (root.mode === 'node-modules') raw = await enumNodeModules(root);
  else if (root.mode === 'jar-dir') raw = await enumJarDir(root);
  else if (root.mode === 'mcp-json') raw = await enumMcpJson(root, agent);

  const candidates = [];
  for (const item of raw) {
    if (item.unsupported) {
      candidates.push(buildCandidate({
        agent, root, dir: item.dir,
        name: item.serverName || basename(item.dir),
        title: item.serverName || basename(item.dir),
        kind: item.mode === 'jar' ? 'jetbrains-jar' : 'mcp-server',
        selectable: false,
        reason: item.unsupported,
      }));
      continue;
    }
    const result = await preview({ agent, root: item, dir: item.dir, mode: item.mode, dsh });
    if (result?.candidate) candidates.push(result.candidate);
  }
  return { installed: true, entries: raw.length, candidates };
}

/**
 * @param {{profileDir?:string}} options
 */
export async function scanAgents({ profileDir, home: homeOverride, appData: appDataOverride } = {}) {
  const dsh = await collectDshFacts(profileDir);
  const agents = [];
  const candidates = [];
  const seen = new Set();

  for (const agent of agentRegistry({ home: homeOverride, appData: appDataOverride })) {
    const roots = [];
    let installed = false;
    for (const root of agent.roots) {
      const found = await candidatesFor(agent, root, dsh);
      if (found.installed) installed = true;
      roots.push({
        path: root.path,
        mode: root.mode,
        exists: found.installed,
        count: found.candidates.length,
      });
      for (const candidate of found.candidates) {
        const key = candidate.path.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push(candidate);
      }
    }
    agents.push({
      id: agent.id,
      label: agent.label,
      software: agent.software,
      installed,
      roots,
      count: candidates.filter((c) => c.agentId === agent.id).length,
    });
  }

  // Never offer DSH itself as an import source: it is the host, not a plugin.
  for (const candidate of candidates) {
    if (/^@deepseek-ai\//.test(candidate.name) || candidate.name === 'dsh') {
      candidate.selectable = false;
      candidate.reason = 'DSH 本体 / 官方内置包，不需要导入';
    }
  }

function compareVersions(a, b) {
  const parse = (value) => String(value || '').split(/[.+-]/).map((part) => parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

  // Two installed versions of one extension: only the newest is worth importing.
  const byExtension = new Map();
  for (const candidate of candidates) {
    if (candidate.kind !== 'vscode-ext' || !candidate.version) continue;
    const list = byExtension.get(candidate.name) ?? [];
    list.push(candidate);
    byExtension.set(candidate.name, list);
  }
  for (const list of byExtension.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => compareVersions(b.version, a.version));
    for (const older of sorted.slice(1)) {
      older.selectable = false;
      older.reason = `同插件的旧版本（${older.version}），只导入最新版 ${sorted[0].version}`;
    }
  }

  // Same planned package name twice in one batch (e.g. the same skill installed in
  // two agents) would install twice and the second wins silently.
  const byName = new Map();
  for (const candidate of candidates) {
    if (candidate.selectable === false) continue;
    const name = candidate.planned?.targetName;
    if (!name) continue;
    const list = byName.get(name) ?? [];
    list.push(candidate);
    byName.set(name, list);
  }
  for (const [name, list] of byName) {
    if (list.length < 2) continue;
    for (const candidate of list) {
      candidate.conflicts = [
        ...candidate.conflicts,
        { klass: 'package', key: name, existing: `本批次重复（${list.length} 个候选都想叫这个名字）` },
      ];
    }
  }

  return {
    scannedAt: new Date().toISOString(),
    profileDir: profileDir ?? null,
    agents,
    candidates: candidates.sort((a, b) => a.agentLabel.localeCompare(b.agentLabel, 'zh') || a.name.localeCompare(b.name)),
    dsh: {
      packageCount: dsh.packages.length,
      toolCount: dsh.toolNames.length,
      sidebarIds: dsh.sidebarIds,
      sampleTools: dsh.toolNames.slice(0, 40),
      notes: dsh.notes,
    },
    summary: {
      installedAgents: agents.filter((a) => a.installed).length,
      candidates: candidates.length,
      selectable: candidates.filter((c) => c.selectable).length,
      conflicted: candidates.filter((c) => c.conflicts.length).length,
    },
  };
}
