// Orchestrator. The panel, the HTTP bridge and the dsh_autofit tool all call these
// methods: one implementation, three entrances (tools must never fork the logic).
import { dirname, join } from 'node:path';
import { acquireSource, isRemoteSource } from './acquire.js';
import { analyzeProject } from './analyze.js';
import { detectProject } from './detect.js';
import { emitBundle } from './emit.js';
import { installBundle } from './install.js';
import { buildPlan } from './plan.js';
import { verifyBundle } from './verify.js';
import { createJobs } from '../jobs.js';
import { createTaskStore } from '../tasks.js';
import { scanAgents } from '../import/scan.js';
import { importBatch } from '../import/run.js';
import { ensureDir, dirExists, nowIso, readJson, slugify } from '../util.js';
import { describeSource, findSimilar } from '../similar.js';

export class Engine {
  constructor(config, { log = () => {} } = {}) {
    this.config = config;
    this.baseLog = log;
    this.jobs = createJobs();
    this.runs = new Map(); // slug -> last run record
    this.tasks = createTaskStore({
      filePath: join(dirname(config.outputRoot), 'tasks.json'),
      log: (line) => log(`[task] ${line}`),
    });
  }

  /** Fast, side-effect-light probe used by the panel's 检查 button. */
  async probe({ source, requirement = '', job = null } = {}) {
    const log = job ? (line) => this.jobs.append(job.id, line) : this.baseLog;
    const { root, provenance } = await acquireSource({
      source,
      workRoot: this.config.workRoot,
      timeoutMs: this.config.cloneTimeoutMs,
      log,
    });
    log('识别项目类型…');
    const detection = await detectProject(root);
    if (detection.kind === 'unknown') {
      return { ok: false, root, provenance, detection, error: '无法识别项目类型', evidence: detection.evidence };
    }
    const facts = await analyzeProject(root, detection.kind, { log });
    const plan = buildPlan({ kind: detection.kind, facts, requirement });
    return { ok: true, root, provenance, detection, facts, plan };
  }

  /** The panel's 新建改造任务: a durable record that also anchors a Session. */
  async ensureOutputRoot() {
    await ensureDir(this.config.outputRoot);
    return this.config.outputRoot;
  }

  createTask(input) {
    return this.tasks.create(input);
  }

  listTasks() {
    return this.tasks.list();
  }

  async getTask(id) {
    return this.tasks.get(id);
  }

  async bindTask(id, sessionId) {
    const clean = String(sessionId ?? '').trim();
    if (!clean) throw new Error('缺少会话 id（sessionId）');
    const task = await this.tasks.update(id, { sessionId: clean });
    if (!task) throw new Error('任务不存在');
    return task;
  }

  /**
   * The opening message for the Session a task owns. Built here so the panel and
   * any other entrance send the agent the same brief.
   */
  taskBrief(task) {
    return [
      `AutoFit 改造任务 ${task.id}`,
      '',
      `源项目：${task.source}`,
      `定制需求：${task.requirement}`,
      ...(task.targetName ? [`指定包名：${task.targetName}`] : []),
      '',
      '请直接用 dsh_autofit 工具完成这次改造：',
      '1. 先 action=probe 确认识别结果与映射计划；',
      `2. 再 action=run 真正改造，务必带上 taskId="${task.id}"（会 clone/复制源码、生成并校验插件包，默认装进当前 profile）；`,
      '3. 完成后回报产物路径、校验结果、未映射项，以及要重启 DSH 才能看到的侧栏入口。',
      '',
      '硬要求：保留源项目的核心功能与原作者签名，不要重写、不要删功能。',
    ].join('\n');
  }

  /** Starts a migration run; returns immediately with a job handle. */
  startRun({ source, requirement = '', options = {}, taskId = null } = {}) {
    const job = this.jobs.start('migrate', { source, requirement: String(requirement).slice(0, 200), taskId });
    this.#execute(job, { source, requirement, options, taskId }).catch(() => {});
    return job;
  }

