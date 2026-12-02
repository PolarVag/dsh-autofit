// One-off demo: migrate a real local DSH plugin with AutoFit, without touching
// the profile (autoInstall: false) so the original install stays the only copy.
import { resolveConfig } from '../lib/config.js';
import { Engine } from '../lib/engine/index.js';

const source = process.argv[2];
if (!source) {
  console.error('usage: node scripts/demo-migrate.mjs <local dir>');
  process.exit(2);
}

const engine = new Engine(resolveConfig({ autoInstall: false }));
const job = engine.startRun({ source, requirement: '保留原功能，补全 DSH 清单与配置项' });
const deadline = Date.now() + 120_000;
while (Date.now() < deadline) {
  const current = engine.jobs.get(job.id);
  if (current && current.status !== 'running') break;
  await new Promise((r) => setTimeout(r, 200));
}
const done = engine.jobs.get(job.id);
console.log(done.log.map((l) => `[${l.level}] ${l.text}`).join('\n'));
console.log('---');
console.log(JSON.stringify({ status: done.status, error: done.error, result: done.result }, null, 2));
process.exit(done.status === 'done' ? 0 : 1);
