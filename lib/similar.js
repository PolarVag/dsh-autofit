/**
 * Looks for DSH plugins that already do what a source project does.
 *
 * The catalog is the market's own index (the same JSON the market app reads),
 * so every hit can be opened in the market and installed from there. Nothing
 * here installs anything: this module only answers "does somebody already
 * cover this?" and points at where it lives.
 */

import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { dshHome } from './config.js';
import { ensureDir, readJson } from './util.js';

export const CATALOG_URL = 'https://awesome-dsh-plugin.com/plugins.json';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_README = 4000;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'was', 'were',
  'has', 'have', 'its', 'it', 'a', 'an', 'of', 'to', 'in', 'on', 'by', 'or', 'as', 'at', 'be',
  'is', 'can', 'will', 'not', 'but', 'all', 'any', 'one', 'use', 'used', 'using', 'plugin',
  'plugins', 'dsh', 'harness', 'deepseek', 'package', 'readme', 'install', 'how', 'what',
  '插件', '支持', '可以', '使用', '一个', '这个', '以及', '用于', '通过', '进行', '自动', '功能',
]);

export function tokenize(text) {
  const tokens = new Set();
  const prepared = String(text ?? '').toLowerCase();
  for (const match of prepared.matchAll(/[a-z0-9][a-z0-9+#.]{2,}/g)) {
    const word = match[0].replace(/\.$/, '');
    if (!STOPWORDS.has(word)) {
      tokens.add(word);
    }
  }
  for (const match of prepared.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0];
    for (let index = 0; index + 1 < run.length; index += 1) {
      const bigram = run.slice(index, index + 2);
      if (!STOPWORDS.has(bigram)) {
        tokens.add(bigram);
      }
    }
  }
  return tokens;
}

function descriptionOf(entry) {
  const value = entry?.description;
  if (typeof value === 'string') {
    return value;
  }
  return [value?.zh, value?.en].filter(Boolean).join(' ');
}

/** What we know about the source, in the shape the scorer wants. */
export async function describeSource(dir, extra = {}) {
  const manifest = (await readJson(join(dir, '.dsh-autofit', 'manifest.json'), null)) ?? {};
  const pkg = (await readJson(join(dir, 'package.json'), null)) ?? {};
  let readme = extra.readme ?? '';
  if (!readme) {
    const text = await readFile(join(dir, 'README.md'), 'utf8').catch(() => '');
    readme = text.slice(0, MAX_README);
  }
  // A generated bundle's README is the vendored original (or ours); both say
  // more about what the plugin does than the one-line description does.
  if (!readme) {
    const text = await readFile(join(dir, 'vendor', 'README.md'), 'utf8').catch(() => '');
    readme = text.slice(0, MAX_README);
  }
  return {
    name: String(pkg.name ?? manifest.target ?? ''),
    title: String(extra.title ?? manifest.title ?? pkg.name ?? ''),
    description: String(extra.description ?? pkg.description ?? ''),
    keywords: Array.isArray(pkg.keywords) ? pkg.keywords : [],
    kind: String(manifest.kind ?? extra.kind ?? ''),
    requirement: String(extra.requirement || manifest.requirement || ''),
    readme,
  };
}

const idfCache = new WeakMap();

/**
 * How rare a word is across the whole catalog. A word every listing uses
 * ("support", "mode") says nothing; a word few listings use ("markdown")
 * says a lot. Cached per catalog array so repeated searches stay cheap.
 */
function idfOf(entries) {
  const cached = idfCache.get(entries);
  if (cached) {
    return cached;
  }
  const counts = new Map();
  for (const entry of entries) {
    const tokens = tokenize(`${entry?.name ?? ''} ${descriptionOf(entry)}`);
    for (const token of tokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  const built = { counts, total: Math.max(1, entries.length) };
  idfCache.set(entries, built);
  return built;
}

function weightOf(token, stats) {
  const df = stats.counts.get(token) ?? 0;
  // In a big catalog a word every listing repeats is not evidence of anything.
  // Small catalogs (tests, offline copies) keep every word, or nothing matches.
  if (stats.total >= 50 && df / stats.total > 0.25) {
    return 0;
  }
  return Math.log(1 + stats.total / (1 + df));
}

function scoreEntry(entry, haystack, stats) {
  const nameTokens = tokenize(entry?.name);
  const bodyTokens = tokenize(`${descriptionOf(entry)} ${(entry?.capabilities ?? []).join?.(' ') ?? ''}`);
  const hits = [];
  for (const token of haystack.tokens) {
    const weight = weightOf(token, stats);
    if (weight <= 0) {
      continue;
    }
    if (nameTokens.has(token)) {
      hits.push({ token, weight: weight * 2.5 });
    } else if (bodyTokens.has(token)) {
      hits.push({ token, weight });
    }
  }
  hits.sort((left, right) => right.weight - left.weight);
  // Summing every weak overlap lets a long description outscore a real match;
  // the few strongest shared words are what "similar" means here.
  const strongest = hits.slice(0, 5);
  return {
    score: strongest.reduce((total, hit) => total + hit.weight, 0),
    hits: strongest.map((hit) => hit.token),
  };
}

/** The generated scope and prefix say nothing about what the plugin does. */
function plainName(name) {
  return String(name ?? '')
    .replace(/^@[^/]+\//, '')
    .replace(/^dsh-autofit-/, '')
    .replace(/^autofit-/, '');
}

/**
 * Searches the catalog. `catalog` can be injected (tests, cached copies); when
 * absent the market's own index is fetched and cached on disk for six hours.
 */
export async function findSimilar({ source, catalog = null, limit = 8, log = () => {} }) {
  const entries = catalog ?? (await loadCatalog({ log }));
  // Deliberately neither the README body nor the requirement: prose is full of
  // incidental words, and the requirement describes the change, not the plugin.
  const haystack = {
    tokens: tokenize(
      [plainName(source?.name), plainName(source?.title), source?.description, (source?.keywords ?? []).join(' ')]
        .filter(Boolean)
        .join('\n'),
    ),
  };
  const ours = String(source?.name ?? '').toLowerCase();
  const stats = idfOf(entries);
  const results = [];
  for (const entry of entries) {
    if (!entry?.name) {
      continue;
    }
    if (ours && `@local/${ours}` === String(entry.npm ?? '').toLowerCase()) {
      continue;
    }
    const { score, hits } = scoreEntry(entry, haystack, stats);
    if (score < 1) {
      continue;
    }
    results.push({
      name: entry.name,
      owner: entry.owner ?? '',
      category: entry.category ?? '',
      url: entry.url ?? '',
      page: entry.page ?? (entry.owner && entry.name ? `https://awesome-dsh-plugin.com/p/${entry.owner}/${entry.name}/` : ''),
      description: descriptionOf(entry).slice(0, 320),
      stars: Number.isFinite(entry.stars) ? entry.stars : null,
      downloads: Number.isFinite(entry.downloads) ? entry.downloads : null,
      score,
      hits,
    });
  }
  results.sort((left, right) => right.score - left.score || (right.stars ?? 0) - (left.stars ?? 0));
  return results.slice(0, limit);
}

export function catalogCachePath() {
  return join(dshHome(), 'dsh-autofit', 'cache', 'plugins.json');
}

async function catalogFresh(path) {
  try {
    const info = await stat(path);
    return Date.now() - info.mtimeMs < CACHE_TTL_MS;
  } catch {
    return false;
  }
}

async function readCatalogFile(path) {
  const raw = await readFile(path, 'utf8');
  const parsed = JSON.parse(raw);
  const plugins = Array.isArray(parsed) ? parsed : parsed?.plugins;
  if (!Array.isArray(plugins)) {
    throw new Error('插件市场索引格式无法识别');
  }
  return plugins;
}

export async function loadCatalog({ log = () => {}, force = false } = {}) {
  const path = catalogCachePath();
  if (!force && (await catalogFresh(path))) {
    try {
      const cached = await readCatalogFile(path);
      log(`similar: 用缓存的市场索引（${cached.length} 个插件）`);
      return cached;
    } catch (error) {
      log(`similar: 缓存不可用，重新下载（${error.message}）`);
    }
  }
  log('similar: 下载插件市场索引…');
  let response;
  try {
    response = await fetch(CATALOG_URL, { headers: { accept: 'application/json' } });
  } catch (error) {
    throw new Error(`无法访问插件市场索引（网络不可用）：${error.message}`);
  }
  if (!response.ok) {
    throw new Error(`插件市场索引返回 HTTP ${response.status}`);
  }
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('插件市场索引不是合法 JSON');
  }
  const plugins = Array.isArray(parsed) ? parsed : parsed?.plugins;
  if (!Array.isArray(plugins)) {
    throw new Error('插件市场索引格式无法识别');
  }
  await ensureDir(dirname(path));
  // The cache is disposable: a half-written file only costs one refetch, so a
  // plain write beats a temp-file dance that Windows can refuse while locked.
  await writeFile(path, JSON.stringify({ plugins }), 'utf8');
  log(`similar: 索引已缓存（${plugins.length} 个插件）`);
  return plugins;
}

/** A one-line hint for the panel: why this result is on the list. */
export function similarityHint(item) {
  const hits = (item?.hits ?? []).slice(0, 3);
  if (!hits.length) {
    return '';
  }
  return `命中：${hits.join('、')}`;
}

export default { findSimilar, loadCatalog, describeSource, catalogCachePath, CATALOG_URL };
