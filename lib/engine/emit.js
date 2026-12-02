// Emits a standard DSH bundle from a plan. Two modes:
//  - dsh-plugin sources are copied and only their metadata is patched;
//  - every other kind gets a generated adapter bundle with vendor/ untouched.
import { copyFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { ensureDir, dirExists, fileExists, isPlainObject, readJson, slugify, writeJson, copyTree, nowIso } from '../util.js';

function js(value) {
  return JSON.stringify(value, null, 2);
}

function oneLine(text, max = 300) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  // Cut on a word boundary so a truncated description does not end mid-word.
  const cut = flat.slice(0, max);
  const boundary = cut.lastIndexOf(' ');
  const body = boundary > max * 0.6 ? cut.slice(0, boundary) : cut;
  return `${body.replace(/[\s,;:，、；：]+$/, '')}…`;
}

function banner(facts, provenance) {
  return [
    '// 由 DSH AutoFit 根据源项目生成。',
    '// 源项目: ' + oneLine(provenance.sourceUrl || provenance.label, 200),
    '// 源作者: ' + oneLine(facts.authorName || facts.author || '（源项目未声明）', 120),
    '// 原始功能保留在 vendor/，本文件只负责协议翻译（DSH 工具/槽位注册）。',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Host templates
// ---------------------------------------------------------------------------

function outputDef() {
  return 'const OUTPUT = {\n' +
    '  schema: {\n' +
    '    type: \'object\',\n' +
    '    additionalProperties: true,\n' +
    '    required: [\'ok\', \'summary\'],\n' +
    '    properties: {\n' +
    '      ok: { type: \'boolean\' },\n' +
    '      summary: { type: \'string\' },\n' +
    '      data: { type: \'object\', additionalProperties: true },\n' +
    '    },\n' +
    '  },\n' +
    '  render: (_args, value) => [{ type: \'text\', text: String(value?.summary ?? (value?.ok === false ? \'失败\' : \'完成\')) }],\n' +
    '};';
}

async function hydrateEntryDirs({ sourceRoot, facts, originRoot }) {
  // acquire 阶段的复制会跳过 dist/build 之类的构建产物目录；但已发布的包常常把入口放在那里。
  // 这里把入口所在目录从原始位置补回来，保证 vendor/ 里的入口真的存在。
  if (!originRoot || originRoot === sourceRoot) return;
  for (const dir of entryDirs(facts)) {
    const inCopy = join(sourceRoot, dir);
    const inOrigin = join(originRoot, dir);
    if (await dirExists(inCopy)) continue;
    if (!(await dirExists(inOrigin))) continue;
    await copyTree(inOrigin, inCopy);
  }
}

function entryDirs(facts = {}) {
  // 已发布的包常常把入口放在 dist/ 下；copyTree 默认跳过构建产物目录，这里把入口所在的目录保住。
  const entries = [facts.entryFile, facts.main, ...(Array.isArray(facts.bin) ? facts.bin.map((b) => b?.path) : [])];
  const dirs = new Set();
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const first = entry.replace(/^[.][/\\]/, '').split(/[/\\]/).filter(Boolean)[0];
    if (first && !first.endsWith('.js') && !first.endsWith('.mjs') && !first.endsWith('.ts')) dirs.add(first);
  }
  return [...dirs];
}

function outputDefWithText() {
  // 文本变换类工具的核心产出就是变换后的文本：把它一起渲染出来，否则调用方只能看到一句摘要。
  return 'const OUTPUT = {\n' +
    '  schema: {\n' +
    '    type: \'object\',\n' +
    '    additionalProperties: true,\n' +
    '    required: [\'ok\', \'summary\'],\n' +
    '    properties: {\n' +
    '      ok: { type: \'boolean\' },\n' +
    '      summary: { type: \'string\' },\n' +
    '      data: { type: \'object\', additionalProperties: true },\n' +
    '    },\n' +
    '  },\n' +
    '  render: (_args, value) => {\n' +
    '    const blocks = [{ type: \'text\', text: String(value?.summary ?? (value?.ok === false ? \'失败\' : \'完成\')) }];\n' +
    '    const text = value?.data?.text;\n' +
    '    if (typeof text === \'string\' && text) blocks.push({ type: \'text\', text });\n' +
    '    return blocks;\n' +
    '  },\n' +
    '};';
}

function cliAdapter({ plan, facts }) {
  const commands = (plan.modules.find((m) => m.target === 'tool')?.items ?? []).filter((c) => c && c.id && !c.id.startsWith('-'));
  const toolDefs = commands.map((cmd, index) => {
    const toolName = plan.toolNames?.[index] ?? ('autofit_' + plan.slug + '_' + slugify(cmd.id)).replace(/-/g, '_').slice(0, 60);
    const entry = facts.bin[0];
    const entryPath = entry ? entry.path : facts.main || 'index.js';
    const argvHint = cmd.id.startsWith('-') ? '' : cmd.id;
    return [
      '  {',
      '    name: ' + JSON.stringify(toolName) + ',',
      '    description: ' + JSON.stringify('源项目命令 `' + cmd.id + '`: ' + (oneLine(cmd.description, 180) || '（源项目未提供说明）') + '。参数以 argv 数组透传给原 CLI。') + ',',
      '    parameters: {',
      '      type: \'object\',',
      '      properties: {',
      '        args: { type: \'array\', items: { type: \'string\' }, description: \'透传给该子命令的参数\', default: [] },',
      '        cwd: { type: \'string\', description: \'工作目录（可选）\' },',
      '      },',
      '      additionalProperties: false,',
      '    },',
      '    timeoutMs: 120000,',
      '    async execute(args) {',
      '      return runEntry([' + JSON.stringify(argvHint) + ', ...(Array.isArray(args?.args) ? args.args : [])], args?.cwd);',
      '    },',
      '    output: OUTPUT,',
      '  },',
    ].join('\n');
  });

  return banner(facts, { sourceUrl: facts.repository || facts.name }) + '\n' +
    'import { execFile } from \'node:child_process\';\n' +
    'import { dirname, join, isAbsolute } from \'node:path\';\n' +
    'import { fileURLToPath } from \'node:url\';\n\n' +
    'const HERE = dirname(fileURLToPath(import.meta.url));\n' +
    'const VENDOR = join(HERE, \'..\', \'vendor\');\n' +
    'const ENTRY = join(VENDOR, ' + JSON.stringify(facts.bin[0]?.path || facts.main || 'index.js') + ');\n\n' +
    'function execAsync(cmd, argv, cwd) {\n' +
    '  return new Promise((resolve) => {\n' +
    '    execFile(cmd, argv, { cwd: cwd && isAbsolute(cwd) ? cwd : VENDOR, timeout: 120000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },\n' +
    '      (error, stdout, stderr) => resolve({ code: error && typeof error.code === \'number\' ? error.code : error ? -1 : 0, stdout: String(stdout || \'\'), stderr: String(stderr || \'\'), error }));\n' +
    '  });\n' +
    '}\n\n' +
    'async function runEntry(argv, cwd) {\n' +
    '  const res = await execAsync(process.execPath, [ENTRY, ...argv], cwd);\n' +
    '  const tail = (res.stdout + res.stderr).trim().slice(-4000);\n' +
    '  return {\n' +
    '    ok: res.code === 0,\n' +
    '    summary: (res.code === 0 ? \'命令执行完成（exit 0）\' : \'命令退出码 \' + res.code) + (tail ? \'\\n\' + tail : \'\'),\n' +
    '    data: { exitCode: res.code, stdout: res.stdout.slice(-8000), stderr: res.stderr.slice(-8000) },\n' +
    '  };\n' +
    '}\n\n' +
    outputDef() + '\n\n' +
    'export const tools = [\n' + toolDefs.join('\n') + '\n];\n' +
    'export const commands = ' + js(commands.map((c) => ({ id: c.id, description: c.description }))) + ';\n' +
    'export const meta = { source: ' + JSON.stringify(oneLine(facts.repository || facts.name, 200)) + ', author: ' + JSON.stringify(facts.authorName || '') + ' };\n';
}

function opencodeAdapter({ plan, facts }) {
  const hooks = (plan.modules.find((m) => m.target === 'tool')?.items ?? []).filter((h) => h?.id);
  const entryRel = facts.entryFile || facts.main || 'index.ts';
  const entryJs = entryRel.replace(/\.tsx?$/, '.js');
  const exportName = facts.pluginExport || 'default';
  const hookShort = (name) => name.replace(/^experimental\./, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const pluginShort = String(plan.slug ?? 'plugin').split('-').slice(-3).join('_');

  const toolDefs = hooks.map((hook, index) => {
    const fallbackName = ('autofit_' + pluginShort + '_' + hookShort(hook.id)).replace(/-/g, '_').slice(0, 60);
    const toolName = plan.toolNames?.[index] ?? fallbackName;
    return [
      '  {',
      '    name: ' + JSON.stringify(toolName) + ',',
      '    description: ' + JSON.stringify('源 OpenCode 插件在 `' + hook.id + '` 时对文本做的变换，可直接调用。') + ',',
      '    parameters: {',
      '      type: \'object\',',
      '      properties: { text: { type: \'string\', description: \'要变换的 Markdown / 纯文本\' } },',
      '      required: [\'text\'],',
      '      additionalProperties: false,',
      '    },',
      '    timeoutMs: 60000,',
      '    async execute(args) { return applyHook(' + JSON.stringify(hook.id) + ', args); },',
      '    output: OUTPUT,',
      '  },',
    ].join('\n');
  });

  return banner(facts, { sourceUrl: facts.repository || facts.name }) + '\n' +
    outputDefWithText() + '\n\n' +
    'import { invoke, info } from \'./opencode.js\';\n\n' +
    '// 适配层只做协议翻译：入参文本喂给源插件在 ' + JSON.stringify(facts.pluginExport || 'default') + ' 里声明的 hook，取回它写进 output.text 的结果。\n' +
    'async function applyHook(hookName, args) {\n' +
    '  const text = typeof args?.text === \'string\' ? args.text : String(args?.text ?? \'\');\n' +
    '  try {\n' +
    '    const result = await invoke(hookName, text);\n' +
    '    return {\n' +
    '      ok: true,\n' +
    '      summary: result.changed\n' +
    '        ? \'文本已按源插件规则变换（\' + text.length + \' → \' + result.text.length + \' 字符）\'\n' +
    '        : \'源插件没有改动这段文本（可能不需要格式化，或它的运行时依赖未满足）\',\n' +
    '      data: { text: result.text, changed: result.changed, hook: hookName, source: info() },\n' +
    '    };\n' +
    '  } catch (error) {\n' +
    '    return { ok: false, summary: \'调用源插件 hook 失败：\' + (error && error.message ? error.message : String(error)), data: { hook: hookName, source: info() } };\n' +
    '  }\n' +
    '}\n\n' +
    'export const hooks = ' + js(hooks.map((h) => ({ id: h.id, description: h.description }))) + ';\n' +
    'export const meta = { source: ' + JSON.stringify(oneLine(facts.repository || facts.name, 200)) + ', author: ' + JSON.stringify(facts.authorName || '') + ', entry: ' + JSON.stringify(entryRel) + ' };\n\n' +
    'export const tools = [\n' + toolDefs.join('\n') + '\n];\n';
}

function opencodeRuntime({ facts, entryJs, exportName, unmappedHooks }) {
  return banner(facts, { sourceUrl: facts.repository || facts.name }) + '\n' +
    '// 把 OpenCode 的插件函数实例化一次，再按 hook 名取函数。源文件逐字节留在 vendor/。\n' +
    'import * as vendor from ' + JSON.stringify('../vendor/' + entryJs) + ';\n\n' +
    'const EXPORT = ' + JSON.stringify(exportName) + ';\n' +
    'let hooksPromise = null;\n' +
    'let lastError = null;\n\n' +
    '// 源插件可能调用 Bun 的运行时 API（例如 Bun.stringWidth）。宿主没有 Bun 时补一个最小实现，\n' +
    '// vendor 里的原代码保持逐字节不变。\n' +
    'if (typeof globalThis.Bun === \'undefined\') {\n' +
    '  const WIDE = /[\\u1100-\\u115F\\u2E80-\\uA4CF\\uAC00-\\uD7A3\\uF900-\\uFAFF\\uFE30-\\uFE6F\\uFF00-\\uFF60\\uFFE0-\\uFFE6\\u{1F300}-\\u{1F64F}\\u{1F900}-\\u{1F9FF}]/u;\n' +
    '  const ZERO = /[\\u0300-\\u036F\\u200B-\\u200F\\uFE00-\\uFE0F]/;\n' +
    '  globalThis.Bun = {\n' +
    '    stringWidth(text) {\n' +
    '      let width = 0;\n' +
    '      for (const ch of String(text ?? \'\')) {\n' +
    '        if (ZERO.test(ch)) continue;\n' +
    '        width += WIDE.test(ch) ? 2 : 1;\n' +
    '      }\n' +
    '      return width;\n' +
    '    },\n' +
    '  };\n' +
    '}\n\n' +
    'async function ensureHooks() {\n' +
    '  if (hooksPromise) return hooksPromise;\n' +
    '  const plugin = vendor[EXPORT] ?? vendor.default;\n' +
    '  if (typeof plugin !== \'function\') {\n' +
    '    throw new Error(\'vendor 入口没有导出插件函数 \' + EXPORT + \'（可导入导出：\' + Object.keys(vendor).join(\', \') + \'）\');\n' +
    '  }\n' +
    '  hooksPromise = Promise.resolve(plugin({\n' +
    '    client: { app: { log: () => {} } },\n' +
    '    project: {},\n' +
    '    $: null,\n' +
    '    directory: process.cwd(),\n' +
    '    worktree: process.cwd(),\n' +
    '  })).catch((error) => { lastError = error; throw error; });\n' +
    '  return hooksPromise;\n' +
    '}\n\n' +
    'export async function invoke(hookName, text) {\n' +
    '  const hooks = await ensureHooks();\n' +
    '  const fn = hooks && hooks[hookName];\n' +
    '  if (typeof fn !== \'function\') {\n' +
    '    throw new Error(\'源插件没有声明 hook：\' + hookName + \'（已声明：\' + Object.keys(hooks || {}).join(\', \') + \'）\');\n' +
    '  }\n' +
    '  const output = { text };\n' +
    '  const input = { sessionID: \'dsh-autofit\', messageID: \'\', partID: \'\' };\n' +
    '  await fn(input, output);\n' +
    '  if (typeof output.text !== \'string\') throw new Error(\'源插件没有把结果写回 output.text\');\n' +
    '  return { text: output.text, changed: output.text !== text };\n' +
    '}\n\n' +
    'export function info() {\n' +
    '  return {\n' +
    '    export: EXPORT,\n' +
    '    entry: ' + JSON.stringify(entryJs) + ',\n' +
    '    unmappedHooks: ' + js(unmappedHooks) + ',\n' +
    '    lastError: lastError ? String(lastError.message || lastError) : null,\n' +
    '  };\n' +
    '}\n';
}

function vscodeAdapter({ plan, facts }) {
  const commands = (plan.modules.find((m) => m.target === 'tool')?.items ?? []).filter((c) => c?.id);
  const toolDefs = commands.map((cmd, index) => {
    const toolName = plan.toolNames?.[index] ?? ('autofit_' + plan.slug + '_' + slugify(cmd.id)).replace(/-/g, '_').slice(0, 60);
    return [
      '  {',
      '    name: ' + JSON.stringify(toolName) + ',',
      '    description: ' + JSON.stringify('源扩展命令 `' + cmd.id + '`' + (cmd.description ? '：' + oneLine(cmd.description, 160) : '') + '。') + ',',
      '    parameters: { type: \'object\', properties: {}, additionalProperties: false },',
      '    timeoutMs: 60000,',
      '    async execute() {',
      '      const impl = await import(\'../adapters/vscode-command.js\');',
      '      return impl.invoke(' + JSON.stringify(cmd.id) + ');',
      '    },',
      '    output: OUTPUT,',
      '  },',
    ].join('\n');
  });
  return banner(facts, { sourceUrl: facts.repository || facts.name }) + '\n' +
    outputDef() + '\n\n' +
    'export const tools = [\n' + toolDefs.join('\n') + '\n];\n' +
    'export const commands = ' + js(commands.map((c) => ({ id: c.id, description: c.description }))) + ';\n' +
    'export const meta = { source: ' + JSON.stringify(oneLine(facts.repository || facts.name, 200)) + ', author: ' + JSON.stringify(facts.authorName || '') + ' };\n';
}

function vscodeShim() {
  return [
    '// Minimal `vscode` module shim. It lets a VS Code extension module be imported',
    '// outside the editor, and records which editor APIs were requested so the',
    '// adaptation report can list them instead of silently failing.',
    'const missing = new Set();',
    'const registered = new Map();',
    'function record(name) { missing.add(name); }',
    'function noop(name) { return (...args) => { record(name); return undefined; }; }',
    'function disposable() { return { dispose() {} }; }',
    '',
    'export const commands = {',
    '  registerCommand(id, handler) { registered.set(id, handler); return disposable(); },',
    '  registerTextEditorCommand(id, handler) { registered.set(id, handler); return disposable(); },',
    '  async executeCommand(id, ...args) {',
    '    const handler = registered.get(id);',
    '    if (!handler) { record(\'commands.executeCommand:\' + id); return undefined; }',
    '    return handler(...args);',
    '  },',
    '  getCommands: async () => [...registered.keys()],',
    '};',
    '',
    'export const window = {',
    '  showInformationMessage: async (m) => { record(\'window.showInformationMessage\'); return m; },',
    '  showErrorMessage: async (m) => { record(\'window.showErrorMessage\'); return m; },',
    '  showWarningMessage: async (m) => { record(\'window.showWarningMessage\'); return m; },',
    '  showQuickPick: noop(\'window.showQuickPick\'),',
    '  showInputBox: noop(\'window.showInputBox\'),',
    '  createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} }),',
    '  createStatusBarItem: () => ({ text: \'\', show() {}, hide() {}, dispose() {} }),',
    '  activeTextEditor: undefined,',
    '  onDidChangeActiveTextEditor: () => disposable(),',
    '};',
    '',
    'export const workspace = {',
    '  getConfiguration: (section) => ({ get: (key, def) => (section === key ? def : def), update: async () => {}, has: () => false, inspect: () => undefined }),',
    '  workspaceFolders: [],',
    '  fs: {},',
    '  onDidChangeConfiguration: () => disposable(),',
    '};',
    '',
    'export const Uri = {',
    '  file: (p) => ({ scheme: \'file\', fsPath: p, path: p, toString: () => \'file://\' + p }),',
    '  parse: (s) => ({ scheme: \'file\', fsPath: s, path: s, toString: () => s }),',
    '  joinPath: (base, ...parts) => Uri.file([base.fsPath, ...parts].join(\'/\')),',
    '};',
    '',
    'export const ViewColumn = { One: 1, Two: 2, Three: 3 };',
    'export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };',
    'export const StatusBarAlignment = { Left: 1, Right: 2 };',
    'export const EventEmitter = class { constructor() { this.listeners = []; } get event() { return (fn) => { this.listeners.push(fn); return disposable(); }; } fire(v) { for (const fn of this.listeners) fn(v); } dispose() {} };',
    'export const Disposable = { from: (...args) => disposable(...args) };',
    'export class ExtensionContext { constructor(root) { this.extensionPath = root || \'\'; this.subscriptions = []; } }',
    '',
    'export function getUnmappedApis() { return [...missing]; }',
    'export default { commands, window, workspace, Uri, ViewColumn, ConfigurationTarget, StatusBarAlignment, EventEmitter, ExtensionContext };',
  ].join('\n');
}

function mcpToolAdapter({ plan, facts }) {
  const entry = facts.bin[0]?.path || facts.main || null;
  return banner(facts, { sourceUrl: facts.repository || facts.name }) + '\n' +
    '// 以 stdio JSON-RPC 直接驱动源 MCP server：不需要 DSH 侧额外配置，\n' +
    '// 每次调用起一个短生命周期进程，initialize → tools/call → 退出。\n' +
    'import { spawn } from \'node:child_process\';\n' +
    'import { dirname, join } from \'node:path\';\n' +
    'import { fileURLToPath } from \'node:url\';\n\n' +
    'const HERE = dirname(fileURLToPath(import.meta.url));\n' +
    'const ENTRY = ' + JSON.stringify(entry) + ' ? join(HERE, \'..\', \'vendor\', ' + JSON.stringify(entry || '') + ') : null;\n\n' +
    'function rpcCall(proc, id, method, params, timeoutMs) {\n' +
    '  return new Promise((resolve, reject) => {\n' +
    '    let buf = \'\';\n' +
    '    const timer = setTimeout(() => { cleanup(); reject(new Error(\'MCP 超时: \' + method)); }, timeoutMs);\n' +
    '    function cleanup() { clearTimeout(timer); proc.stdout.removeListener(\'data\', onData); }\n' +
    '    function onData(chunk) {\n' +
    '      buf += chunk.toString(\'utf8\');\n' +
    '      const lines = buf.split(\'\\n\'); buf = lines.pop();\n' +
    '      for (const line of lines) {\n' +
    '        if (!line.trim()) continue;\n' +
    '        let msg; try { msg = JSON.parse(line); } catch { continue; }\n' +
    '        if (msg.id !== id) continue;\n' +
    '        cleanup();\n' +
    '        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));\n' +
    '        else resolve(msg.result);\n' +
    '        return;\n' +
    '      }\n' +
    '    }\n' +
    '    proc.stdout.on(\'data\', onData);\n' +
    '    proc.stdin.write(JSON.stringify({ jsonrpc: \'2.0\', id, method, params }) + \'\\n\');\n' +
    '  });\n' +
    '}\n\n' +
    'async function withServer(fn, timeoutMs) {\n' +
    '  if (!ENTRY) throw new Error(\'源 MCP server 入口未声明（package.json 缺 main/bin）\');\n' +
    '  const proc = spawn(process.execPath, [ENTRY], { stdio: [\'pipe\', \'pipe\', \'pipe\'], windowsHide: true });\n' +
    '  try {\n' +
    '    const init = await rpcCall(proc, 1, \'initialize\', { protocolVersion: \'2024-11-05\', capabilities: {}, clientInfo: { name: \'dsh-autofit\', version: \'0.1.0\' } }, timeoutMs);\n' +
    '    return await fn(proc, init);\n' +
    '  } finally { try { proc.kill(); } catch {} }\n' +
    '}\n\n' +
    outputDef() + '\n\n' +
    'export const tools = [\n' +
    '  {\n' +
    '    name: ' + JSON.stringify(plan.toolNames?.[0] ?? ('autofit_' + plan.slug + '_call').replace(/-/g, '_').slice(0, 60)) + ',\n' +
    '    description: ' + JSON.stringify('调用源 MCP server（' + oneLine(facts.name, 80) + '）的工具。先用 tool=list 拿到清单，再传 tool 名与 arguments 执行。') + ',\n' +
    '    parameters: {\n' +
    '      type: \'object\',\n' +
    '      properties: {\n' +
    '        tool: { type: \'string\', description: \'MCP 工具名；传 list 表示列出全部工具\' },\n' +
    '        arguments: { type: \'object\', additionalProperties: true, description: \'传给该 MCP 工具的 arguments\' },\n' +
    '      },\n' +
    '      required: [\'tool\'],\n' +
    '    },\n' +
    '    timeoutMs: 120000,\n' +
    '    async execute(args) {\n' +
    '      try {\n' +
    '      const tool = String(args?.tool || \'\').trim();\n' +
    '      if (tool === \'list\') {\n' +
    '        return withServer(async (proc) => {\n' +
    '          const listed = await rpcCall(proc, 2, \'tools/list\', {}, 60000);\n' +
    '          const names = (listed?.tools || []).map((t) => t.name);\n' +
    '          return { ok: true, summary: \'可用 MCP 工具：\' + names.join(\', \'), data: listed };\n' +
    '        }, 60000);\n' +
    '      }\n' +
    '      return withServer(async (proc) => {\n' +
    '        const result = await rpcCall(proc, 2, \'tools/call\', { name: tool, arguments: args?.arguments || {} }, 120000);\n' +
    '        const text = (result?.content || []).map((c) => c.text || \'\').join(\'\\n\');\n' +
    '        return { ok: true, summary: text.slice(0, 4000) || \'MCP 调用完成\', data: result };\n' +
    '      }, 120000);\n' +
    '      } catch (error) {\n' +
    '        return { ok: false, summary: \'调用源 MCP server 失败：\' + (error && error.message ? error.message : String(error)), data: { entry: ENTRY } };\n' +
    '      }\n' +
    '    },\n' +
    '    output: OUTPUT,\n' +
    '  },\n' +
    '];\n' +
    'export const commands = [];\n' +
    'export const meta = { source: ' + JSON.stringify(oneLine(facts.repository || facts.name, 200)) + ', author: ' + JSON.stringify(facts.authorName || '') + ' };\n';
}

function panelHostAdapter({ plan, facts }) {
  const assets = facts.uiAssets ?? [];
  return banner(facts, { sourceUrl: facts.repository || facts.name }) + '\n' +
    '// 静态托管源项目页面：/plugin-assets/' + plan.slug + '/<相对路径>',
    'import { createReadStream } from \'node:fs\';\n' +
    'import { stat } from \'node:fs/promises\';\n' +
    'import { dirname, extname, join, relative, resolve } from \'node:path\';\n' +
    'import { fileURLToPath } from \'node:url\';\n\n' +
    'const HERE = dirname(fileURLToPath(import.meta.url));\n' +
    'const ASSETS = join(HERE, \'vendor\');\n' +
    'const PREFIX = \'/plugin-assets/' + plan.slug + '/\';\n' +
    'const MIME = { \'.html\': \'text/html; charset=utf-8\', \'.js\': \'text/javascript; charset=utf-8\', \'.css\': \'text/css; charset=utf-8\', \'.json\': \'application/json; charset=utf-8\', \'.svg\': \'image/svg+xml\', \'.png\': \'image/png\', \'.jpg\': \'image/jpeg\', \'.jpeg\': \'image/jpeg\', \'.webp\': \'image/webp\', \'.woff2\': \'font/woff2\' };\n\n' +
    'export function createAssetRoute() {\n' +
    '  return {\n' +
    '    kind: \'prefix\',\n' +
    '    path: PREFIX,\n' +
    '    handler: async (req, res) => {\n' +
    '      const url = new URL(req.url || \'/\', \'http://local\');\n' +
    '      let rel = decodeURIComponent(url.pathname.slice(PREFIX.length));\n' +
    '      if (!rel || rel.endsWith(\'/\')) rel += \'index.html\';\n' +
    '      const target = resolve(ASSETS, rel);\n' +
    '      const guard = relative(ASSETS, target);\n' +
    '      if (guard.startsWith(\'..\') || resolve(guard).startsWith(\'..\')) { res.writeHead(403); res.end(\'forbidden\'); return; }\n' +
    '      try {\n' +
    '        const st = await stat(target);\n' +
    '        if (!st.isFile()) throw new Error(\'not a file\');\n' +
    '        res.writeHead(200, { \'content-type\': MIME[extname(target).toLowerCase()] || \'application/octet-stream\', \'cache-control\': \'no-store\' });\n' +
    '        createReadStream(target).pipe(res);\n' +
    '      } catch {\n' +
    '        res.writeHead(404, { \'content-type\': \'text/plain; charset=utf-8\' });\n' +
    '        res.end(\'未找到静态资源: \' + rel);\n' +
    '      }\n' +
    '    },\n' +
    '  };\n' +
    '}\n\n' +
    'export const tools = [];\n' +
    'export const commands = [];\n' +
    'export const pages = ' + js(assets.map((a) => ({ path: a.path, url: '/plugin-assets/' + plan.slug + '/' + a.path }))) + ';\n' +
    'export const meta = { source: ' + JSON.stringify(oneLine(facts.repository || facts.name, 200)) + ', author: ' + JSON.stringify(facts.authorName || '') + ' };\n';
}

function mainIndex({ kind, plan, facts = {} }) {
  const adapter = kind === 'web-app' || kind === 'electron' ? 'adapters/pages.js' : 'adapters/tools.js';
  // Cordis reads `inject` off the plugin module object. A `export default { apply }` would shadow the
  // named exports and drop `inject`, which makes `ctx.tools` throw "cannot get property ... without inject".
  const hasAssets = kind === 'web-app' || kind === 'electron';
  const injectList = hasAssets ? ['tools', 'webServer'] : ['tools'];
  const lines = [
    banner({ authorName: facts.authorName ?? null }, { sourceUrl: facts.repository || '（见 NOTICE）' }),
    '// DSH 侧入口：注册工具（如有）与静态路由（如有）。',
    'import * as adapter from \'./' + adapter + '\';',
    '',
    'export const name = ' + JSON.stringify(plan.slug) + ';',
    'export const inject = ' + JSON.stringify(injectList) + ';',
    '',
    'export function apply(ctx) {',
    // 只访问 inject 里声明过的服务：未声明的 getter 在 Cordis 里会直接抛错。
    '  const tools = ctx.tools;',
    ...(hasAssets ? ['  const webServer = ctx.webServer;'] : []),
    '  const register = () => {',
    '    const disposers = [];',
    '    if (Array.isArray(adapter.tools)) {',
    '      for (const def of adapter.tools) disposers.push(tools.register(def));',
    '    }',
    ...(hasAssets
      ? [
          '    if (typeof adapter.createAssetRoute === \'function\') {',
          '      disposers.push(webServer.register(adapter.createAssetRoute()));',
          '    }',
        ]
      : []),
    '    return () => { for (const d of disposers) { try { typeof d === \'function\' && d(); } catch {} } };',
    '  };',
    '  if (typeof ctx.effect === \'function\') ctx.effect(register, ' + JSON.stringify('dsh-autofit:' + plan.slug) + ');',
    '  else register();',
    '}',
    '',
  ];
  return lines.join('\n') + '\n';
}

function mainClient({ plan, facts }) {
  const title = oneLine(plan.labels.title, 40);
  const tools = plan.modules.find((m) => m.target === 'tool')?.items ?? [];
  const panels = plan.modules.some((m) => m.target === 'panel');
  const pages = facts.uiAssets ?? [];
  const moduleId = plan.targetName;
  const panelId = plan.panelId ?? plan.slug;
  const body = [
    '// 由 DSH AutoFit 生成的 UI。只做展示与入口，不含业务逻辑。',
    'window.__ModuleLoader__.load({',
    '  id: ' + JSON.stringify(moduleId) + ',',
    '  factory(require) {',
    '    const React = require(\'react\');',
    '    const h = React.createElement;',
    '    const TOOLS = ' + js(tools.map((t) => ({ id: t.id, description: t.description }))) + ';',
    '    const PAGES = ' + js(pages.map((p) => ({ path: p.path, url: '/plugin-assets/' + plan.slug + '/' + p.path }))) + ';',
    '    const UNMAPPED = ' + js(plan.unmapped) + ';',
    '',
    '    const card = { borderRadius: 12, border: \'1px solid var(--dsw-alias-border-l2)\', background: \'var(--dsw-alias-bg-layer-2)\', padding: \'12px 14px\', display: \'flex\', flexDirection: \'column\', gap: 6 };',
    '    const muted = { color: \'var(--dsw-alias-label-secondary)\', fontSize: 12 };',
    '    const code = { fontFamily: \'ui-monospace, monospace\', fontSize: 12, color: \'var(--dsw-alias-label-secondary)\' };',
    '',
    '    function Icon() {',
    '      return h(\'svg\', { width: 18, height: 18, viewBox: \'0 0 24 24\', fill: \'none\', stroke: \'currentColor\', strokeWidth: 1.7, strokeLinecap: \'round\', strokeLinejoin: \'round\', \'aria-hidden\': true },',
    '        h(\'path\', { d: \'M4 7h6l2 3h8\' }), h(\'path\', { d: \'M4 7v10h16V10\' }), h(\'path\', { d: \'M12 13v3h3\' }));',
    '    }',
    '',
    '    function Page() {',
    '      return h(\'div\', { style: { padding: 24, display: \'flex\', flexDirection: \'column\', gap: 16, maxWidth: 880, margin: \'0 auto\' } },',
    '        h(\'div\', { style: { display: \'flex\', alignItems: \'baseline\', gap: 10 } },',
    '          h(\'div\', { style: { fontSize: 18, fontWeight: 650 } }, ' + JSON.stringify(title) + '),',
    '          h(\'div\', { style: muted }, ' + JSON.stringify('由源项目改造 · ' + (facts.authorName || '源作者见 NOTICE')) + ')),',
    '        h(\'div\', { style: card },',
    '          h(\'div\', { style: { fontWeight: 600 } }, \'可用工具\'),',
    '          TOOLS.length ? TOOLS.map((t) => h(\'div\', { key: t.id, style: { display: \'flex\', flexDirection: \'column\', gap: 2 } },',
    '            h(\'span\', { style: code }, t.id),',
    '            t.description ? h(\'span\', { style: muted }, t.description) : null)) : h(\'span\', { style: muted }, \'该插件未生成工具（仅 UI 或配置）\')),',
    '        PAGES.length ? h(\'div\', { style: card },',
    '          h(\'div\', { style: { fontWeight: 600 } }, \'源页面\'),',
    '          PAGES.map((p) => h(\'a\', { key: p.path, href: p.url, target: \'_blank\', rel: \'noreferrer\', style: { ...code, color: \'var(--dsw-alias-brand-primary)\' } }, p.path))) : null,',
    '        UNMAPPED.length ? h(\'div\', { style: card },',
    '          h(\'div\', { style: { fontWeight: 600 } }, \'未映射项（交给智能体精修）\'),',
    '          UNMAPPED.map((u, i) => h(\'div\', { key: i, style: { ...muted, fontSize: 12 } }, \'· \' + u))) : null,',
    '      );',
    '    }',
    '',
    '    return {',
    '      inject: [\'slots\'],',
    '      apply(ctx) {',
    '        if (!ctx.slots) return;',
    '        ctx.slots.inject(\'sidebar.panellist\', () => ctx.slots.register({',
    '          name: \'sidebar.panellist\', id: ' + JSON.stringify(panelId) + ', order: 70,',
    '          label: () => ' + JSON.stringify(title) + ',',
    '        }, Icon));',
    (panels
      ? '        ctx.slots.inject(\'main\', () => ctx.slots.register({ name: \'main\', key: ' + JSON.stringify(panelId) + ' }, Page));'
      : '        ctx.slots.inject(\'main\', () => ctx.slots.register({ name: \'main\', key: ' + JSON.stringify(panelId) + ' }, Page));'),
    '      },',
    '    };',
    '  },',
    '});',
  ];
  return body.join('\n') + '\n';
}

function patchYml({ plan }) {
  return [
    '- insert:',
    '    - id: auto-fit-' + plan.slug,
    '      name: ' + JSON.stringify(plan.targetName),
    '      config:',
    '        sourceArchive: ' + JSON.stringify(`.dsh-autofit/manifest.json`),
    '',
  ].join('\n');
}

function packageJson({ plan, facts, hasPanel }) {
  const pkg = {
    name: plan.targetName,
    version: facts.version || '0.1.0',
    private: true,
    type: 'module',
    description: oneLine(plan.labels.description, 200),
    main: './index.js',
    license: facts.license || 'UNLICENSED',
    author: facts.authorRaw ?? facts.author ?? undefined,
    contributors: facts.contributors?.length ? facts.contributors : undefined,
    repository: facts.repository ? { type: 'git', url: facts.repository } : undefined,
    homepage: facts.homepage ?? undefined,
    files: ['index.js', 'adapters/', 'vendor/', 'docs/', 'locale/', 'icon.svg', 'cordis.patch.yml', 'NOTICE', 'LICENSE', '.dsh-autofit/'],
    exports: hasPanel
      ? { '.': './index.js', './client': './client.js', './icon': './icon.svg', './locale/*.json': './locale/*.json', './package.json': './package.json' }
      : { '.': './index.js', './icon': './icon.svg', './locale/*.json': './locale/*.json', './package.json': './package.json' },
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      ...(hasPanel ? { client: { platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-renderer'] } } : {}),
    },
  };
  for (const key of Object.keys(pkg)) if (pkg[key] === undefined) delete pkg[key];
  if (pkg.author === undefined) delete pkg.author;
  return pkg;
}

function localeFiles({ plan, facts }) {
  const title = oneLine(plan.labels.title, 60);
  const desc = oneLine(plan.labels.description, 160);
  const detail = '由 DSH AutoFit 从源项目改造。作者：' + (facts.authorName || '见 NOTICE') + '。详见 docs/DETAIL.md。';
  return {
    'locale/zh.json': { meta: { title, description: desc, detail } },
    'locale/en.json': {
      meta: {
        title,
        description: oneLine(plan.labels.description, 160),
        detail: 'Adapted from an existing project by DSH AutoFit. Original author: ' + (facts.authorName || 'see NOTICE') + '.',
      },
    },
  };
}

const ICON = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#2F6FED" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">',
  '  <path d="M4 7h6l2 3h8v9H4z"/>',
  '  <path d="M12 13v3h3"/>',
  '  <path d="M17.5 4.5 19 3m0 0 1.5 1.5M19 3v3"/>',
  '</svg>',
  '',
].join('\n');

function detailDoc({ plan, facts, provenance }) {
  const rows = plan.modules.map((m) => `| ${m.target} | ${m.source} | ${m.how} | ${m.risk} |`);
  return [
    '# ' + (plan.labels.title || plan.slug),
    '',
    '由 **DSH AutoFit** 从一个已有的项目改造为 DSH 插件。',
    '',
    '## 来源',
    '',
    '- 源：' + (provenance.sourceUrl || provenance.localPath || '（未知）'),
    '- commit：' + (provenance.commit || '（非 git 来源）'),
    '- 识别类型：' + facts.kind,
    '- 源版本：' + (facts.version || '未知'),
    '',
    '## 原项目作者（保留）',
    '',
    '- 作者：' + (facts.author || '（源项目未声明）'),
    '- 贡献者：' + (facts.contributors?.length ? facts.contributors.map((c) => (typeof c === 'string' ? c : c?.name)).filter(Boolean).join('、') : '（无）'),
    '- 仓库：' + (facts.repository || '（无）'),
    '- 许可：' + (facts.license || (facts.licenseFile ? `见 ${facts.licenseFile}` : '未声明')),
    '',
    '## 映射',
    '',
    '| 目标 | 来源 | 做法 | 风险 |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    '## 未映射',
    '',
    plan.unmapped.length ? plan.unmapped.map((u) => '- ' + u).join('\n') : '- 无',
    '',
    '## 使用',
    '',
    '安装后重启 DSH，左侧栏出现入口；工具名见面板列表。',
    '',
  ].join('\n');
}

function noticeDoc({ plan, facts, provenance, mode }) {
  const inherit = mode === 'inherit';
  const lines = [
    `NOTICE — ${plan.targetName}`,
    '',
    '本插件由 DSH AutoFit 从以下源项目改造而来，原项目的功能实现、交互逻辑与署名均保留。',
    '',
    `Source: ${provenance.sourceUrl || provenance.localPath || '(unknown)'}`,
    `Commit: ${provenance.commit || '(not a git checkout)'}`,
    `Original author: ${facts.authorName || facts.authorRaw || '（源项目未声明作者）'}`,
    `Original license: ${facts.license || '(源项目未声明)'}`,
    '',
    'Original work copyright (c) the original authors.',
    `Adaptation by DSH AutoFit, generated ${provenance.generatedAt || new Date().toISOString()}.`,
    '',
    inherit
      ? '原项目代码按原样保留在本包根目录（未改写、未搬迁）；本工具只补写清单与详情文档。'
      : '原项目代码位于本包的 vendor/ 目录，未经改写；adapters/ 与 index.js 为协议适配层。',
    '',
  ];
  return lines.join('\n');
}

function adaptationDoc({ plan, facts, provenance }) {
  return [
    '# 改造报告 — ' + plan.targetName,
    '',
    '- 生成时间：' + (provenance.generatedAt || nowIso()),
    '- 源：' + (provenance.sourceUrl || provenance.localPath || '（未知）'),
    '- 类型：' + facts.kind + '（识别置信度见 manifest）',
    '- 需求原文：' + (plan.requirement || '（未填写，按类型默认映射）'),
    '',
    '## 已完成',
    '',
    ...plan.modules.map((m) => `- ${m.target}：${m.how}（风险 ${m.risk}）`),
    '',
    '## 未映射（需智能体精修）',
    '',
    ...(plan.unmapped.length ? plan.unmapped : ['无']),
    '',
    '## 签名保留',
    '',
    '- package.json 的 author/contributors/repository/license 与源一致',
    '- NOTICE 记录源地址与 commit',
    '- 本文件与配置页展示原作者',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// dsh-plugin sources: copy verbatim, patch metadata only
// ---------------------------------------------------------------------------

async function emitFromDshPlugin({ outDir, plan, facts, sourceRoot, provenance }) {
  await copyTree(sourceRoot, outDir, {
    skip: (name) => name === '.dsh-autofit',
    keepDirs: [],
  });
  const pkgPath = join(outDir, 'package.json');
  const pkg = (await readJson(pkgPath)) ?? {};
  // Signature is authoritative from the source tree; never overwrite it.
  pkg.name = plan.targetName;
  pkg.private = true;
  pkg.description = pkg.description || oneLine(plan.labels.description, 200);
  if (!pkg.dsh?.bundle?.patch) {
    pkg.dsh = { ...(pkg.dsh ?? {}), bundle: { patch: './cordis.patch.yml' } };
  }
  await writeJson(pkgPath, pkg);
  const patchPath = join(outDir, 'cordis.patch.yml');
  const patch = (await readJson(patchPath).catch(() => null)) ?? null;
  if (!patch) {
    await writeFile(patchPath, ['- insert:', '    - id: auto-fit-' + plan.slug, '      name: ' + JSON.stringify(plan.targetName), ''].join('\n'));
  }
  const detail = join(outDir, 'docs', 'DETAIL.md');
  await ensureDir(dirname(detail));
  await writeFile(detail, detailDoc({ plan, facts, provenance }));

  // Most source plugins carry no DSH icon; the plugin list still needs one.
  const patched = ['package.json'];
  const iconCandidates = ['icon.svg', 'icon.png', 'icon.jpg', 'icon.jpeg', 'icon.webp'];
  let hasIcon = false;
  for (const name of iconCandidates) {
    if (await fileExists(join(outDir, name))) {
      hasIcon = true;
      break;
    }
  }
  if (!hasIcon) {
    await writeFile(join(outDir, 'icon.svg'), ICON);
    patched.push('icon.svg');
  }
  return { mode: 'inherit', patched, files: ['docs/DETAIL.md'] };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// TypeScript entries (OpenCode plugins ship .ts) are transpiled into a sibling .js next to the
// byte-identical source, so the adapter can import it without a build step on the user's machine.
async function transpileEntry(outDir, facts, warnings) {
  const rel = facts.entryFile;
  if (!rel || !/\.tsx?$/.test(rel)) return null;
  const jsRel = rel.replace(/\.tsx?$/, '.mjs');
  try {
    const { stripTypeScriptTypes } = await import('node:module');
    if (typeof stripTypeScriptTypes !== 'function') {
      warnings.push(`当前 Node 不支持 stripTypeScriptTypes（需 ≥ 22.6），vendor/${rel} 无法转成 JS，需人工编译`);
      return null;
    }
    const source = await readFile(join(outDir, 'vendor', rel), 'utf8');
    // stripTypeScriptTypes is still flagged experimental; the warning is about Node, not the bundle,
    // and it would otherwise surface in the user's run log on every migration.
    const emitWarning = process.emitWarning;
    process.emitWarning = function filtered(warning, ...rest) {
      const text = typeof warning === 'string' ? warning : warning?.message;
      if (String(text ?? '').includes('stripTypeScriptTypes')) return undefined;
      return emitWarning.call(process, warning, ...rest);
    };
    let code;
    try {
      code = stripTypeScriptTypes(source, { mode: 'strip' });
    } finally {
      process.emitWarning = emitWarning;
    }
    await writeFile(join(outDir, 'vendor', jsRel), code);
    return jsRel;
  } catch (error) {
    warnings.push(`TypeScript 入口转译失败（${error.message}），源文件仍完整保留在 vendor/${rel}`);
    return null;
  }
}

export async function emitBundle({ outDir, plan, facts, sourceRoot, provenance, originRoot = null }) {
  await ensureDir(outDir);
  const warnings = [];
  await hydrateEntryDirs({ sourceRoot, facts, originRoot });

  if (facts.kind === 'dsh-plugin') {
    const res = await emitFromDshPlugin({ outDir, plan, facts, sourceRoot, provenance });
    await writeSignatureArtifacts({ outDir, plan, facts, provenance, mode: res.mode });
    return { mode: res.mode, files: res.files, warnings };
  }

  // 1. vendor/ — original code, byte for byte
  const vendorDir = join(outDir, 'vendor');
  await copyTree(sourceRoot, vendorDir, { keepDirs: entryDirs(facts) });

  // 2. adapter choice
  const adapters = join(outDir, 'adapters');
  await ensureDir(adapters);
  const hasPanel = plan.modules.some((m) => m.target === 'panel');
  if (facts.kind === 'cli') {
    await writeFile(join(adapters, 'tools.js'), cliAdapter({ plan, facts }));
  } else if (facts.kind === 'vscode-ext') {
    await writeFile(join(adapters, 'tools.js'), vscodeAdapter({ plan, facts }));
    await writeFile(join(adapters, 'vscode-shim.js'), vscodeShim());
    await writeFile(join(adapters, 'vscode-command.js'), [
      '// 命令执行桥。源扩展的 activate() 期望 `vscode` 模块，这里注册一个模块别名再尝试调用，',
      '// 便于纯 Node 逻辑的命令在没有编辑器的情况下也能跑。',
      'import { createRequire } from \'node:module\';',
      'import { dirname, join } from \'node:path\';',
      'import { fileURLToPath } from \'node:url\';',
      'import * as shim from \'./vscode-shim.js\';',
      '',
      'const HERE = dirname(fileURLToPath(import.meta.url));',
      'const VENDOR = join(HERE, \'..\', \'vendor\');',
      '',
      'let activated = false;',
      'let activationError = null;',
      '',
      'async function ensureActivated() {',
      '  if (activated) return;',
      '  activated = true;',
      '  const require = createRequire(join(VENDOR, \'package.json\'));',
      '  const originalLoad = require.cache ? null : null;',
      '  try {',
      '    const Module = require(\'node:module\');',
      '    const resolve0 = Module._resolveFilename;',
      '    Module._resolveFilename = function (request, ...rest) {',
      '      if (request === \'vscode\') return fileURLToPath(new URL(\'./vscode-shim.js\', import.meta.url));',
      '      return resolve0.call(this, request, ...rest);',
      '    };',
      '    const pkg = require(join(VENDOR, \'package.json\'));',
      '    const entry = pkg.main ? require(join(VENDOR, pkg.main)) : require(VENDOR);',
      '    const activate = entry && (entry.activate || (entry.default && entry.default.activate));',
      '    if (typeof activate === \'function\') {',
      '      const context = new shim.ExtensionContext(VENDOR);',
      '      await activate(context);',
      '    }',
      '  } catch (error) {',
      '    activationError = error;',
      '  }',
      '}',
      '',
      'export async function invoke(commandId) {',
      '  await ensureActivated();',
      '  if (activationError) {',
      '    return { ok: false, summary: \'源扩展 activate 失败：\' + (activationError.message || activationError), data: { unmappedApis: shim.getUnmappedApis() } };',
      '  }',
      '  try {',
      '    const result = await shim.commands.executeCommand(commandId);',
      '    const unmapped = shim.getUnmappedApis();',
      '    return {',
      '      ok: true,',
      '      summary: \'命令 \' + commandId + \' 已执行\' + (unmapped.length ? \'；未映射 API：\' + unmapped.join(\', \') : \'\'),',
      '      data: { result: result === undefined ? null : result, unmappedApis: unmapped },',
      '    };',
      '  } catch (error) {',
      '    return { ok: false, summary: \'命令失败：\' + (error.message || error), data: { unmappedApis: shim.getUnmappedApis() } };',
      '  }',
      '}',
      '',
    ].join('\n'));
  } else if (facts.kind === 'opencode-plugin') {
    const entryJs = await transpileEntry(outDir, facts, warnings);
    const unmappedHooks = (facts.hooks ?? []).filter((name) => !(facts.callableHooks ?? []).includes(name));
    await writeFile(join(adapters, 'tools.js'), opencodeAdapter({ plan, facts }));
    await writeFile(join(adapters, 'opencode.js'), opencodeRuntime({
      facts,
      entryJs: entryJs ?? (facts.entryFile || 'index.ts').replace(/\.tsx?$/, '.mjs'),
      exportName: facts.pluginExport || 'default',
      unmappedHooks,
    }));
  } else if (facts.kind === 'mcp-server') {
    await writeFile(join(adapters, 'tools.js'), mcpToolAdapter({ plan, facts }));
  } else if (hasPanel) {
    await writeFile(join(adapters, 'pages.js'), panelHostAdapter({ plan, facts }));
  } else {
    await writeFile(join(adapters, 'tools.js'), [
      'export const tools = [];',
      'export const commands = [];',
      'export const meta = { source: ' + JSON.stringify(oneLine(facts.repository || facts.name, 200)) + ' };',
      '',
    ].join('\n'));
  }

  // 3. package.json / patch / host entry / panel / locale / icon
  await writeJson(join(outDir, 'package.json'), packageJson({ plan, facts, hasPanel }));
  await writeFile(join(outDir, 'cordis.patch.yml'), patchYml({ plan }));
  await writeFile(join(outDir, 'index.js'), mainIndex({ kind: facts.kind, plan, facts }));
  if (hasPanel) await writeFile(join(outDir, 'client.js'), mainClient({ plan, facts }));
  for (const [rel, body] of Object.entries(localeFiles({ plan, facts }))) {
    await ensureDir(dirname(join(outDir, rel)));
    await writeFile(join(outDir, rel), JSON.stringify(body, null, 2) + '\n');
  }
  await writeFile(join(outDir, 'icon.svg'), ICON);

  // 4. docs + signature artefacts
  await ensureDir(join(outDir, 'docs'));
  await writeFile(join(outDir, 'docs', 'DETAIL.md'), detailDoc({ plan, facts, provenance }));
  await writeFile(join(outDir, 'docs', 'ADAPTATION.md'), adaptationDoc({ plan, facts, provenance }));
  await writeSignatureArtifacts({ outDir, plan, facts, provenance, mode: 'generated' });

  const files = await listFiles(outDir);
  if (!facts.author && !facts.endorsedAuthor) warnings.push('源项目未声明作者：author 留空，NOTICE 已注明，未编造署名');
  return { mode: 'generated', files, warnings };
}

export function registeredToolNames({ plan, facts = {} }) {
  if (Array.isArray(plan?.toolNames) && plan.toolNames.length) return plan.toolNames.slice();
  const slug = plan?.slug ?? 'plugin';
  const hookShort = (name) => String(name).replace(/^experimental\./, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const pluginShort = String(slug).split('-').slice(-3).join('_');
  if (facts.kind === 'mcp-server') return [('autofit_' + slug + '_call').replace(/-/g, '_').slice(0, 60)];
  if (facts.kind === 'opencode-plugin') {
    const hooks = (plan.modules?.find((m) => m.target === 'tool')?.items ?? []).filter((h) => h?.id);
    return hooks.map((hook) => ('autofit_' + pluginShort + '_' + hookShort(hook.id)).replace(/-/g, '_').slice(0, 60));
  }
  if (facts.kind === 'cli' || facts.kind === 'vscode-ext') {
    const items = (plan.modules?.find((m) => m.target === 'tool')?.items ?? []).filter((c) => c?.id);
    return items.map((cmd) => ('autofit_' + slug + '_' + slugify(cmd.id)).replace(/-/g, '_').slice(0, 60));
  }
  return [];
}

async function writeSignatureArtifacts({ outDir, plan, facts, provenance, mode }) {
  // LICENSE: copy the source file verbatim when present.
  if (facts.licenseFile) {
    const src = await readFile(join(facts.rootDir, facts.licenseFile)).catch(() => null);
    if (src) await writeFile(join(outDir, 'LICENSE'), src);
  }
  await writeFile(join(outDir, 'NOTICE'), noticeDoc({ plan, facts, provenance, mode }));
  await writeJson(join(outDir, '.dsh-autofit', 'manifest.json'), {
    source: provenance.sourceUrl || provenance.localPath || null,
    commit: provenance.commit || null,
    kind: facts.kind,
    mode: mode ?? null,
    confidence: provenance.confidence || null,
    generatedAt: provenance.generatedAt || nowIso(),
    target: plan.targetName,
    slug: plan.slug,
    requirement: plan.requirement,
    // What the host will actually expose, so nobody has to guess the registered names.
    entry: {
      panelId: plan.panelId ?? plan.slug ?? null,
      toolNames: registeredToolNames({ plan, facts }),
    },
    signature: {
      author: facts.authorRaw ?? facts.author ?? null,
      authorName: facts.authorName ?? null,
      contributors: facts.contributors ?? [],
      repository: facts.repository ?? null,
      license: facts.license ?? null,
      licenseFile: facts.licenseFile ?? null,
    },
  });
  await writeJson(join(outDir, '.dsh-autofit', 'unmapped.json'), { items: plan.unmapped });
}

async function listFiles(root, rel = '', acc = []) {
  const entries = await readdir(join(root, rel), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const relPath = rel ? rel + '/' + entry.name : entry.name;
    if (entry.isDirectory()) await listFiles(root, relPath, acc);
    else acc.push(relPath);
  }
  return acc;
}

export { ICON, detailDoc, noticeDoc, localeFiles, outputDef, banner, oneLine };
