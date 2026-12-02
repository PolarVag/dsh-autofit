// Turns a classified project into structured facts the planner and emitter need.
// Read-only: everything here is discovery, never modification.
import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { dirExists, fileExists, isPlainObject, readJson } from '../util.js';

const MAX_TEXT = 400_000;

async function readText(file) {
  try {
    return (await readFile(file, 'utf8')).slice(0, MAX_TEXT);
  } catch {
    return null;
  }
}

function normalizeAuthor(author) {
  if (!author) return null;
  if (typeof author === 'string') return author;
  if (isPlainObject(author)) {
    return [author.name, author.email && `<${author.email}>`, author.url && `(${author.url})`]
      .filter(Boolean)
      .join(' ')
      .trim() || null;
  }
  return null;
}

function repoUrl(repository) {
  if (!repository) return null;
  if (typeof repository === 'string') return repository;
  if (isPlainObject(repository)) return repository.url ?? null;
  return null;
}

function authorNameOf(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return raw.replace(/<[^>]*>/g, '').replace(/\([^)]*\)/g, '').trim() || raw;
  if (isPlainObject(raw) && typeof raw.name === 'string') return raw.name;
  return null;
}

function parseCommanderCommands(source) {
  const found = [];
  if (!source) return found;
  const commandRe = /\.command\s*\(\s*['"`]([^'"`]+)['"`]/g;
  let m;
  while ((m = commandRe.exec(source))) found.push({ id: m[1], description: '' });
  // Pair each command with the description text declared right after it.
  for (const cmd of found) {
    const idx = source.indexOf(`'${cmd.id}'`) >= 0 ? source.indexOf(`'${cmd.id}'`) : source.indexOf(`"${cmd.id}"`);
    if (idx >= 0) {
      const near = source.slice(idx, idx + 400);
      const desc = near.match(/\.description\s*\(\s*['"`]([^'"`]{1,200})['"`]/);
      if (desc) cmd.description = desc[1];
    }
  }
  const optionRe = /\.option\s*\(\s*['"`]([^'"`]+)['"`]\s*(?:,\s*['"`]([^'"`]{1,160})['"`])?/g;
  while ((m = optionRe.exec(source))) {
    // `-n, --name <name>` → prefer the long flag: it is what an argv caller uses.
    const tokens = m[1].split(/[\s,|]+/).filter((t) => t.startsWith('-'));
    const longFlag = tokens.find((t) => t.startsWith('--'));
    const id = longFlag ?? tokens[0] ?? m[1];
    found.push({ id, description: m[2] ?? '' });
  }
  return found;
}

function normalizeContributions(contributes) {
  const out = { commands: [], configuration: null, views: [] };
  if (!isPlainObject(contributes)) return out;
  if (Array.isArray(contributes.commands)) {
    for (const cmd of contributes.commands) {
      if (isPlainObject(cmd) && typeof cmd.command === 'string') {
        out.commands.push({ id: cmd.command, description: cmd.title ?? '' });
      }
    }
  }
  if (contributes.configuration) out.configuration = contributes.configuration;
  for (const key of ['views', 'menus', 'keybindings']) {
    if (contributes[key]) out.views.push(key);
  }
  return out;
}

async function listHtml(root, rel = '', depth = 0, acc = []) {
  if (depth > 3) return acc;
  let entries;
  try {
    entries = await readdir(join(root, rel), { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (['node_modules', '.git', 'dist', 'build'].includes(entry.name)) continue;
      await listHtml(root, relPath, depth + 1, acc);
    } else if (/\.html?$/i.test(entry.name)) {
      acc.push(relPath);
    }
  }
  return acc;
}

async function findLicense(root) {
  let entries = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const hit = entries.find((e) => e.isFile() && /^(licen[cs]e|copying)(\.[a-z]+)?$/i.test(e.name));
  return hit ? hit.name : null;
}

/**
 * @returns {Promise<object>} ProjectFacts
 */
export async function analyzeProject(rootDir, kind, { log = () => {} } = {}) {
  const pkg = (await readJson(join(rootDir, 'package.json'))) ?? {};
  const facts = {
    rootDir,
    kind,
    name: typeof pkg.name === 'string' ? pkg.name : basename(rootDir),
    version: typeof pkg.version === 'string' ? pkg.version : '0.1.0',
    description: typeof pkg.description === 'string' ? pkg.description : '',
    label: typeof pkg.displayName === 'string' && pkg.displayName ? pkg.displayName : null,
    main: typeof pkg.main === 'string' ? pkg.main : null,
    bin: [],
    commands: [],
    configSchema: null,
    views: [],
    uiAssets: [],
    license: typeof pkg.license === 'string' ? pkg.license : null,
    licenseFile: await findLicense(rootDir),
    author: null,
    authorRaw: pkg.author ?? null,
    authorName: null,
    contributors: Array.isArray(pkg.contributors) ? pkg.contributors : [],
    repository: repoUrl(pkg.repository),
    homepage: typeof pkg.homepage === 'string' ? pkg.homepage : null,
    unmapped: [],
  };
  facts.author = normalizeAuthor(pkg.author);
  facts.authorName = authorNameOf(pkg.author);
  // VS Code extensions identify their author with `publisher` instead of `author`;
  // dropping it would lose the original signature, so use it as the author identity.
  if (!facts.author && kind === 'vscode-ext' && typeof pkg.publisher === 'string' && pkg.publisher.trim()) {
    facts.author = pkg.publisher.trim();
    facts.authorRaw = facts.author;
    facts.authorName = facts.author;
    facts.signatureNote = `原作者取自扩展清单的 publisher 字段（${facts.author}）`;
  }
  if (pkg.displayName) facts.label = pkg.displayName;

  // --- bin -----------------------------------------------------------------
  if (typeof pkg.bin === 'string') {
    facts.bin.push({ name: facts.name, path: pkg.bin.replaceAll('\\', '/') });
  } else if (isPlainObject(pkg.bin)) {
    for (const [name, rel] of Object.entries(pkg.bin)) {
      if (typeof rel === 'string') facts.bin.push({ name, path: rel.replaceAll('\\', '/') });
    }
  }

  // --- kind specific -------------------------------------------------------
  if (kind === 'vscode-ext') {
    const contrib = normalizeContributions(pkg.contributes);
    facts.commands = contrib.commands;
    facts.configSchema = contrib.configuration;
    facts.views = contrib.views;
    if (pkg.activationEvents) facts.views.push('activationEvents');
    const extEntry = typeof pkg.main === 'string' ? pkg.main : null;
    const extSrc = extEntry ? await readText(join(rootDir, extEntry)) : null;
    if (extSrc && /vscode\.commands\.registerCommand|registerCommand\s*\(/.test(extSrc)) {
      facts.views.push('registerCommand');
    }
    if (pkg.contributes?.webviews) {
      facts.unmapped.push('webview 面板依赖 VS Code 宿主，无法在 DSH 内原样呈现');
    }
  }

  if (kind === 'cli') {
    const binFiles = facts.bin.length ? facts.bin.map((b) => b.path) : pkg.main ? [pkg.main] : [];
    for (const rel of binFiles) {
      const src = await readText(join(rootDir, rel));
      const parsed = parseCommanderCommands(src);
      if (!parsed.length) continue;
      facts.commands.push(...parsed);
    }
    const seen = new Set();
    facts.commands = facts.commands.filter((c) => {
      if (!c.id || seen.has(c.id)) return false;
      seen.add(c.id);
      return true;
    });
    if (!facts.commands.length) facts.unmapped.push('未从源码中解析出 CLI 命令（静态解析仅支持 commander/yargs 的 .command/.option 写法）');
  }

  if (kind === 'mcp-server') {
    const mcpJson = await readJson(join(rootDir, 'mcp.json'));
    if (mcpJson?.mcpServers && isPlainObject(mcpJson.mcpServers)) {
      for (const [serverName, conf] of Object.entries(mcpJson.mcpServers)) {
        facts.commands.push({ id: `mcp:${serverName}`, description: isPlainObject(conf) ? String(conf.command ?? '') : '' });
      }
    } else if (pkg.mcp?.servers) {
      facts.commands.push({ id: 'mcp:default', description: 'package.json mcp.servers' });
    } else {
      facts.commands.push({ id: 'mcp:default', description: 'MCP stdio server（入口待推断）' });
    }
    if (!facts.main && !facts.bin.length) {
      facts.unmapped.push('MCP server 入口未在 package.json 声明（缺 main/bin），连接行需人工补');
    }
  }

  if (kind === 'opencode-plugin') {
    const entryRel = facts.main || 'index.ts';
    const src = await readText(join(rootDir, entryRel));
    facts.entryFile = entryRel;
    facts.typescript = /\.(?:ts|tsx)$/.test(entryRel);
    if (!src) {
      facts.unmapped.push(`插件入口 ${entryRel} 读不到，无法确定 hook 表`);
    } else {
      // export const FormatTables: Plugin = async (...) => ({ ... })
      const exportMatch = src.match(/export\s+const\s+([A-Za-z_$][\w$]*)\s*:\s*Plugin\b/);
      facts.pluginExport = exportMatch?.[1] ?? null;
      if (!facts.pluginExport) facts.unmapped.push('未识别出 OpenCode 插件导出名（既不是 `export const X: Plugin`）');

      // Hook table keys: `"experimental.text.complete": async (input, output) =>`.
      const hooks = [];
      const hookRe = /["']?(experimental\.[\w.]+|tool\.execute\.(?:before|after)|chat\.(?:message|params)|permission\.ask|event|command\.execute\.before)["']?\s*:\s*(?:async\s*)?(?:function\s*)?\(/g;
      let hit;
      while ((hit = hookRe.exec(src))) if (!hooks.includes(hit[1])) hooks.push(hit[1]);
      facts.hooks = hooks;

      // Only text-transform hooks can be called by a tool; the rest need a live agent loop.
      const textHooks = hooks.filter((name) => name === 'experimental.text.complete' || name.endsWith('.text.transform'));
      facts.callableHooks = textHooks;
      for (const name of hooks) {
        if (textHooks.includes(name)) continue;
        facts.unmapped.push(`hook ${name} 依赖 OpenCode 的会话/工具事件流，DSH 侧无法直接用工具调用，需按事件适配`);
      }
      if (!hooks.length) facts.unmapped.push('未在入口文件中识别到 hook 表（可能用变量或动态形式声明）');
      for (const name of textHooks) {
        facts.commands.push({ id: `hook:${name}`, description: '文本变换 hook' });
      }
      facts.configSchema = isPlainObject(pkg.opencode) ? pkg.opencode : null;
      if (facts.configSchema) facts.unmapped.push('opencode 配置字段仅作记录，DSH 侧未生成对应配置项');
    }
  }

  if (kind === 'dsh-plugin') {
    const clientSrc = (await readText(join(rootDir, 'client.js'))) ?? (await readText(join(rootDir, 'lib', 'client.js')));
    if (clientSrc) {
      const slotRe = /name:\s*['"]([a-zA-Z][\w.-]*)['"]/g;
      const slots = new Set();
      let m;
      while ((m = slotRe.exec(clientSrc))) slots.add(m[1]);
      facts.views = [...slots];
    }
    if (!(await fileExists(join(rootDir, 'cordis.patch.yml')))) {
      facts.unmapped.push('源插件缺 cordis.patch.yml，需补 patch 行才能被 profile 加载');
    }
  }

  if (kind === 'web-app' || kind === 'electron') {
    const html = await listHtml(rootDir);
    const ordered = ['index.html', 'public/index.html', 'dist/index.html', 'src/index.html'];
    html.sort((a, b) => {
      const ia = ordered.indexOf(a);
      const ib = ordered.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    facts.uiAssets = html.map((p) => ({ path: p, url: `/plugin-assets/${p}` }));
    if (!html.length) facts.unmapped.push('未找到 HTML 入口，web 面板无内容可托管');
    if (kind === 'electron') facts.unmapped.push('Electron 主进程 API（BrowserWindow/ipcMain）需由适配层按需实现');
  }

  log(`识别为 ${kind}：${facts.name}@${facts.version}，命令 ${facts.commands.length} 条，UI 资产 ${facts.uiAssets.length} 个`);
  return facts;
}

export { dirExists };
