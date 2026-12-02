// Small, dependency-free helpers shared by the AutoFit engine and host bridge.
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';

export function slugify(input) {
  const s = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (s || 'project').slice(0, 48).replace(/-+$/g, '') || 'project';
}

export function nowIso() {
  return new Date().toISOString();
}

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export async function fileExists(p) {
  try {
    const st = await stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

export async function dirExists(p) {
  try {
    const st = await stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

/** Runs a command without a shell and never rejects. */
export function run(cmd, args = [], options = {}) {
  const { cwd, timeoutMs = 120_000, env, maxBuffer = 8 * 1024 * 1024 } = options;
  return new Promise((resolvePromise) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, env: env ? { ...process.env, ...env } : process.env, maxBuffer, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? -1 : 0;
        resolvePromise({
          code,
          stdout: String(stdout ?? '').trim(),
          stderr: String(stderr ?? '').trim(),
          error: error ?? null,
        });
      },
    );
  });
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.dsh-autofit', 'dist', 'build', '.next', 'coverage', '.superpowers', '.idea', '.vscode-test']);

/** Recursively copies src -> dst. `skip(name, fullPath)` may veto entries. */
export async function copyTree(src, dst, options = {}) {
  const { skip, keepDirs } = options;
  const keep = new Set(keepDirs ?? []);
  const copied = [];
  async function walk(from, to) {
    await mkdir(to, { recursive: true });
    let entries;
    try {
      entries = await readdir(from, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fromPath = join(from, entry.name);
      const toPath = join(to, entry.name);
      if (skip && skip(entry.name, fromPath)) continue;
      if (entry.isDirectory()) {
        if (!keep.has(entry.name) && SKIP_DIRS.has(entry.name)) continue;
        await walk(fromPath, toPath);
      } else if (entry.isFile()) {
        await mkdir(dirname(toPath), { recursive: true });
        const buf = await readFile(fromPath);
        await writeFile(toPath, buf);
        copied.push(relative(dst, toPath).replaceAll('\\', '/'));
      }
    }
  }
  await walk(src, dst);
  return copied;
}

/** Safely resolves `child` under `root`; returns null when it escapes. */
export function safeJoin(root, child) {
  const base = resolve(root);
  const target = resolve(base, child);
  const rel = relative(base, target);
  if (rel === '' || (!rel.startsWith('..') && !resolve(rel).startsWith('..'))) return target;
  return null;
}

export function clampText(text, max = 4000) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n…（已截断，共 ${s.length} 字符）` : s;
}

/** Minimal JSON-schema check used by the generated-package verifier. */
export function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function existsOrNull(p) {
  return existsSync(p) ? p : null;
}

/** 127.0.0.0/8, ::1 and the IPv4-mapped forms of both. */
export function isLoopback(address) {
  const addr = String(address ?? '').replace(/^::ffff:/i, '');
  return /^127\./.test(addr) || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === 'localhost';
}
