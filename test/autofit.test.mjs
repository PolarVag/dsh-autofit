// AutoFit test suite: fixtures are built on the fly, so the suite has no checked-in
// binary fixtures and can exercise all five source kinds quickly.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createJobs } from '../lib/jobs.js';
import { createTaskStore } from '../lib/tasks.js';
import { apply } from '../index.js';
import { copyTree, isLoopback, run, slugify } from '../lib/util.js';
import { detectProject } from '../lib/engine/detect.js';
import { analyzeProject } from '../lib/engine/analyze.js';
import { buildPlan } from '../lib/engine/plan.js';
import { emitBundle } from '../lib/engine/emit.js';
import { verifyBundle } from '../lib/engine/verify.js';
import { installBundle } from '../lib/engine/install.js';
import { isBridgeRequestAllowed, createRoutes } from '../lib/bridge.js';
import { plannedNames, detectConflicts, applyDecision } from '../lib/import/conflicts.js';
import { scanAgents } from '../lib/import/scan.js';
import { findSimilar, describeSource } from '../lib/similar.js';
import { importBatch } from '../lib/import/run.js';
import { Engine } from '../lib/engine/index.js';

async function tmp(prefix = 'autofit-test-') {
  return mkdtemp(join(tmpdir(), prefix));
}

// The market asks for a dsh.bundle manifest and a patch row that names the same
// package; a dsh.client-only plugin cannot be installed at all. These two facts
// are cheap to assert and expensive to get wrong in a release.
test('package: installable manifest matches the patch row', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(typeof pkg.name, 'string');
  assert.ok(!pkg.name.startsWith('@local/'), 'the listed package must not be a local-only name');
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.ok(pkg.files.includes('cordis.patch.yml'));
  assert.ok(pkg.files.includes('LICENSE'));
  assert.ok(pkg.repository?.url?.includes('github.com/PolarVag/dsh-autofit'));
  assert.ok(pkg.keywords.includes('dsh-plugin'));

  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  const rowName = /^\s+name:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(patch)?.[1];
  assert.equal(rowName, pkg.name, 'cordis.patch.yml name must equal package.json name');
  const icon = await stat(new URL(`../${pkg.exports['./icon'].replace('./', '')}`, import.meta.url));
  assert.ok(icon.size > 0);
});

async function put(root, rel, body) {
  const file = join(root, rel);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, body, 'utf8');
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

const FIXTURES = {
  async cli(root) {
    await put(root, 'package.json', JSON.stringify({
      name: 'demo-cli',
      version: '1.2.3',
      bin: { demo: 'bin/demo.js' },
      description: '演示用命令行工具',
      author: { name: 'Ada Lovelace', email: 'ada@example.com' },
      license: 'MIT',
      repository: { type: 'git', url: 'https://github.com/ada/demo-cli' },
    }, null, 2));
    await put(root, 'bin/demo.js', [
      "#!/usr/bin/env node",
      "import { Command } from 'commander';",
      'const program = new Command();',
      "program.command('hello').description('say hello')",
      "  .option('-n, --name <name>', 'who to greet')",
      "  .action((opts) => { console.log('hello ' + opts.name); });",
      "program.command('version').description('print version');",
      'program.parse();',
    ].join('\n'));
    await put(root, 'LICENSE', 'MIT License\n\nCopyright (c) 2024 Ada Lovelace\n');
  },
  async vscode(root) {
    await put(root, 'package.json', JSON.stringify({
      name: 'demo-ext',
      version: '0.3.0',
      engines: { vscode: '^1.80.0' },
      main: 'extension.js',
      author: 'Grace Hopper',
      publisher: 'demo-publisher',
      license: 'Apache-2.0',
      contributes: {
        commands: [
          { command: 'demo.hello', title: 'Demo: Hello' },
          { command: 'demo.bye', title: 'Demo: Bye' },
        ],
        configuration: { title: 'Demo', properties: { 'demo.msg': { type: 'string', default: 'hi' } } },
      },
    }, null, 2));
    await put(root, 'extension.js', [
      "const vscode = require('vscode');",
      'function activate(context) {',
      "  context.subscriptions.push(vscode.commands.registerCommand('demo.hello', () => vscode.window.showInformationMessage('hi')));",
      '}',
      'module.exports = { activate, deactivate() {} };',
    ].join('\n'));
  },
  async pubOnly(root) {
    await put(root, 'package.json', JSON.stringify({
      name: 'pub-only',
      version: '1.0.0',
      engines: { vscode: '^1.80.0' },
      main: 'extension.js',
      publisher: 'only-publisher',
      contributes: { commands: [{ command: 'pub.hello', title: 'Pub: Hello' }] },
    }, null, 2));
    await put(root, 'extension.js', 'module.exports = { activate() {} };\n');
  },
  async mcp(root) {
    await put(root, 'package.json', JSON.stringify({
      name: 'demo-mcp',
      version: '0.0.1',
      main: 'server.js',
      author: 'Alan Turing',
      dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
    }, null, 2));
    await put(root, 'server.js', 'process.stdin.pipe(process.stdout);\n');
  },
  async dsh(root) {
    await put(root, 'package.json', JSON.stringify({
      name: 'demo-dsh',
      version: '0.1.0',
      author: 'Barbara Liskov',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2));
    await put(root, 'index.js', 'export function apply() {}\n');
    await put(root, 'cordis.patch.yml', "- insert:\n    - id: demo-dsh\n      name: 'demo-dsh'\n");
  },
  async web(root) {
    await put(root, 'package.json', JSON.stringify({
      name: 'demo-web', version: '0.0.2', author: 'Margaret Hamilton', devDependencies: { vite: '^5.0.0' },
    }, null, 2));
    await put(root, 'index.html', '<!doctype html><html><body><h1>demo</h1></body></html>');
  },
  async opencode(root) {
    await put(root, 'package.json', JSON.stringify({
      name: '@demo/opencode-trim',
      version: '1.1.0',
      main: 'index.ts',
      author: 'Frances Allen',
      license: 'MIT',
      peerDependencies: { '@opencode-ai/plugin': '^1.0.0' },
    }, null, 2));
    await put(root, 'index.ts', [
      'import type { Plugin } from "@opencode-ai/plugin";',
      'declare const Bun: any;',
      '',
      'const width = (text: string): number => Bun.stringWidth(text);',
      '',
      'export const Trim: Plugin = async () => ({',
      '  "experimental.text.complete": async (_input, output) => {',
      '    const lines = output.text.split("\\n").map((line) => line.trimEnd());',
      '    output.text = lines.filter((line) => width(line) > 0).join("\\n");',
      '  },',
      '});',
    ].join('\n'));
  },
};

test('util: slugify / run / copyTree / isLoopback', async () => {
  assert.equal(slugify('My Cool_Ext v2!'), 'my-cool-ext-v2');
  assert.equal(slugify(''), 'project');
  const res = await run(process.execPath, ['-e', 'console.log(1)']);
  assert.equal(res.code, 0);
  assert.equal(res.stdout, '1');
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('10.0.0.2'), false);

  const src = await tmp();
  const dst = await tmp();
  await put(src, 'a.txt', 'A');
  await put(src, 'node_modules/x.js', 'nope');
  await put(src, 'sub/b.txt', 'B');
  await copyTree(src, dst);
  assert.equal(await exists(join(dst, 'a.txt')), true);
  assert.equal(await exists(join(dst, 'sub', 'b.txt')), true);
  assert.equal(await exists(join(dst, 'node_modules')), false);
});

