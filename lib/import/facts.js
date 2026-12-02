// What the running DSH already owns: package names, tool names, sidebar ids.
// The importer compares candidates against this so a batch cannot silently shadow
// an existing plugin. Everything here is heuristic text scanning — plugins are
// never imported to ask them (that would execute third-party code during a scan).
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { dirExists, fileExists, readJson } from '../util.js';

// Ids the web app itself ships with; they are not in any profile plugin.
const CORE_SIDEBAR_IDS = ['plugins', 'dsh-market', 'schedules', 'agent-teams-console', 'dsh-free-search', 'skill-explorer'];

const MAX_SCAN_BYTES = 512 * 1024;

async function readHead(path, limit = MAX_SCAN_BYTES) {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return '';
  try {
    const info = await handle.stat();
    const size = Math.min(Number(info.size) || 0, limit);
    if (!size) return '';
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, 0);
    return buffer.toString('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Resolves the host/client entry files a package.json points at. */
function entriesOf(pkg) {
  const host = typeof pkg.main === 'string' && pkg.main
    ? [pkg.main]
    : pkg.exports && typeof pkg.exports === 'object' && typeof pkg.exports['.'] === 'string'
      ? [pkg.exports['.']]
      : ['index.js'];
  const client = [];
  if (pkg.exports && typeof pkg.exports === 'object') {
    const c = pkg.exports['./client'];
    if (typeof c === 'string') client.push(c);
    else if (c && typeof c === 'object' && typeof c.default === 'string') client.push(c.default);
  }
  if (pkg.dsh?.client && typeof pkg.dsh.client === 'object' && typeof pkg.dsh.client.entry === 'string') {
    client.push(pkg.dsh.client.entry);
  }
  if (!client.length) client.push('client.js', 'lib/client.js');
  return { host, client };
}

function namesFromToolTexts(texts) {
  const names = new Set();
  const accept = (value) => {
    if (!value) return;
    const name = value.trim();
    if (!/^[a-z][a-z0-9_]{2,63}$/.test(name)) return;
    names.add(name);
  };
  for (const text of texts) {
    if (!text) continue;
    // tools.register({ name: 'x' ... }) and sctx.tools.register(defineTool({ name: "x" ...
    for (const match of text.matchAll(/\.register\s*\(\s*(?:defineTool\s*\()?\s*\{?[\s\S]{0,400}?\bname:\s*['"]([^'"]{2,64})['"]/g)) {
      accept(match[1]);
    }
    // tool-shaped object literals: { name: 'x', ..., parameters|inputSchema|description
    for (const match of text.matchAll(/\bname:\s*['"]([a-z][a-z0-9_]{2,63})['"][\s\S]{0,300}?\b(?:parameters|inputSchema|description)\s*:/g)) {
      accept(match[1]);
    }
    for (const block of text.matchAll(/export\s+const\s+TOOLS?\s*=\s*\[([\s\S]{0,20000}?)\n\];/g)) {
      for (const match of block[1].matchAll(/\bname:\s*['"]([^'"]{2,64})['"]/g)) accept(match[1]);
    }
    for (const match of text.matchAll(/\bname:\s*['"](dsh_[a-z0-9_]{2,60})['"]/g)) accept(match[1]);
  }
  return [...names];
}

function idsFromClientTexts(texts) {
  const ids = new Set();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(/sidebar\.panellist['"][\s\S]{0,300}?\bid:\s*['"]([A-Za-z0-9._-]{1,64})['"]/g)) {
      ids.add(match[1]);
    }
    for (const match of text.matchAll(/name:\s*['"]sidebar\.panellist['"]\s*,\s*id:\s*['"]([A-Za-z0-9._-]{1,64})['"]/g)) {
      ids.add(match[1]);
    }
    for (const match of text.matchAll(/name:\s*['"]main['"]\s*,\s*key:\s*['"]([A-Za-z0-9._-]{1,64})['"]/g)) {
      ids.add(match[1]);
    }
  }
  return [...ids];
}

async function safeReadJson(path) {
  return readJson(path).catch(() => null);
}

/**
 * @param {string} profileDir
 * @returns {Promise<{packages: Array<{name:string,dir:string}>, toolNames: string[], sidebarIds: string[], notes: string[]}>}
 */
export async function collectDshFacts(profileDir) {
  const notes = [];
  const packages = new Map();
  if (!(await dirExists(profileDir))) {
    notes.push(`Profile 目录不存在：${profileDir}`);
    return { packages: [], toolNames: [], sidebarIds: [...CORE_SIDEBAR_IDS], notes };
  }
  const profilePkg = await safeReadJson(join(profileDir, 'package.json'));
  if (profilePkg) {
    for (const name of Object.keys(profilePkg.dependencies ?? {})) packages.set(name, { name, dir: null });
    for (const name of profilePkg.dsh?.profile?.bundles ?? []) {
      if (typeof name === 'string' && name) packages.set(name, packages.get(name) ?? { name, dir: null });
    }
  }

  const modulesDir = join(profileDir, 'node_modules');
  // Only the profile's declared plugins matter: everything in node_modules is
  // mostly transitive dependencies, and scanning those would both lie (they
  // register nothing) and take seconds.
  for (const [name, entry] of packages) {
    const dir = join(modulesDir, name);
    if (await dirExists(dir)) entry.dir = dir;
  }

  const toolNames = new Set();
  const sidebarIds = new Set(CORE_SIDEBAR_IDS);
  for (const pkg of [...packages.values()].filter((p) => p.dir)) {
    const manifest = await safeReadJson(join(pkg.dir, 'package.json'));
    if (!manifest) continue;
    const { host, client } = entriesOf(manifest);
    const hostTexts = [];
    for (const rel of host) {
      const file = join(pkg.dir, rel);
      if (await fileExists(file)) hostTexts.push(await readHead(file));
    }
    for (const rel of await extraSourceFiles(pkg.dir)) hostTexts.push(await readHead(join(pkg.dir, rel)));
    const clientTexts = [];
    for (const rel of client) {
      const file = join(pkg.dir, rel);
      if (await fileExists(file)) clientTexts.push(await readHead(file));
    }
    for (const name of namesFromToolTexts(hostTexts)) toolNames.add(name);
    for (const id of idsFromClientTexts(clientTexts)) sidebarIds.add(id);
  }
  notes.push(`扫描了 ${packages.size} 个在 profile 里声明的插件（工具名与侧栏 id 由源码文本推断）`);
  return { packages: [...packages.values()], toolNames: [...toolNames].sort(), sidebarIds: [...sidebarIds].sort(), notes };
}

/**
 * Host halves often keep their tool definitions in lib/*.js rather than the
 * entry file. Read a bounded number of them so tool names are actually found.
 */
async function extraSourceFiles(pkgDir, limit = 24) {
  const out = [];
  const walk = async (dir, depth) => {
    if (out.length >= limit || depth > 2) return;
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (out.length >= limit) return;
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) {
        const info = await stat(full).catch(() => null);
        if (info && info.size <= 256 * 1024) out.push(full.slice(pkgDir.length + 1));
      }
    }
  };
  await walk(pkgDir, 1);
  return out;
}

export { namesFromToolTexts, idsFromClientTexts, CORE_SIDEBAR_IDS };
