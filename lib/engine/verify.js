// Structural + syntax verification of an emitted bundle. A bundle that fails here is
// never installed: keeping a broken package out of the profile is the whole point.
import { readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { dirExists, fileExists, isPlainObject, readJson, run } from '../util.js';

// index.js is not listed here: the entry is whatever package.json main points at,
// which inherited bundles keep from the source.
const REQUIRED = ['package.json', 'cordis.patch.yml', 'icon.svg', 'docs/DETAIL.md', 'NOTICE', '.dsh-autofit/manifest.json'];

async function jsFiles(root, rel = '', acc = []) {
  const entries = await readdir(join(root, rel), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === 'node_modules' || entry.name === '.dsh-autofit') continue;
      await jsFiles(root, relPath, acc);
    } else if (entry.isFile() && /\.(js|mjs|cjs)$/.test(entry.name)) {
      acc.push(relPath);
    }
  }
  return acc;
}

function sameAuthor(a, b) {
  if (a == null && b == null) return true;
  if (typeof a === 'string' || typeof b === 'string') return JSON.stringify(a) === JSON.stringify(b);
  if (isPlainObject(a) && isPlainObject(b)) {
    return (a.name ?? '') === (b.name ?? '') && (a.email ?? '') === (b.email ?? '') && (a.url ?? '') === (b.url ?? '');
  }
  return false;
}

/**
 * @returns {Promise<{ok:boolean, errors:string[], warnings:string[], checks:Array}>}
 */
