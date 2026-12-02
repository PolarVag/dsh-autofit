// In-memory job registry for migration runs. Deliberately not persisted:
// a run that outlives the process is stale, and its artefact directory is the truth.
import { nowIso } from './util.js';

const MAX_LOG_LINES = 2000;

export function createJobs({ maxRuns = 20 } = {}) {
  const jobs = new Map();
  const order = [];
  let seq = 0;

  function trim() {
    while (order.length > maxRuns) {
      const oldest = order.shift();
      const job = jobs.get(oldest);
      if (job && job.status === 'running') {
        order.push(oldest);
        break;
      }
      jobs.delete(oldest);
    }
  }

  return {
    start(kind, meta = {}) {
      seq += 1;
      const id = `${kind}-${Date.now().toString(36)}-${seq}`;
      const job = {
        id,
        kind,
        status: 'running',
        startedAt: nowIso(),
        finishedAt: null,
        meta,
        log: [],
        result: null,
        error: null,
        cancelRequested: false,
      };
      jobs.set(id, job);
      order.push(id);
      trim();
      return job;
    },
    append(id, line, level = 'info') {
      const job = jobs.get(id);
      if (!job) return;
      const text = String(line ?? '');
      job.log.push({ at: nowIso(), level, text });
      if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
    },
    finish(id, result) {
      const job = jobs.get(id);
      if (!job) return null;
      job.status = 'done';
      job.finishedAt = nowIso();
      job.result = result ?? null;
      return job;
    },
    fail(id, message) {
      const job = jobs.get(id);
      if (!job) return null;
      job.status = 'failed';
      job.finishedAt = nowIso();
      job.error = String(message ?? '未知错误');
      return job;
    },
    cancel(id) {
      const job = jobs.get(id);
      if (!job || job.status !== 'running') return false;
      job.cancelRequested = true;
      return true;
    },
    get(id) {
      return jobs.get(id) ?? null;
    },
    latest() {
      const id = order[order.length - 1];
      return id ? jobs.get(id) ?? null : null;
    },
    list() {
      return order.map((id) => {
        const job = jobs.get(id);
        return job
          ? { id: job.id, kind: job.kind, status: job.status, startedAt: job.startedAt, finishedAt: job.finishedAt, meta: job.meta }
          : null;
      }).filter(Boolean).reverse();
    },
    /** Public view: log tail + short result, safe to ship over the bridge. */
    view(id, { tail = 400 } = {}) {
      const job = jobs.get(id);
      if (!job) return null;
      return {
        id: job.id,
        kind: job.kind,
        status: job.status,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        error: job.error,
        result: job.result,
        logTail: job.log.slice(-tail),
        logCount: job.log.length,
      };
    },
  };
}