test('jobs: ring buffer keeps the last 2000 lines', () => {
  const jobs = createJobs();
  const job = jobs.start('migrate', {});
  for (let i = 0; i < 2500; i += 1) jobs.append(job.id, `line ${i}`);
  const view = jobs.view(job.id);
  assert.equal(view.logCount, 2000);
  assert.equal(view.logTail.at(-1).text, 'line 2499');
  jobs.finish(job.id, { ok: true });
  assert.equal(jobs.get(job.id).status, 'done');
});

test('detect: five source kinds plus unknown', async () => {
  const roots = {};
  for (const [kind, build] of Object.entries(FIXTURES)) {
    const dir = await tmp(`fx-${kind}-`);
    await build(dir);
    roots[kind] = dir;
  }
  const expected = { cli: 'cli', vscode: 'vscode-ext', mcp: 'mcp-server', dsh: 'dsh-plugin', web: 'web-app' };
  for (const [fixture, kind] of Object.entries(expected)) {
    const got = await detectProject(roots[fixture]);
    assert.equal(got.kind, kind, `${fixture} → ${got.kind}, evidence=${got.evidence.join(' | ')}`);
    assert.notEqual(got.confidence, 'none');
    assert.ok(got.evidence.length > 0);
  }
  const empty = await tmp('fx-empty-');
  const unknown = await detectProject(empty);
  assert.equal(unknown.kind, 'unknown');
  assert.equal(unknown.confidence, 'none');
});

test('analyze: CLI commands, VS Code contributions, signature fields', async () => {
  const cliDir = await tmp('an-cli-');
  await FIXTURES.cli(cliDir);
  const cli = await analyzeProject(cliDir, 'cli');
  assert.equal(cli.bin[0].name, 'demo');
  assert.ok(cli.commands.some((c) => c.id === 'hello'));
  assert.ok(cli.commands.some((c) => c.id === '--name'));
  assert.equal(cli.authorName, 'Ada Lovelace');
  assert.equal(cli.license, 'MIT');
  assert.equal(cli.licenseFile, 'LICENSE');

  const extDir = await tmp('an-ext-');
  await FIXTURES.vscode(extDir);
  const ext = await analyzeProject(extDir, 'vscode-ext');
  assert.equal(ext.commands.length, 2);
  assert.equal(ext.commands[0].id, 'demo.hello');
  assert.ok(ext.configSchema.properties['demo.msg']);
  // An explicit author wins over the publisher field.
  assert.equal(ext.author, 'Grace Hopper');
  const pubOnly = await tmp('pub-only-');
  await FIXTURES.pubOnly(pubOnly);
  const pubFacts = await analyzeProject(pubOnly, 'vscode-ext');
  assert.equal(pubFacts.author, 'only-publisher');
  assert.match(pubFacts.signatureNote ?? '', /publisher/);

  const webDir = await tmp('an-web-');
  await FIXTURES.web(webDir);
  const web = await analyzeProject(webDir, 'web-app');
  assert.equal(web.uiAssets[0].path, 'index.html');
});

test('plan: requirement keywords drive the module list', async () => {
  const dir = await tmp('plan-cli-');
  await FIXTURES.cli(dir);
  const facts = await analyzeProject(dir, 'cli');

  const plain = buildPlan({ kind: 'cli', facts, requirement: '' });
  assert.ok(plain.modules.some((m) => m.target === 'tool'));
  assert.equal(plain.targetName, '@local/dsh-autofit-demo-cli');

  const panel = buildPlan({ kind: 'cli', facts, requirement: '做成左侧栏面板，能看到输出' });
  assert.ok(panel.modules.some((m) => m.target === 'panel'));

  const named = buildPlan({ kind: 'cli', facts, requirement: '', targetName: '@local/custom-name' });
  assert.equal(named.targetName, '@local/custom-name');

  const bad = buildPlan({ kind: 'cli', facts, requirement: '', targetName: 'Not A Name!' });
  assert.equal(bad.targetName, '@local/dsh-autofit-demo-cli');
});