export async function verifyBundle({ outDir, expect = {} } = {}) {
  const dir = resolve(outDir);
  const errors = [];
  const warnings = [];
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });

  const present = {};
  for (const rel of REQUIRED) present[rel] = await fileExists(join(dir, rel));
  const hasPanelClient = await fileExists(join(dir, 'client.js'));
  if (hasPanelClient) present['client.js'] = true;
  const missing = REQUIRED.filter((rel) => !present[rel]);
  add('必需文件', missing.length === 0, missing.length ? `缺：${missing.join(', ')}` : '齐全');
  if (missing.length) errors.push(`缺少必需文件：${missing.join(', ')}`);

  const pkg = await readJson(join(dir, 'package.json'));
  if (!pkg) {
    errors.push('package.json 无法解析');
    add('package.json', false, '无法解析');
  } else {
    const okName = typeof pkg.name === 'string' && pkg.name.length > 0;
    add('包名', okName, String(pkg.name ?? ''));
    if (!okName) errors.push('package.json 缺 name');
    if (pkg.type !== 'module') warnings.push('package.json 未声明 type: module');
    const mainRel = typeof pkg.main === 'string' ? pkg.main : null;
    const mainOk = mainRel ? await fileExists(join(dir, mainRel)) : false;
    add('入口文件', mainOk, mainRel ?? '未声明 main');
    if (!mainOk) errors.push(`main 指向的文件不存在：${mainRel ?? '(未声明)'}`);
    const patchRel = pkg.dsh?.bundle?.patch;
    add('dsh.bundle.patch', Boolean(patchRel), String(patchRel ?? '未声明'));
    if (!patchRel) errors.push('package.json 缺 dsh.bundle.patch');
    if (hasPanelClient) {
      const clientOk = Boolean(pkg.exports?.['./client']);
      add('client 导出', clientOk, clientOk ? './client.js' : '缺 exports["./client"]');
      if (!clientOk) errors.push('有 client.js 但 package.json 未导出 ./client');
    }
  }

  const patchText = await (await import('node:fs/promises')).readFile(join(dir, 'cordis.patch.yml'), 'utf8').catch(() => null);
  if (patchText == null) {
    errors.push('cordis.patch.yml 无法读取');
    add('cordis.patch.yml', false, '无法读取');
  } else {
    const okStructure = /-\s*insert:/.test(patchText) && /\n\s+-\s+id:/.test(`\n${patchText}`);
    add('patch 结构', okStructure, okStructure ? 'insert + id 齐全' : '缺 insert 或 id');
    if (!okStructure) errors.push('cordis.patch.yml 缺 insert 列表或 id');
    // The patch row loads a module by package name: if it disagrees with package.json
    // the host resolves nothing (or the wrong bundle) and the plugin silently never runs.
    const rowName = /^\s+name:\s*["']?([^"'\s]+)["']?\s*$/m.exec(patchText)?.[1] ?? null;
    const sameName = Boolean(pkg?.name && rowName === pkg.name);
    add('patch 指向的包名', sameName, rowName ?? '未声明 name');
    if (rowName && !sameName) errors.push(`cordis.patch.yml 的 name（${rowName}）与 package.json（${pkg?.name}）不一致`);
  }

  // Syntax: parse every adapter/host file as ESM (bundle declares type: module).
  const files = await jsFiles(dir);
  const bad = [];
  for (const rel of files) {
    const res = await run(process.execPath, ['--check', join(dir, rel)], { timeoutMs: 30_000 });
    if (res.code !== 0) bad.push(`${rel}: ${(res.stderr || res.stdout).split('\n').slice(0, 3).join(' ')}`);
  }
  add('语法检查', bad.length === 0, bad.length ? bad.join(' | ') : `${files.length} 个文件通过`);
  if (bad.length) errors.push(`语法错误：${bad.join(' | ')}`);

  // Signature: the manifest is the record of what the source declared.
  const manifest = await readJson(join(dir, '.dsh-autofit', 'manifest.json'));
  if (manifest) {
    const sig = manifest.signature ?? {};
    if (pkg) {
      const okAuthor = sameAuthor(pkg.author ?? null, sig.author ?? null);
      add('作者签名', okAuthor, okAuthor ? '与源一致' : `生成包 ${JSON.stringify(pkg.author ?? null)} ≠ 源 ${JSON.stringify(sig.author ?? null)}`);
      if (!okAuthor) errors.push('作者签名与源不一致（allowlist 校验失败）');
      if (!sig.author && !sig.authorName) warnings.push('源项目未声明作者：已留空并写入 NOTICE');
      const okLicense = Boolean(pkg.license) || Boolean(sig.licenseFile);
      add('许可', okLicense, String(pkg.license ?? sig.licenseFile ?? '未声明'));
      if (!okLicense) warnings.push('包未声明许可证');
    }
  } else {
    add('签名清单', false, '缺 .dsh-autofit/manifest.json');
    errors.push('缺 .dsh-autofit/manifest.json');
  }

  // Locale titles drive the plugin list; empty titles look broken in the UI.
  // Inherited bundles keep the source's own locale layout, so only check
  // bundles whose locale files this tool generated.
  if (manifest?.mode !== 'inherit') {
    for (const loc of ['zh', 'en']) {
      const file = join(dir, 'locale', `${loc}.json`);
      const data = await readJson(file);
      const title = data?.meta?.title;
      add(`locale/${loc}.json`, Boolean(title), String(title ?? '缺 meta.title'));
      if (!title) warnings.push(`locale/${loc}.json 缺 meta.title`);
    }
  }

  // Registered names: the manifest is what the panel shows the user, so every
  // name it promises must really exist in the emitted adapter code.
  if (manifest) {
    const promised = Array.isArray(manifest.entry?.toolNames) ? manifest.entry.toolNames : [];
    if (promised.length) {
      let code = '';
      for (const rel of files.filter((f) => f.startsWith('adapters/') || f === 'index.js')) {
        code += await readFile(join(dir, rel), 'utf8').catch(() => '');
      }
      const missingNames = promised.filter((name) => !code.includes(JSON.stringify(name)));
      add('注册的工具名', missingNames.length === 0, missingNames.length ? `产物里找不到：${missingNames.join(', ')}` : promised.join(', '));
      if (missingNames.length) errors.push(`manifest 记录的工具名在产物代码里不存在：${missingNames.join(', ')}`);
    }
  }

  if (expect.name && pkg && pkg.name !== expect.name) errors.push(`包名不符：期望 ${expect.name}，实际 ${pkg.name}`);
  if (expect.kind && manifest && manifest.kind !== expect.kind) warnings.push(`类型记录不一致：${manifest.kind} ≠ ${expect.kind}`);

  return { ok: errors.length === 0, errors, warnings, checks };
}

export { dirExists, isAbsolute };
