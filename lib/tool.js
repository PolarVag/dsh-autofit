// The dsh_autofit tool. Same Engine methods as the panel — one implementation,
// two entrances, so the model and the UI can never disagree about what happened.
const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: true,
    required: ['ok', 'summary'],
    properties: {
      ok: { type: 'boolean' },
      summary: { type: 'string' },
      data: { type: 'object', additionalProperties: true },
    },
  },
  render: (_args, value) => [
    { type: 'text', text: String(value?.summary ?? (value?.ok === false ? '失败' : '完成')) },
    ...(value?.data?.dir ? [{ type: 'text', text: `产物：${value.data.dir}` }] : []),
  ],
};

async function waitFor(engine, jobId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = engine.jobs.get(jobId);
    if (!job) throw new Error('任务丢失');
    if (job.status !== 'running') return job;
    await new Promise((r) => setTimeout(r, 250));
  }
  return engine.jobs.get(jobId);
}

export function createTool(engine) {
  return {
    name: 'dsh_autofit',
    description:
      '把一个已有项目（GitHub 地址或本地路径）改造成可安装的 DSH 插件包：识别类型（DSH 插件 / MCP server / VS Code 扩展 / CLI 工具 / Web 前端），' +
      '生成标准 bundle（左侧栏入口 + 配置项 + locale + icon），保留源项目代码与原作者签名，校验通过后装进当前 profile。' +
      'action=probe 先看识别结果与映射计划；action=run 真正改造（会 clone/复制源码、生成并校验、默认自动安装）；action=verify / install 对已有产物重跑；' +
      'action=import 批量导入本机其他 Agent 软件的插件（先另存为再改写成以 DSH 开头的插件，冲突按包名/工具名/侧栏 id 标注）；action=status 看配置与历史；action=refine 拿精修任务说明。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['probe', 'run', 'verify', 'install', 'status', 'refine', 'similar', 'import'], description: '要执行的动作，默认 run' },
        source: { type: 'string', description: '源项目：https://github.com/... 或本机绝对路径' },
        requirement: { type: 'string', description: '定制化需求（要改造成什么样子、要保留什么）' },
        targetName: { type: 'string', description: '可选：生成包的包名，缺省 @local/dsh-autofit-<slug>' },
        taskId: { type: 'string', description: '可选：来自面板「新建改造任务」的任务 id，run 时带上，进度与产物会记回该任务' },
        dir: { type: 'string', description: 'action=verify/install/refine 时的产物目录' },
        unmapped: { type: 'array', items: { type: 'string' }, description: 'action=refine 时的未映射项' },
        items: {
          type: 'array',
          description: 'action=import 时要导入的插件：先用 action=import 且不带 items 扫描本机，再把选中的 path 传回来',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '候选插件目录（来自扫描结果）' },
              name: { type: 'string' },
              title: { type: 'string' },
              kind: { type: 'string', description: 'skill / vscode-ext / dsh-plugin / cli / mcp-server' },
              decision: { type: 'string', enum: ['keep', 'rename', 'skip'], description: '冲突处理：保留原名 / 改名 / 跳过' },
          agentLabel: { type: 'string', description: '候选来源的 Agent 软件名（来自扫描结果，写进 manifest 的 importedVia）' },
            },
            required: ['path'],
          },
        },
        autoInstall: { type: 'boolean', description: 'action=import 时是否导入后自动装进 profile，默认 true' },
      },
      required: ['action'],
    },
    timeoutMs: 900_000,
    output: OUTPUT,
    async execute(args) {
      const action = String(args?.action ?? 'run');
      if (action === 'status') {
        const status = await engine.status();
        return {
          ok: true,
          summary: `输出根：${status.config.outputRoot}\nprofile：${status.config.profileDir}\n自动安装：${status.config.autoInstall ? '开' : '关'}\n改造任务：${status.tasks.length} 条\n运行记录：${status.jobs.length} 条`,
          data: status,
        };
      }
      if (action === 'verify') {
        const dir = String(args?.dir ?? '');
        if (!dir) return { ok: false, summary: '缺少 dir 参数', data: {} };
        const verdict = await engine.verifyDir(dir);
        return {
          ok: verdict.ok,
          summary: verdict.ok ? `校验通过（警告 ${verdict.warnings.length} 条）` : `校验失败：${verdict.errors.join('；')}`,
          data: verdict,
        };
      }
      if (action === 'install') {
        const dir = String(args?.dir ?? '');
        if (!dir) return { ok: false, summary: '缺少 dir 参数', data: {} };
        const install = await engine.installDir(dir);
        return { ok: install.ok, summary: install.message, data: install };
      }
      if (action === 'refine') {
        const dir = String(args?.dir ?? '');
        if (!dir) return { ok: false, summary: '缺少 dir 参数', data: {} };
        const prompt = engine.refinerPrompt({ dir, unmapped: Array.isArray(args?.unmapped) ? args.unmapped : [], requirement: String(args?.requirement ?? '') });
        return { ok: true, summary: prompt, data: { dir, prompt } };
      }
      if (action === 'similar') {
        const dir = String(args?.dir ?? '');
        if (!dir) return { ok: false, summary: '缺少 dir 参数', data: {} };
        const found = await engine.similarPlugins({ dir, requirement: String(args?.requirement ?? '') });
        const count = found.results.length;
        return {
          ok: true,
          summary: count
            ? [
                `在插件市场找到 ${count} 个可能重复的插件：`,
                ...found.results.map((r) => `- ${r.owner}/${r.name}（${r.category || '未分类'}）${r.page}`),
                '在 AutoFit 面板点结果可跳到插件市场直接安装。',
              ].join('\n')
            : '插件市场里没找到功能相近的插件 —— 这个改造大概是新的。',
          data: found,
        };
      }
      if (action === 'import') {
        const items = Array.isArray(args?.items) ? args.items : [];
        if (!items.length) {
          const scan = await engine.scanImports();
          const selectable = scan.candidates.filter((c) => c.selectable);
          const conflicted = selectable.filter((c) => c.conflicts.length);
          return {
            ok: true,
            summary: [
              `本机装了 ${scan.summary.installedAgents} 个 Agent 软件，扫到 ${scan.candidates.length} 个插件（可选 ${selectable.length} 个）。`,
              ...scan.agents.filter((a) => a.installed).map((a) => `- ${a.label}：${a.count} 个`),
              conflicted.length ? `其中 ${conflicted.length} 个与现装 DSH 插件冲突（包名/工具名/侧栏 id），导入前需逐条选保留原名、改名或跳过。` : '没有发现与现装 DSH 插件的命名冲突。',
              '把要导入的候选 path 连同 decision 放进 items 再调用一次。',
            ].join('\n'),
            data: scan,
          };
        }
        const job = engine.startImport({
          items,
          requirement: String(args?.requirement ?? ''),
          autoInstall: args?.autoInstall === false ? false : undefined,
        });
        const done = await waitFor(engine, job.id, 600_000);
        if (!done || done.status === 'running') {
          return { ok: false, summary: '批量导入超时（10 分钟）；任务仍在后台跑，可在面板查看日志', data: { jobId: job.id } };
        }
        if (done.status === 'failed') {
          return { ok: false, summary: `批量导入失败：${done.error}`, data: { jobId: job.id, logTail: done.log.slice(-20) } };
        }
        const result = done.result ?? {};
        const failedItems = (result.items ?? []).filter((r) => r.status === 'failed' || r.status === 'installed-failed');
        return {
          ok: failedItems.length === 0,
          summary: [
            `批量导入完成：成功 ${result.done} 个，跳过 ${result.skipped} 个，失败 ${result.failed} 个。`,
            `归档与产物：${result.dir}`,
            ...result.items.filter((r) => r.status === 'done').map((r) => `- ${r.targetName}（原 ${r.name}${r.installed ? '，已安装' : '，未安装'}）`),
            ...failedItems.map((r) => `- 失败 ${r.name}：${r.error}`),
            result.needsRestart ? '重启 DSH 后左侧栏入口生效。' : '',
          ].filter(Boolean).join('\n'),
          data: { jobId: job.id, ...result, logTail: done.log.slice(-40) },
        };
      }
      const source = String(args?.source ?? '');
      if (!source) return { ok: false, summary: '缺少 source 参数（GitHub 地址或本地路径）', data: {} };

      if (action === 'probe') {
        const probe = await engine.probe({ source, requirement: args?.requirement ?? '' });
        if (!probe.ok) {
          return { ok: false, summary: `无法识别：${probe.error}；证据：${(probe.evidence ?? []).join('；') || '无'}`, data: probe };
        }
        return {
          ok: true,
          summary: `识别为 ${probe.facts.kind}（${probe.facts.name}@${probe.facts.version}）；命令 ${probe.facts.commands.length} 条；目标包 ${probe.plan.targetName}；未映射 ${probe.plan.unmapped.length} 项`,
          data: probe,
        };
      }

      // action = run: block until the engine finishes so the caller gets a verdict.
      const job = engine.startRun({
        source,
        requirement: args?.requirement ?? '',
        options: { targetName: args?.targetName },
        taskId: args?.taskId ?? null,
      });
      const done = await waitFor(engine, job.id, 600_000);
      if (!done || done.status === 'running') {
        return { ok: false, summary: '改造超时（10 分钟）；任务仍在后台跑，可在面板查看日志', data: { jobId: job.id } };
      }
      if (done.status === 'failed') {
        return { ok: false, summary: `改造失败：${done.error}`, data: { jobId: job.id, logTail: done.log.slice(-20) } };
      }
      const result = done.result ?? {};
      return {
        ok: true,
        summary: [
          `改造完成：${result.name}（${result.kind}）`,
          `产物：${result.dir}`,
          `校验：${result.verified ? '通过' : '未通过'}；安装：${result.installed ? '已装进 profile' : '未安装'}`,
          result.tools?.length ? `注册的工具：${result.tools.join(', ')}` : '',
          result.panelId ? `侧栏 id：${result.panelId}` : '',
          result.needsRestart ? '重启 DSH 后工具与侧栏入口才会出现。' : '',
          result.unmapped?.length ? `未映射 ${result.unmapped.length} 项，可 action=refine 交给智能体精修。` : '',
        ].filter(Boolean).join('\n'),
        data: { jobId: job.id, ...result, logTail: done.log.slice(-30) },
      };
    },
  };
}

export { OUTPUT };