  async #execute(job, { source, requirement, options, taskId }) {
    const log = (line, level) => this.jobs.append(job.id, line, level);
    const track = (patch) => (taskId ? this.tasks.update(taskId, { jobId: job.id, ...patch }) : Promise.resolve(null));
    try {
      await track({ status: 'running', error: null });
      const { root, provenance } = await acquireSource({
        source,
        workRoot: this.config.workRoot,
        timeoutMs: this.config.cloneTimeoutMs,
        log,
      });

      log('识别项目类型…');
      const detection = await detectProject(root);
      log(`类型：${detection.kind}（置信度 ${detection.confidence}）；证据：${detection.evidence.slice(0, 4).join('；') || '无'}`);
      if (detection.kind === 'unknown') {
        throw new Error(`无法识别项目类型。证据缺口：${detection.evidence.length ? detection.evidence.join('；') : '没有可识别的清单文件（package.json / cordis.patch.yml / mcp.json / index.html）'}`);
      }

      const facts = await analyzeProject(root, detection.kind, { log });
      const plan = buildPlan({ kind: detection.kind, facts, requirement, targetName: options.targetName });

      const outDir = join(this.config.outputRoot, plan.slug);
      log(`生成 ${plan.targetName} → ${outDir}`);
      const emit = await emitBundle({
        outDir,
        plan,
        facts,
        sourceRoot: root,
        originRoot: provenance.localPath ?? null,
        provenance: { ...provenance, generatedAt: nowIso(), confidence: detection.confidence },
      });
      for (const warning of emit.warnings ?? []) log(`提示：${warning}`);

      log('校验生成包…');
      const verdict = await verifyBundle({ outDir, expect: { name: plan.targetName, kind: facts.kind } });
      for (const warning of verdict.warnings) log(`警告：${warning}`);
      if (!verdict.ok) {
        throw new Error(`生成包校验未通过（未安装）：${verdict.errors.join('；')}`);
      }
      log(`校验通过：${verdict.checks.filter((c) => c.ok).length}/${verdict.checks.length} 项`);

      let install = null;
      if (this.config.autoInstall) {
        log(`安装到 profile：${this.config.profileDir}`);
        install = await installBundle({ pkgDir: outDir, profileDir: this.config.profileDir, name: plan.targetName });
        log(install.message);
        if (!install.ok) log('安装失败：产物已保留，可修好后在面板点「安装」重试');
      }

      const entry = (await readJson(join(outDir, '.dsh-autofit', 'manifest.json')))?.entry ?? {};
      const result = {
        dir: outDir,
        slug: plan.slug,
        name: plan.targetName,
        kind: facts.kind,
        confidence: detection.confidence,
        verified: verdict.ok,
        installed: Boolean(install?.ok),
        installMessage: install?.message ?? null,
        unmapped: plan.unmapped,
        // Names the host will expose, read back from the emitted manifest.
        tools: entry.toolNames,
        panelId: entry.panelId,
        warnings: [...(emit.warnings ?? []), ...verdict.warnings],
        needsRestart: Boolean(install?.ok),
        source: provenance.sourceUrl || provenance.localPath,
      };
      this.runs.set(plan.slug, result);
      this.jobs.finish(job.id, result);
      await track({ status: 'done', dir: result.dir, error: null });
      log(install?.ok ? '完成。重启 DSH 后左侧栏出现入口。' : '完成（未安装）。产物见上方路径。');
    } catch (error) {
      const message = error?.message || String(error);
      this.jobs.fail(job.id, message);
      await track({ status: 'failed', error: message });
    }
  }

  async verifyDir(dir) {
    return verifyBundle({ outDir: dir });
  }
  async installDir(dir) {
    return installBundle({ pkgDir: dir, profileDir: this.config.profileDir });
  }

  /** Read-only: which agent software is installed here, and what is inside. */
  async scanImports() {
    return scanAgents({ profileDir: this.config.profileDir });
  }

  /**
   * Looks for plugins in the market that already do what `dir` does. Reads the
   * package manifest, the manifest we wrote and the README, then matches them
   * against the market's own index — nothing is installed here.
   */
  async similarPlugins({ dir, requirement = '', limit = 8, catalog = null } = {}) {
    if (!dir) {
      throw new Error('缺少目录：请给出产物目录或源项目目录');
    }
    if (!(await dirExists(dir))) {
      throw new Error(`目录不存在：${dir}`);
    }
    const source = await describeSource(dir, { requirement });
    const results = await findSimilar({
      source,
      catalog,
      limit,
      log: (line) => this.log?.(line),
    });
    return {
      source: { name: source.name, kind: source.kind, title: source.title },
      results,
    };
  }

  /** Starts a batch import; returns immediately with a job handle. */
  startImport({ items = [], requirement = '', autoInstall = this.config.autoInstall } = {}) {
    const job = this.jobs.start('import', { count: items.length, autoInstall });
    this.#import(job, { items, requirement, autoInstall }).catch(() => {});
    return job;
  }

  async #import(job, { items, requirement, autoInstall }) {
    const log = (line, level) => this.jobs.append(job.id, line, level);
    try {
      const result = await importBatch({
        items: items.map((item) => ({ ...item, requirement: item.requirement ?? requirement })),
        outputRoot: this.config.outputRoot,
        profileDir: this.config.profileDir,
        autoInstall,
        log,
      });
      this.jobs.finish(job.id, result);
      log(result.needsRestart ? '完成。重启 DSH 后这些入口才会生效。' : '完成（未安装任何插件）。');
    } catch (error) {
      this.jobs.fail(job.id, error?.message || String(error));
    }
  }

  async status() {
    return {
      config: {
        outputRoot: this.config.outputRoot,
        workRoot: this.config.workRoot,
        profileDir: this.config.profileDir,
        autoInstall: this.config.autoInstall,
        allowLocal: this.config.allowLocal,
      },
      jobs: this.jobs.list(),
      tasks: await this.tasks.list(),
      latest: this.jobs.latest()?.id ?? null,
      runs: [...this.runs.values()],
      runtime: { node: process.version, platform: process.platform },
    };
  }

  refinerPrompt({ dir, unmapped = [], requirement = '' }) {
    return [
      '你在一个 DSH 插件改造任务里做精修。引擎已经完成了确定性改造，产物在：',
      dir,
      '',
      '原始定制需求：' + (requirement || '（无）'),
      '',
      '未映射、需要你手工补齐的部分：',
      ...(unmapped.length ? unmapped.map((u) => '- ' + u) : ['- （引擎未报告未映射项）']),
      '',
      '要求：',
      '1) 只改 adapters/、index.js、client.js、locale/ 与 cordis.patch.yml；vendor/ 是源项目原代码，逐字节保留，不要编辑。',
      '2) 保留 package.json 里的 author/contributors/repository/license（原作者签名），不要改。',
      '3) 保持源项目的核心功能与交互逻辑，不要重写、不要删功能。',
      '4) 改完调用 dsh_autofit 的 verify 动作（或运行 node --check）确认无语法错误。',
      '5) 全部中文注释与文案。',
    ].join('\n');
  }

  isRemote(source) {
    return isRemoteSource(source);
  }

  slugOf(source) {
    return slugify(String(source ?? '').split(/[\\/]/).filter(Boolean).pop() ?? 'plugin');
  }
}

export { buildPlan, detectProject, analyzeProject, emitBundle, verifyBundle, installBundle, acquireSource };