test('emit: the manifest names the tools the adapter really registers', async () => {
  const src = await tmp('mcp-emit-');
  await FIXTURES.mcp(src);
  const out = await tmp('mcp-out-');
  const facts = await analyzeProject(src, 'mcp-server');
  const plan = buildPlan({ kind: 'mcp-server', facts, requirement: '' });
  const bundleDir = join(out, plan.slug);
  await emitBundle({ outDir: bundleDir, plan, facts, sourceRoot: src, provenance: { localPath: src } });

  const manifest = JSON.parse(await readFile(join(bundleDir, '.dsh-autofit', 'manifest.json'), 'utf8'));
  const expected = `autofit_${plan.slug}_call`.replace(/-/g, '_');
  assert.deepEqual(manifest.entry.toolNames, [expected]);
  const adapter = await readFile(join(bundleDir, 'adapters', 'tools.js'), 'utf8');
  assert.ok(adapter.includes(JSON.stringify(expected)));

  // Promising a name the code does not register would mislead the user, so verify checks it.
  const okVerdict = await verifyBundle({ outDir: bundleDir });
  assert.equal(okVerdict.ok, true, okVerdict.errors.join('; '));
  await put(bundleDir, 'adapters/tools.js', adapter.replace(JSON.stringify(expected), '"autofit_renamed_call"'));
  const badVerdict = await verifyBundle({ outDir: bundleDir });
  assert.equal(badVerdict.ok, false);
  assert.ok(badVerdict.errors.some((e) => e.includes(expected)));
});

test('emit + verify: CLI bundle keeps the source signature', async () => {
  const src = await tmp('emit-cli-');
  await FIXTURES.cli(src);
  const out = await tmp('out-cli-');
  const facts = await analyzeProject(src, 'cli');
  const plan = buildPlan({ kind: 'cli', facts, requirement: '保留原命令' });
  const bundleDir = join(out, plan.slug);
  const emitted = await emitBundle({
    outDir: bundleDir,
    plan,
    facts,
    sourceRoot: src,
    provenance: { sourceUrl: 'https://github.com/ada/demo-cli', commit: 'abc123', generatedAt: new Date().toISOString(), confidence: 'high' },
  });
  assert.equal(emitted.mode, 'generated');

  const pkg = JSON.parse(await readFile(join(bundleDir, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.author, { name: 'Ada Lovelace', email: 'ada@example.com' });
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');

  const notice = await readFile(join(bundleDir, 'NOTICE'), 'utf8');
  assert.match(notice, /github\.com\/ada\/demo-cli/);
  assert.match(notice, /Ada Lovelace/);
  assert.equal(await exists(join(bundleDir, 'LICENSE')), true);
  assert.equal(await exists(join(bundleDir, 'vendor', 'bin', 'demo.js')), true);

  const verdict = await verifyBundle({ outDir: bundleDir });
  assert.deepEqual(verdict.errors, [], `verify errors: ${verdict.errors.join('; ')}`);
  assert.equal(verdict.ok, true);
});

test('verify: tampering with the author signature is an error', async () => {
  const src = await tmp('sig-cli-');
  await FIXTURES.cli(src);
  const out = await tmp('sig-out-');
  const facts = await analyzeProject(src, 'cli');
  const plan = buildPlan({ kind: 'cli', facts, requirement: '' });
  const bundleDir = join(out, plan.slug);
  await emitBundle({ outDir: bundleDir, plan, facts, sourceRoot: src, provenance: { localPath: src, generatedAt: new Date().toISOString() } });

  const pkgPath = join(bundleDir, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  pkg.author = { name: 'Someone Else' };
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2));

  const verdict = await verifyBundle({ outDir: bundleDir });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => e.includes('作者签名')));
});

test('verify: syntax error in a generated adapter is caught', async () => {
  const src = await tmp('syn-cli-');
  await FIXTURES.cli(src);
  const out = await tmp('syn-out-');
  const facts = await analyzeProject(src, 'cli');
  const plan = buildPlan({ kind: 'cli', facts, requirement: '' });
  const bundleDir = join(out, plan.slug);
  await emitBundle({ outDir: bundleDir, plan, facts, sourceRoot: src, provenance: { localPath: src } });
  await put(bundleDir, 'adapters/tools.js', 'export const tools = [ ;\n');
  const verdict = await verifyBundle({ outDir: bundleDir });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => e.includes('语法错误')));
});

test('verify: a patch row that names another package is an error', async () => {
  const src = await tmp('patch-cli-');
  await FIXTURES.cli(src);
  const out = await tmp('patch-out-');
  const facts = await analyzeProject(src, 'cli');
  const plan = buildPlan({ kind: 'cli', facts, requirement: '' });
  const bundleDir = join(out, plan.slug);
  await emitBundle({ outDir: bundleDir, plan, facts, sourceRoot: src, provenance: { localPath: src, generatedAt: new Date().toISOString() } });
  await put(bundleDir, 'cordis.patch.yml', `- insert:\n    - id: auto-fit-${plan.slug}\n      name: "@local/somebody-else"\n`);

  const verdict = await verifyBundle({ outDir: bundleDir });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => e.includes('不一致')));
});

test('install: writes dependencies + bundles, refuses conflicts, rolls back cleanly', async () => {
  const src = await tmp('ins-cli-');
  await FIXTURES.cli(src);
  const out = await tmp('ins-out-');
  const facts = await analyzeProject(src, 'cli');
  const plan = buildPlan({ kind: 'cli', facts, requirement: '' });
  const bundleDir = join(out, plan.slug);
  await emitBundle({ outDir: bundleDir, plan, facts, sourceRoot: src, provenance: { localPath: src } });
  const pkg = JSON.parse(await readFile(join(bundleDir, 'package.json'), 'utf8'));

  const profile = await tmp('profile-');
  await put(profile, 'package.json', JSON.stringify({ name: 'profile', dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }, null, 2));
  await put(profile, 'cordis.patch.yml', '[]\n');
  await mkdir(join(profile, 'node_modules'), { recursive: true });

  const installed = await installBundle({ pkgDir: bundleDir, profileDir: profile });
  assert.equal(installed.ok, true, installed.message);
  const after = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'));
  assert.equal(after.dependencies[pkg.name], `file:${bundleDir.replaceAll('\\', '/')}`);
  assert.ok(after.dsh.profile.bundles.includes(pkg.name));
  assert.equal(await exists(join(profile, 'node_modules', ...pkg.name.split('/'))), true);
  assert.ok(installed.backup.every((b) => b.includes('autofit-bak-')));

  // A second install with a different target path must be refused, not overwritten.
  const conflictProfile = await tmp('profile2-');
  await put(conflictProfile, 'package.json', JSON.stringify({
    name: 'profile2',
    dependencies: { [pkg.name]: 'file:C:/elsewhere' },
    dsh: { profile: { bundles: [] } },
  }, null, 2));
  await put(conflictProfile, 'cordis.patch.yml', '[]\n');
  const conflict = await installBundle({ pkgDir: bundleDir, profileDir: conflictProfile });
  assert.equal(conflict.ok, false);
  assert.match(conflict.message, /同名依赖/);
  const untouched = JSON.parse(await readFile(join(conflictProfile, 'package.json'), 'utf8'));
  assert.equal(untouched.dependencies[pkg.name], 'file:C:/elsewhere');
});

