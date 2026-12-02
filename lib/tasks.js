// Task records. One record per 改造: the panel creates it together with a new
// Session, the Session's agent reports back through the Tool, and the record is
// what the panel lists afterwards. Persisted so the list survives a restart.
import { nowIso, readJson, writeJson } from './util.js';

const MAX_TASKS = 100;

export function createTaskStore({ filePath, log = () => {} }) {
  let loaded = null;
  let chain = Promise.resolve();

  function nextId() {
    return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  async function load() {
    if (loaded) return loaded;
    const data = await readJson(filePath, null);
    loaded = Array.isArray(data?.tasks) ? data.tasks.filter((task) => task && typeof task.id === 'string') : [];
    return loaded;
  }

  // Serialize writes: two quick creates must not interleave and lose one.
  function commit(mutate) {
    const run = chain.then(async () => {
      await load();
      const value = await mutate(loaded);
      await writeJson(filePath, { version: 1, tasks: loaded.slice(0, MAX_TASKS) });
      return value;
    });
    chain = run.catch(() => {});
    return run;
  }

  return {
    get filePath() {
      return filePath;
    },

    async list() {
      await load();
      return loaded.slice(0, MAX_TASKS);
    },

    async get(id) {
      await load();
      return loaded.find((task) => task.id === id) ?? null;
    },

    create({ source, requirement, targetName = null } = {}) {
      const cleanSource = String(source ?? '').trim();
      const cleanRequirement = String(requirement ?? '').trim();
      if (!cleanSource) throw new Error('缺少源地址（GitHub 地址或本地路径）');
      if (!cleanRequirement) throw new Error('缺少定制需求');
      return commit(() => {
        const at = nowIso();
        const task = {
          id: nextId(),
          source: cleanSource,
          requirement: cleanRequirement,
          targetName: targetName ? String(targetName).trim() : null,
          status: 'created',
          sessionId: null,
          jobId: null,
          dir: null,
          error: null,
          createdAt: at,
          updatedAt: at,
        };
        loaded.unshift(task);
        if (loaded.length > MAX_TASKS) loaded.length = MAX_TASKS;
        log(`任务 ${task.id} 已创建`);
        return task;
      });
    },

    update(id, patch = {}) {
      return commit(() => {
        const task = loaded.find((entry) => entry.id === id);
        if (!task) return null;
        for (const [key, value] of Object.entries(patch)) {
          if (value !== undefined) task[key] = value;
        }
        task.updatedAt = nowIso();
        return task;
      });
    },
  };
}

export { MAX_TASKS };
