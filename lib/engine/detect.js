// Source classification. Deterministic: it reads manifests and a handful of files,
// scores the candidate kinds, and always reports which evidence it used.
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileExists, isPlainObject, readJson, run } from '../util.js';

const KINDS = ['dsh-plugin', 'mcp-server', 'vscode-ext', 'opencode-plugin', 'cli', 'electron', 'web-app'];

function depMap(pkg) {
  return {
    ...(isPlainObject(pkg?.dependencies) ? pkg.dependencies : {}),
    ...(isPlainObject(pkg?.devDependencies) ? pkg.devDependencies : {}),
    ...(isPlainObject(pkg?.peerDependencies) ? pkg.peerDependencies : {}),
  };
}

function hasDep(pkg, name) {
  const deps = depMap(pkg);
  return Object.keys(deps).some((k) => k === name || k.startsWith(`${name}/`));
}

async function readTextIfExists(file, limit = 200_000) {
  try {
    const { readFile } = await import('node:fs/promises');
    const text = await readFile(file, 'utf8');
    return text.slice(0, limit);
  } catch {
    return null;
  }
}

async function listRoot(root) {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * @returns {Promise<{kind: string, evidence: string[], confidence: 'high'|'medium'|'low'|'none'}>}
 */
export async function detectProject(rootDir) {
  const pkg = (await readJson(join(rootDir, 'package.json'))) ?? null;
  const entries = await listRoot(rootDir);
  const names = new Set(entries.map((e) => e.name));
  const scores = new Map(KINDS.map((k) => [k, 0]));
  const evidence = [];
  const add = (kind, points, why) => {
    scores.set(kind, (scores.get(kind) ?? 0) + points);
    evidence.push(`${why} → ${kind}`);
  };

  if (pkg) {
    if (pkg.dsh?.bundle?.patch) add('dsh-plugin', 3, 'package.json 有 dsh.bundle.patch');
    else if (pkg.dsh?.client) add('dsh-plugin', 2, 'package.json 有 dsh.client');
    if (names.has('cordis.patch.yml')) add('dsh-plugin', 1, '存在 cordis.patch.yml');

    if (
      hasDep(pkg, '@modelcontextprotocol/sdk') ||
      hasDep(pkg, '@modelcontextprotocol/server') ||
      pkg.mcp ||
      names.has('mcp.json') ||
      names.has('.mcp.json')
    ) {
      add('mcp-server', 3, 'MCP SDK 依赖 / mcp.json');
    }
    if (names.has('.mcp.json')) add('mcp-server', 2, '存在 .mcp.json（MCP 服务端描述）');
    if (pkg.bin && Object.keys(pkg.bin).some((key) => /mcp/i.test(key))) {
      add('mcp-server', 2, 'bin 名称含 mcp（MCP stdio 服务端）');
    }
    if (pkg.engines?.vscode || pkg.contributes?.commands) add('vscode-ext', 3, 'engines.vscode 或 contributes.commands');
    if (hasDep(pkg, '@opencode-ai/plugin')) add('opencode-plugin', 4, '依赖 @opencode-ai/plugin');
    else if (isPlainObject(pkg.opencode) || (Array.isArray(pkg.keywords) && pkg.keywords.includes('opencode'))) {
      add('opencode-plugin', 2, 'package.json 声明 opencode / keywords 含 opencode');
    }
    if (hasDep(pkg, 'electron')) add('electron', 2, '依赖 electron');
    if (pkg.bin) add('cli', 2, 'package.json 声明 bin');
    else if (pkg.main && (hasDep(pkg, 'commander') || hasDep(pkg, 'yargs') || hasDep(pkg, 'meow') || hasDep(pkg, 'cac'))) {
      add('cli', 2, 'main + CLI 框架依赖');
    }
    if (hasDep(pkg, 'vite') || hasDep(pkg, 'webpack') || hasDep(pkg, 'next') || hasDep(pkg, '@vitejs/plugin-react')) {
      add('web-app', 2, '前端构建工具依赖');
    }
  }

  if (names.has('index.html')) add('web-app', 3, '根目录 index.html');
  if (names.has('vite.config.js') || names.has('vite.config.ts') || names.has('webpack.config.js') || names.has('next.config.js')) {
    add('web-app', 1, '构建配置文件');
  }
  if (!pkg && (names.has('bin') || names.has('src'))) {
    const entry = await readTextIfExists(join(rootDir, 'bin', 'index.js'), 20_000);
    if (entry) add('cli', 1, 'bin/index.js 存在');
  }

  const hostIndex = await readTextIfExists(join(rootDir, 'index.js'), 60_000);
  if (hostIndex && /export\s+(async\s+)?function\s+apply\s*\(/.test(hostIndex)) {
    add('dsh-plugin', 3, 'index.js 导出 apply(ctx, config)');
  } else if (hostIndex && /module\.exports\s*=\s*\{[^}]*\bapply\b/.test(hostIndex)) {
    add('dsh-plugin', 1, 'CommonJS 导出 apply');
  }

  // OpenCode plugins are hook modules: `export const X: Plugin = async (...) => ({ hook: fn })`.
  // `: Plugin` and a hook table are the two signals that survive an unbuilt TS source.
  const pluginEntry = pkg?.main ? await readTextIfExists(join(rootDir, pkg.main), 200_000) : null;
  if (pluginEntry) {
    if (/:\s*Plugin\b/.test(pluginEntry) || /import\s+type\s*\{[^}]*\bPlugin\b/.test(pluginEntry)) {
      add('opencode-plugin', 2, `${pkg.main} 使用 OpenCode 的 Plugin 类型`);
    }
    if (/["'](?:experimental\.text\.complete|tool\.execute\.(?:before|after)|chat\.message|event|permission\.ask)["']\s*:\s*(?:async\s*)?\(/.test(pluginEntry)) {
      add('opencode-plugin', 2, `${pkg.main} 声明了 OpenCode hook 表`);
    }
  }

  let best = 'unknown';
  let bestScore = 0;
  for (const kind of KINDS) {
    if ((scores.get(kind) ?? 0) > bestScore) {
      best = kind;
      bestScore = scores.get(kind);
    }
  }
  const confidence = bestScore >= 3 ? 'high' : bestScore === 2 ? 'medium' : bestScore === 1 ? 'low' : 'none';
  return { kind: best, evidence, confidence };
}

/** Cheap probe used by the panel before a full run: is git available? */
export async function probeGit() {
  const res = await run('git', ['--version'], { timeoutMs: 15_000 });
  return res.code === 0 ? res.stdout : null;
}

export { fileExists };