test('bridge: cross-site and non-loopback requests are refused', () => {
  const ok = isBridgeRequestAllowed({
    headers: { host: '127.0.0.1:55089', origin: 'http://127.0.0.1:55089', 'sec-fetch-site': 'same-origin' },
    socket: { remoteAddress: '127.0.0.1' },
  });
  assert.equal(ok.ok, true);

  const crossSite = isBridgeRequestAllowed({
    headers: { host: '127.0.0.1:55089', 'sec-fetch-site': 'cross-site' },
    socket: { remoteAddress: '127.0.0.1' },
  });
  assert.equal(crossSite.ok, false);

  const foreignOrigin = isBridgeRequestAllowed({
    headers: { host: '127.0.0.1:55089', origin: 'http://evil.example' },
    socket: { remoteAddress: '127.0.0.1' },
  });
  assert.equal(foreignOrigin.ok, false);

  const remotePeer = isBridgeRequestAllowed({
    headers: { host: 'localhost:55089' },
    socket: { remoteAddress: '10.1.2.3' },
  });
  assert.equal(remotePeer.ok, false);
});

test('bridge: exposes the expected endpoints', () => {
  const engine = { status: async () => ({}), jobs: { view: () => null } };
  const routes = createRoutes(engine);
  const paths = routes.map((r) => r.path);
  for (const suffix of ['status', 'probe', 'run', 'job', 'verify', 'install', 'refine', 'similar', 'task/create', 'task/list', 'task/bind']) {
    assert.ok(paths.includes(`/api/dsh-autofit/${suffix}`), `missing ${suffix}`);
  }
  assert.ok(routes.every((r) => r.kind === 'exact' && r.auth === 'required'));
});

test('bridge: every endpoint refuses unknown or rejected host admission before reading a body', async () => {
  const engines = new Proxy({}, {
    get() { throw new Error('Denied route must not access the engine'); },
  });
  const request = {
    method: 'POST',
    headers: { host: 'localhost:55089' },
    on() { throw new Error('Denied route must not read the body'); },
  };
  const scenarios = [
    { getConnection: () => undefined, status: 503 },
    { getConnection: () => ({}), status: 503 },
    { getConnection: () => { throw new Error('service missing'); }, status: 503 },
    { getConnection: () => ({ requestRejection() { throw new Error('unavailable'); } }), status: 503 },
    { getConnection: () => ({ requestRejection: () => null }), status: 503 },
    { getConnection: () => ({ requestRejection: () => 401 }), status: 401 },
    { getConnection: () => ({ requestRejection: () => 403 }), status: 403 },
  ];
  for (const { getConnection, status } of scenarios) {
    for (const route of createRoutes(engines, getConnection)) {
      let sent = false;
      const response = {
        writeHead(code, headers) {
          assert.equal(code, status, route.path);
          assert.equal(headers['cache-control'], 'no-store');
        },
        end(text) {
          assert.equal(JSON.parse(text).ok, false);
          sent = true;
        },
      };
      await route.handler(request, response);
      assert.equal(sent, true, route.path);
    }
  }
});

test('tasks: records validate their input and survive a reload', async () => {
  const dir = await tmp('tasks-');
  const file = join(dir, 'tasks.json');
  const store = createTaskStore({ filePath: file });
  assert.equal(await store.list().then((rows) => rows.length), 0);
  assert.throws(() => store.create({ source: '', requirement: 'x' }), /缺少源地址/);
  assert.throws(() => store.create({ source: 'https://github.com/a/b', requirement: '  ' }), /缺少定制需求/);

  const task = await store.create({ source: 'https://github.com/a/b', requirement: '做成侧栏面板' });
  assert.match(task.id, /^t-/);
  assert.equal(task.status, 'created');
  assert.equal(task.sessionId, null);

  const bound = await store.update(task.id, { sessionId: 'sess-1', status: 'running' });
  assert.equal(bound.sessionId, 'sess-1');
  assert.equal(bound.status, 'running');
  assert.ok(bound.updatedAt);

  // A fresh store reads the same records back from disk.
  const reloaded = createTaskStore({ filePath: file });
  const rows = await reloaded.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, task.id);
  assert.equal(rows[0].sessionId, 'sess-1');
  assert.equal(await reloaded.get('t-missing'), null);
});

