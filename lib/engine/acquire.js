// Acquires the source project: shallow clone for URLs, a verified copy for local paths.
// Both land under workRoot so a later emit can treat them identically.
import { mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { dirExists, ensureDir, run, slugify, copyTree } from '../util.js';

const URL_RE = /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/i;

export function isRemoteSource(source) {
  return URL_RE.test(String(source ?? '').trim());
}

/**
 * @returns {Promise<{root:string, provenance:object}>}
 */
export async function acquireSource({ source, workRoot, timeoutMs = 180_000, log = () => {} }) {
  const raw = String(source ?? '').trim().replace(/^["']|["']$/g, '');
  if (!raw) throw new Error('源地址为空：请填 GitHub 地址或本地路径');
  await ensureDir(workRoot);

  if (isRemoteSource(raw)) {
    const slug = slugify(raw.split('/').filter(Boolean).pop()?.replace(/\.git$/, '') ?? 'repo');
    const dest = join(workRoot, 'src', `${slug}-${Date.now().toString(36)}`);
    await ensureDir(join(workRoot, 'src'));
    log(`克隆 ${raw}`);
    const res = await run('git', ['clone', '--depth', '1', raw, dest], { timeoutMs });
    if (res.code !== 0) {
      const hint = /not found|Could not resolve|Authentication|permission denied/i.test(res.stderr + res.stdout)
        ? '（地址不存在、私有仓库或网络不可达）'
        : '';
      throw new Error(`git clone 失败${hint}：${(res.stderr || res.stdout).slice(0, 600) || '无输出'}。也可改用本地路径。`);
    }
    const head = await run('git', ['-C', dest, 'rev-parse', 'HEAD'], { timeoutMs: 30_000 });
    const commit = head.code === 0 ? head.stdout : null;
    let remote = null;
    try {
      remote = (await run('git', ['-C', dest, 'config', '--get', 'remote.origin.url'], { timeoutMs: 15_000 })).stdout || raw;
    } catch {
      remote = raw;
    }
    log(`已克隆到 ${dest}${commit ? ` @ ${commit.slice(0, 8)}` : ''}`);
    return { root: dest, provenance: { sourceUrl: remote || raw, commit, mode: 'git', fetchedAt: new Date().toISOString() } };
  }

  const local = resolve(raw);
  if (!(await dirExists(local))) {
    throw new Error(`本地路径不存在或不是目录：${local}`);
  }
  const slug = slugify(local.split(/[\\/]/).filter(Boolean).pop() ?? 'project');
  const dest = join(workRoot, 'src', `${slug}-${Date.now().toString(36)}`);
  await ensureDir(dest);
  log(`复制本地项目 ${local}`);
  await copyTree(local, dest);
  let commit = null;
  const head = await run('git', ['-C', local, 'rev-parse', 'HEAD'], { timeoutMs: 30_000 });
  if (head.code === 0) commit = head.stdout;
  return { root: dest, provenance: { localPath: local, commit, mode: 'copy', fetchedAt: new Date().toISOString() } };
}

export async function scratchDir(prefix = 'dsh-autofit-') {
  return mkdtemp(join(tmpdir(), prefix));
}