test('engine: a task owns its brief and the run reports back into it', async () => {
  const src = await tmp('task-cli-');
  await FIXTURES.cli(src);
  const root = await tmp('task-root-');
  const engine = new Engine({ outputRoot: join(root, 'out'), workRoot: join(root, 'work'), profileDir: join(root, 'profile'), autoInstall: false });
  assert.equal(await engine.ensureOutputRoot(), join(root, 'out'));

  const task = await engine.createTask({ source: src, requirement: '做成 DSH 插件' });
  const brief = engine.taskBrief(task);
  assert.match(brief, new RegExp(task.id));
  assert.match(brief, /dsh_autofit/);
  assert.match(brief, /做成 DSH 插件/);
  assert.match(brief, /作者签名/);

  const bound = await engine.bindTask(task.id, 'session-42');
  assert.equal(bound.sessionId, 'session-42');

  const job = engine.startRun({ source: src, requirement: '做成 DSH 插件', taskId: task.id });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const current = engine.jobs.get(job.id);
    if (current && current.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const finished = engine.jobs.get(job.id);
  assert.equal(finished.status, 'done', `run failed: ${finished.error}`);
  const done = await engine.getTask(task.id);
  assert.equal(done.status, 'done');
  assert.equal(done.jobId, job.id);
  assert.equal(done.dir, finished.result.dir);
  assert.equal(done.sessionId, 'session-42');
  const status = await engine.status();
  assert.ok(status.tasks.some((row) => row.id === task.id));
});

test('client: registers the sidebar entry and the matching main panel', async () => {
  const code = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let captured = null;
  const React = {
    createElement: (...args) => ({ type: args[0], props: args[1] ?? null }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
  };
  const ctx = {
    slots: {
      injected: [],
      registered: [],
      inject(name, factory) {
        this.injected.push(name);
        factory();
      },
      register(spec, component) {
        this.registered.push({ spec, component });
        return () => {};
      },
    },
  };
  // client.js talks to the loader through `window`; a Function scope supplies it
  // without needing a full DOM, and keeps the real file (not a copy) under test.
  const harness = new Function('__capture', [
    "const window = { __ModuleLoader__: { load: (mod) => { __capture(mod); } } };",
    "const navigator = { language: 'zh-CN' };",
    'const console = globalThis.console;',
    code,
  ].join('\n'));
  harness((mod) => { captured = mod; });
  assert.ok(captured, 'client did not register a module');
  assert.equal(captured.id, 'dsh-autofit');
  const plugin = captured.factory((id) => {
    if (id === 'react') return React;
    throw new Error(`unexpected require ${id}`);
  });
  plugin.apply(ctx);
  assert.deepEqual(ctx.slots.injected.sort(), ['main', 'plugins.row.config', 'sidebar.panellist']);
  const sidebar = ctx.slots.registered.find((r) => r.spec.name === 'sidebar.panellist');
  const main = ctx.slots.registered.find((r) => r.spec.name === 'main');
  assert.equal(sidebar.spec.id, 'autofit');
  assert.equal(typeof sidebar.spec.label, 'function');
  assert.equal(main.spec.key, 'autofit');
  assert.equal(main.spec.id, undefined);
});

test('engine: end to end on a local CLI project', async () => {
  const src = await tmp('e2e-cli-');
  await FIXTURES.cli(src);
  const root = await tmp('e2e-root-');
  const engine = new Engine({
    outputRoot: join(root, 'out'),
    workRoot: join(root, 'work'),
    profileDir: join(root, 'profile'),
    autoInstall: false,
  });
  const job = engine.startRun({ source: src, requirement: '做成 DSH 插件，保留原命令' });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const current = engine.jobs.get(job.id);
    if (current && current.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const finished = engine.jobs.get(job.id);
  assert.equal(finished.status, 'done', `run failed: ${finished.error}\n${finished.log.map((l) => l.text).join('\n')}`);
  assert.equal(finished.result.verified, true);
  assert.equal(finished.result.kind, 'cli');
  assert.equal(finished.result.installed, false);
  assert.equal(await exists(join(finished.result.dir, 'vendor', 'bin', 'demo.js')), true);
  assert.equal(await exists(join(finished.result.dir, 'NOTICE')), true);

  // Verify + refine prompt are the same engine methods the panel and tool use.
  const verdict = await engine.verifyDir(finished.result.dir);
  assert.equal(verdict.ok, true);
  const prompt = engine.refinerPrompt({ dir: finished.result.dir, unmapped: finished.result.unmapped, requirement: '保留原命令' });
  assert.match(prompt, /vendor\//);
  assert.match(prompt, /author/);
});

test('engine: unknown sources fail loudly instead of emitting a fake bundle', async () => {
  const src = await tmp('e2e-empty-');
  await put(src, 'notes.txt', 'nothing here');
  const root = await tmp('e2e-root2-');
  const engine = new Engine({ outputRoot: join(root, 'out'), workRoot: join(root, 'work'), profileDir: join(root, 'profile'), autoInstall: false });
  // startRun is fire-and-forget: the pipeline error surfaces on the job record.
  const job = engine.startRun({ source: src, requirement: '' });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const current = engine.jobs.get(job.id);
    if (current && current.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const finished = engine.jobs.get(job.id);
  assert.equal(finished.status, 'failed');
  assert.match(finished.error, /无法识别/);
});

test('bridge: the task routes work over real HTTP', async () => {
  const src = await tmp('http-cli-');
  await FIXTURES.cli(src);
  const root = await tmp('http-root-');
  const engine = new Engine({ outputRoot: join(root, 'out'), workRoot: join(root, 'work'), profileDir: join(root, 'profile'), autoInstall: false });
  // Model the documented host dispatch signatures: old DSH routes have no
  // third argument and ask the live connection service; new DSH routes
  // receive the admitted Peer as the third argument.
  let mode = 'legacy';
  let legacyRejection = undefined;
  let legacyCalls = 0;
  const connection = {
    requestRejection(req) {
      assert.equal(this, connection);
      legacyCalls += 1;
      return legacyRejection;
    },
  };
  const routes = createRoutes(engine, () => {
    if (mode === 'modern') throw new Error('New hosts do not need the legacy service');
    return connection;
  });
  const server = createServer((req, res) => {
    const path = String(req.url || '').split('?')[0];
    const route = routes.find((r) => r.kind === 'exact' && r.path === path);
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
      return;
    }
    const peer = mode === 'modern' ? {} : undefined;
    route.handler(req, res, peer);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Legacy admission denial must win even for a same-origin POST with a
    // well-formed body, and must not create a task.
    for (const status of [401, 403]) {
      legacyRejection = status;
      const rejected = await fetch(`${base}/api/dsh-autofit/task/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: src, requirement: 'must never run' }),
      });
      assert.equal(rejected.status, status);
      assert.equal(rejected.headers.get('cache-control'), 'no-store');
      assert.equal((await rejected.json()).ok, false);
    }
    assert.deepEqual(await engine.listTasks(), []);
    assert.equal(legacyCalls, 2);
    legacyRejection = undefined;

    const created = await fetch(`${base}/api/dsh-autofit/task/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: src, requirement: '做成 DSH 插件' }),
    });
    assert.equal(created.status, 200);
    const payload = await created.json();
    assert.equal(payload.ok, true);
    assert.match(payload.task.id, /^t-/);
    assert.equal(payload.outputRoot, join(root, 'out'));
    assert.match(payload.brief, /dsh_autofit/);
    assert.match(payload.brief, /保留源项目的核心功能与原作者签名/);

    assert.equal(legacyCalls, 3);

    // Modern DSH supplies an already-admitted Peer; no legacy lookup needed.
    mode = 'modern';
    const listed = await fetch(`${base}/api/dsh-autofit/task/list`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0].id, payload.task.id);

    const bound = await fetch(`${base}/api/dsh-autofit/task/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: payload.task.id, sessionId: 'sess-http' }),
    }).then((r) => r.json());
    assert.equal(bound.task.sessionId, 'sess-http');
    assert.equal(legacyCalls, 3);

    // Even an admitted Peer is subject to AutoFit's existing second fence.
    const crossSite = await fetch(`${base}/api/dsh-autofit/task/list`, {
      method: 'POST', headers: { origin: 'https://example.invalid', 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(crossSite.status, 403);

    // A missing sessionId is a 500 from the bridge, not a silent success.
    const bad = await fetch(`${base}/api/dsh-autofit/task/bind`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: payload.task.id }) });
    assert.equal(bad.status, 500);

    // GET is refused by the same-origin guard.
    const get = await fetch(`${base}/api/dsh-autofit/task/list`);
    assert.equal(get.status, 405);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('plugin entry: apply registers the tool and every task route', async () => {
  const root = await tmp('apply-');
  const registered = { tools: [], routes: [] };
  let currentConnection = { requestRejection: () => 401 };
  const ctx = {
    tools: { register: (def) => registered.tools.push(def) },
    webServer: { register: (route) => registered.routes.push(route) },
    get(key) {
      assert.equal(key, 'connection');
      return currentConnection;
    },
    effect: (fn) => fn(),
  };
  const disposers = apply(ctx, { autoInstall: false, outputRoot: join(root, 'out'), workRoot: join(root, 'work'), profileDir: join(root, 'profile') });
  assert.equal(typeof disposers, 'function');

  assert.equal(registered.tools.length, 1);
  assert.equal(registered.tools[0].name, 'dsh_autofit');
  assert.ok(registered.tools[0].parameters.properties.action);
  assert.ok(registered.tools[0].parameters.properties.taskId);

  const paths = registered.routes.map((route) => route.path);
  for (const suffix of ['status', 'probe', 'run', 'job', 'verify', 'install', 'refine', 'similar', 'task/create', 'task/list', 'task/bind', 'import/scan', 'import/run']) {
    assert.ok(paths.includes(`/api/dsh-autofit/${suffix}`), `route missing: ${suffix}`);
  }
  // Registered handlers must consult the live service, not a stale snapshot.
  const route = registered.routes.find((entry) => entry.path.endsWith('/status'));
  for (const [connection, expected] of [
    [currentConnection, 401],
    [{ requestRejection: () => 403 }, 403],
    [undefined, 503],
  ]) {
    currentConnection = connection;
    let status;
    await route.handler({}, { writeHead: code => { status = code; }, end() {} });
    assert.equal(status, expected);
  }
  assert.ok(registered.routes.every(route => route.auth === 'required'));
  disposers();
});

test('conflicts: three classes are detected and keep/rename/skip behave', async () => {
  const planned = plannedNames({
    slug: 'demo',
    kind: 'cli',
    title: 'Demo',
    commands: [{ id: 'build', description: 'build it' }],
  });
  assert.equal(planned.targetName, '@local/dsh-demo');
  assert.deepEqual(planned.tools, ['autofit_demo_build']);
  assert.equal(planned.title, 'DSH Demo');

  const dsh = {
    packages: [{ name: '@local/dsh-demo' }],
    toolNames: ['autofit_demo_build'],
    sidebarIds: ['demo'],
  };
  const conflicts = detectConflicts(planned, dsh);
  assert.deepEqual(conflicts.map((c) => c.klass).sort(), ['package', 'sidebar', 'tool']);

  const taken = { packages: new Set(dsh.packages.map((p) => p.name)), tools: new Set(dsh.toolNames), sidebars: new Set(dsh.sidebarIds) };

  const kept = applyDecision({ planned, conflicts, decision: 'keep', taken });
  assert.equal(kept.skipped, false);
  assert.equal(kept.targetName, '@local/dsh-demo');
  assert.ok(kept.notes.some((note) => /保留原名/.test(note)), kept.notes.join('|'));

  const renamed = applyDecision({ planned, conflicts, decision: 'rename', taken });
  assert.equal(renamed.targetName, '@local/dsh-demo-2');
  assert.equal(renamed.panelId, 'demo_2');
  assert.deepEqual(renamed.tools, ['autofit_demo_build_2']);

  const skipped = applyDecision({ planned, conflicts, decision: 'skip', taken });
  assert.equal(skipped.skipped, true);
});

test('scan: finds skills under a fake agent home and flags the installed DSH plugins', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autofit-scan-'));
  const skillDir = join(home, '.claude', 'skills', 'my-skill');
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: my-skill\ndescription: does things\n---\n\n# Body\n', 'utf8');

  const scan = await scanAgents({ profileDir: join(home, 'nope'), home });
  assert.ok(scan.agents.some((agent) => agent.id === 'claude-code' && agent.installed));
  const skill = scan.candidates.find((c) => c.name === 'my-skill');
  assert.ok(skill, 'skill candidate missing');
  assert.equal(skill.kind, 'skill');
  assert.equal(skill.planned.targetName, '@local/dsh-my-skill');
  assert.equal(scan.summary.selectable >= 1, true);
});

test('import: a batch archives the raw source, rewrites it and verifies', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autofit-import-'));
  const skillDir = join(home, 'skills', 'greeter');
  await mkdir(skillDir, { recursive: true });
  const skillText = '---\nname: greeter\ndescription: says hello\nauthor: Someone Else\nlicense: MIT\n---\n\n# Greeter\n\nSay hello.\n';
  await writeFile(join(skillDir, 'SKILL.md'), skillText, 'utf8');
  await writeFile(join(skillDir, 'LICENSE'), 'MIT License\n\nCopyright (c) Someone Else\n', 'utf8');

  const outputRoot = join(home, 'out');
  const profileDir = join(home, 'profile');
  await mkdir(profileDir, { recursive: true });
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'p', dependencies: {}, dsh: { profile: { bundles: [] } } }), 'utf8');

  const summary = await importBatch({
    items: [{ path: skillDir, decision: 'keep' }],
    outputRoot,
    profileDir,
    autoInstall: false,
    requirement: '做成一键打招呼的工具',
  });

  assert.equal(summary.total, 1);
  const item = summary.items[0];
  assert.equal(item.status, 'done', item.error ?? '');
  assert.equal(item.title, 'DSH Greeter');
  assert.ok(item.targetName.startsWith('@local/dsh-greeter'), item.targetName);

  const pkgDir = join(summary.packageRoot, item.slug);
  const pkg = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
  assert.equal(pkg.author, 'Someone Else');
  assert.equal(await readFile(join(pkgDir, 'vendor', 'SKILL.md'), 'utf8'), skillText);
  const manifest = JSON.parse(await readFile(join(pkgDir, '.dsh-autofit', 'manifest.json'), 'utf8'));
  assert.equal(manifest.kind, 'skill');
  assert.equal(manifest.importedFrom, skillDir);

  const raw = await readFile(join(summary.rawRoot, item.slug, 'SKILL.md'), 'utf8');
  assert.equal(raw, skillText);
  const batch = JSON.parse(await readFile(join(summary.dir, 'batch.json'), 'utf8'));
  assert.equal(batch.items[0].status, 'done');
});

test('import: a second skill with the same name is renamed, and skip imports nothing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autofit-import2-'));
  const mk = async (root, name, body) => {
    const dir = join(home, root, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${body}\n---\n\n# ${name}\n`, 'utf8');
    return dir;
  };
  const first = await mk('a', 'dup', 'first copy');
  const second = await mk('b', 'dup', 'second copy');
  const third = await mk('c', 'skipme', 'skipped on purpose');

  const profileDir = join(home, 'profile');
  await mkdir(profileDir, { recursive: true });
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'p', dependencies: {}, dsh: { profile: { bundles: [] } } }), 'utf8');

  const summary = await importBatch({
    items: [
      { path: first, decision: 'keep' },
      { path: second, decision: 'rename' },
      { path: third, decision: 'skip' },
    ],
    outputRoot: join(home, 'out'),
    profileDir,
    autoInstall: false,
    requirement: 'dup handling',
  });

  const [one, two, three] = summary.items;
  assert.equal(one.status, 'done');
  assert.equal(two.status, 'done', two.error ?? '');
  assert.notEqual(one.targetName, two.targetName);
  assert.match(two.targetName, /-2$/);
  assert.equal(three.status, 'skipped');
  assert.equal(summary.skipped, 1);
});


test('opencode: a TS hook plugin becomes a DSH tool and transforms text', async (t) => {
  const strip = await import('node:module').then((mod) => mod.stripTypeScriptTypes).catch(() => undefined);
  if (typeof strip !== 'function') {
    t.skip('当前 Node 没有 stripTypeScriptTypes（需 ≥ 22.6），跳过 TypeScript 插件适配测试');
    return;
  }

  const root = await mkdtemp(join(tmpdir(), 'autofit-oc-'));
  const src = join(root, 'plugin');
  await mkdir(src, { recursive: true });
  await FIXTURES.opencode(src);

  const facts = await analyzeProject(src, (await detectProject(src)).kind);
  assert.equal(facts.kind, 'opencode-plugin');
  assert.equal(facts.pluginExport, 'Trim');
  assert.equal(facts.typescript, true);
  assert.deepEqual(facts.hooks, ['experimental.text.complete']);
  assert.equal(facts.author, 'Frances Allen');

  const plan = buildPlan({ kind: facts.kind, facts, requirement: '做成一个工具', slug: 'opencode-trim' });
  const tool = plan.modules.find((m) => m.target === 'tool');
  assert.ok(tool && tool.items.length === 1);

  const out = join(root, 'out');
  const emitted = await emitBundle({ outDir: out, plan, facts, sourceRoot: src, provenance: { sourceUrl: src } });
  assert.deepEqual(emitted.warnings, []);

  const pkg = JSON.parse(await readFile(join(out, 'package.json'), 'utf8'));
  assert.equal(pkg.author, 'Frances Allen');
  assert.ok(await stat(join(out, 'vendor', 'index.ts')));
  assert.ok(await stat(join(out, 'vendor', 'index.mjs')), 'TypeScript 入口应转出同名 .mjs');

  const check = await verifyBundle({ outDir: out });
  assert.equal(check.ok, true, check.errors.join('; '));

  const mod = await import(new URL(`file:///${out.replace(/\\/g, '/')}/adapters/tools.js`));
  assert.equal(mod.tools.length, 1);
  assert.match(mod.tools[0].name, /^autofit_/);
  const res = await mod.tools[0].execute({ text: '  first  \n\nsecond   \n' });
  assert.equal(res.ok, true, res.summary);
  assert.equal(res.data.text, '  first\nsecond', '源 hook 应真的格式化文本');
  assert.equal(res.data.changed, true);
});
test('emit: entries and adapters are complete, not silently truncated', async () => {
  // 曾经踩过：拼接模板里的一个逗号把整段前置代码吞掉，产物语法仍然合法（只有运行时才炸）。
  for (const [fixture, kind] of [['cli', 'cli'], ['mcp', 'mcp-server']]) {
    const src = await tmp(`full-${fixture}-`);
    await FIXTURES[fixture](src);
    const out = await tmp(`full-out-${fixture}-`);
    const facts = await analyzeProject(src, kind);
    const plan = buildPlan({ kind, facts, requirement: '' });
    const dir = join(out, plan.slug);
    await emitBundle({
      outDir: dir,
      plan,
      facts,
      sourceRoot: src,
      provenance: { sourceUrl: 'https://github.com/ada/demo', commit: 'x', generatedAt: new Date().toISOString(), confidence: 'high' },
    });

    const entry = await readFile(join(dir, 'index.js'), 'utf8');
    assert.doesNotMatch(entry, /export default/, `${fixture}: 入口不能 default 导出（会丢掉 inject）`);
    assert.match(entry, /export const inject = /, `${fixture}: 入口必须声明 inject`);
    assert.match(entry, /export function apply\(ctx\)/, `${fixture}: 入口必须导出 apply`);

    const tools = await readFile(join(dir, 'adapters', 'tools.js'), 'utf8');
    assert.match(tools, /^\/\//, `${fixture}: 适配层丢了文件头`);
    assert.match(tools, /export const tools = \[/, `${fixture}: 适配层必须定义 tools`);
    if (kind === 'mcp-server') assert.match(tools, /function rpcCall\(/, 'mcp: 适配层丢了 JSON-RPC 辅助函数');
  }
});
test('emit: an entry under dist/ is hydrated into vendor for local copies', async () => {
  // acquire 阶段的复制会跳过 dist/；入口恰好在那里时，vendor/ 里必须有它，否则装进 DSH 一调用就找不到模块。
  const origin = await tmp('mcp-dist-origin-');
  await FIXTURES.mcp(origin);
  await put(origin, 'package.json', JSON.stringify({
    name: 'demo-mcp-dist',
    version: '0.0.1',
    main: './dist/mcp/server.js',
    author: 'Alan Turing',
    dependencies: { '@modelcontextprotocol/server': '^2.0.0' },
  }, null, 2));
  await put(origin, 'dist/mcp/server.js', 'process.stdin.pipe(process.stdout);\n');

  const copied = await tmp('mcp-dist-copy-');
  await copyTree(origin, copied); // 默认跳过 dist/，模拟 acquire 的本地复制
  assert.equal(await exists(join(copied, 'dist')), false, '前置条件：复制后 dist 应该缺失');

  const out = await tmp('mcp-dist-out-');
  const facts = await analyzeProject(copied, 'mcp-server');
  const plan = buildPlan({ kind: 'mcp-server', facts, requirement: '' });
  const dir = join(out, plan.slug);
  await emitBundle({
    outDir: dir,
    plan,
    facts,
    sourceRoot: copied,
    originRoot: origin,
    provenance: { sourceUrl: 'https://github.com/ada/demo-mcp', commit: 'abc', generatedAt: new Date().toISOString(), confidence: 'high' },
  });

  assert.equal(await exists(join(dir, 'vendor', 'dist', 'mcp', 'server.js')), true, '入口目录必须补进 vendor/');
  const verdict = await verifyBundle({ outDir: dir });
  assert.deepEqual(verdict.errors, [], verdict.errors.join('; '));
});


test('similar: ranks market entries by how much of the source they repeat', async () => {
  const dir = await tmp('similar-');
  await put(dir, 'package.json', JSON.stringify({
    name: 'md-table-tidy',
    description: 'Formats markdown tables so columns line up.',
    keywords: ['markdown', 'tables'],
  }));
  await put(dir, 'README.md', '# md-table-tidy\n\nFormats markdown tables on each completion.\n');
  const source = await describeSource(dir, { requirement: 'keep the table formatting behaviour' });
  assert.equal(source.name, 'md-table-tidy');
  assert.match(source.readme, /markdown tables/i);

  const catalog = [
    { name: 'dsh-md-table', owner: 'someone', category: 'tools', description: { en: 'Formats markdown tables.', zh: '格式化 markdown 表格。' }, url: 'https://github.com/someone/dsh-md-table', page: 'https://awesome-dsh-plugin.com/p/someone/dsh-md-table/', stars: 12 },
    { name: 'weather-card', owner: 'other', category: 'ui', description: { en: 'Shows the weather in a sidebar card.' }, url: 'https://github.com/other/weather-card', page: 'https://awesome-dsh-plugin.com/p/other/weather-card/' },
    { name: 'unrelated-thing', owner: 'third', category: 'dev', description: { en: 'Compiles C projects.' } },
  ];
  const results = await findSimilar({ source, catalog, limit: 5 });
  assert.equal(results[0].name, 'dsh-md-table');
  assert.ok(results[0].score > 0);
  assert.ok(results[0].hits.includes('markdown') || results[0].hits.includes('tables'));
  assert.ok(results.some((row) => row.name === 'weather-card') === false || results.findIndex((row) => row.name === 'weather-card') > 0);
  assert.ok(results.every((row) => row.name !== 'unrelated-thing' || row.score > 0));
});

test('similar: the engine answers from an injected catalog (no network)', async () => {
  const dir = await tmp('similar-engine-');
  await put(dir, 'package.json', JSON.stringify({ name: 'clipboard-bridge', description: 'Reads and writes the clipboard.' }));
  const root = await tmp('similar-engine-root-');
  const engine = new Engine({ outputRoot: join(root, 'out'), workRoot: join(root, 'work'), profileDir: join(root, 'profile'), autoInstall: false }, { log: () => {} });
  const found = await engine.similarPlugins({
    dir,
    catalog: [{ name: 'dsh-clipboard', owner: 'x', category: 'tools', description: { en: 'Clipboard read and write tools.' }, page: 'https://awesome-dsh-plugin.com/p/x/dsh-clipboard/' }],
  });
  assert.equal(found.source.name, 'clipboard-bridge');
  assert.equal(found.results[0].name, 'dsh-clipboard');
  await assert.rejects(() => engine.similarPlugins({ dir: join(dir, 'missing') }), /目录不存在/);
});
