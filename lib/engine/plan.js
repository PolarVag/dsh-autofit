// Requirement -> capability plan. Rule based on purpose: the engine must behave the
// same with or without a model in the loop, and every decision has to be auditable.
import { slugify } from '../util.js';

const REQ = {
  panel: /(面板|界面|侧栏|视图|窗口|可视化|仪表盘|控制台|sidebar|panel|dashboard|ui\b|viewport)/i,
  tool: /(工具|命令|函数|接口|api|tool|command|cli)/i,
  config: /(配置|设置|参数|选项|config|settings|option)/i,
  mcp: /(mcp|协议|server|模型上下文)/i,
  install: /(安装|发布|打包|publish|install)/i,
};

function has(text, re) {
  return re.test(text ?? '');
}

function moduleFor(target, source, how, risk = 'low', items = undefined) {
  return { source, target, how, risk, ...(items ? { items } : {}) };
}

/**
 * @param {{kind:string, facts:object, requirement:string, targetName?:string, slug?:string}} input
 */
export function buildPlan({ kind, facts, requirement = '', targetName, slug }) {
  const req = String(requirement ?? '');
  const baseSlug = slugify(slug || facts.name || 'plugin');
  const name = targetName && /^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(targetName)
    ? targetName
    // A source already named dsh-* would read as @local/dsh-autofit-dsh-x;
    // keep the prefix distinct without the stutter.
    : baseSlug.startsWith('dsh-')
      ? `@local/autofit-${baseSlug}`
      : `@local/dsh-autofit-${baseSlug}`;

  const modules = [];
  const unmapped = [...(facts.unmapped ?? [])];
  const notes = [];

  const wantPanel = has(req, REQ.panel);
  const wantTool = has(req, REQ.tool);
  const wantConfig = has(req, REQ.config);

  if (kind === 'cli') {
    modules.push(moduleFor('tool', 'bin/*', '每条子命令生成一个 DSH 工具，handler 以子进程方式执行 vendor 内原 CLI', 'medium', facts.commands.filter((c) => !c.id.startsWith('-'))));
    if (!facts.commands.length) unmapped.push('无可映射命令：CLI 参数结构未识别');
    if (wantPanel) modules.push(moduleFor('panel', 'CLI 输出', '侧栏面板展示最近一次命令输出（由引擎记录）', 'low'));
  } else if (kind === 'mcp-server') {
    modules.push(moduleFor('mcp', 'MCP stdio server', 'cordis.patch.yml 内声明 MCP 连接（command/args），由 DSH 的 MCP 客户连接', 'low'));
  } else if (kind === 'vscode-ext') {
    modules.push(moduleFor('tool', 'contributes.commands', '每条命令生成一个 DSH 工具；依赖 vscode API 的部分走 shim 并在报告里标未映射', 'high', facts.commands));
    if (facts.configSchema) modules.push(moduleFor('config', 'contributes.configuration', '转成插件 Config 项（带默认值与说明）', 'low'));
    if (wantPanel) modules.push(moduleFor('panel', '扩展 UI', '侧栏面板承载扩展命令列表与配置', 'medium'));
  } else if (kind === 'opencode-plugin') {
    const callable = facts.callableHooks ?? [];
    modules.push(
      moduleFor(
        'tool',
        callable.length ? callable.join(', ') : 'OpenCode hook 表',
        callable.length
          ? '文本变换类 hook 生成一个 DSH 工具：入参文本 → 调用 vendor 内原插件 hook → 返回变换后的文本'
          : '源插件的 hook 都依赖 OpenCode 事件流，未生成工具，需精修成事件适配',
        callable.length ? 'high' : 'low',
        callable.map((name) => ({ id: name, description: '文本变换 hook' })),
      ),
    );
    if (wantPanel) modules.push(moduleFor('panel', '文本变换', '侧栏面板可粘贴文本、预览格式化结果', 'medium'));
  } else if (kind === 'electron') {
    modules.push(moduleFor('tool', '主进程模块', '主进程纯 Node 模块按需生成工具；渲染层 HTML 静态托管', 'medium'));
    modules.push(moduleFor('panel', '渲染层', '面板内提供启动卡 + 静态页面入口（不走 iframe，见规范）', 'medium'));
  } else if (kind === 'web-app') {
    modules.push(moduleFor('panel', '前端页面', '静态托管到 /plugin/<slug>/，面板提供入口卡与页面清单', 'medium', facts.uiAssets));
    modules.push(moduleFor('static', '构建产物', '若为源码工程需先构建；未构建时只托管现有 dist/', 'high'));
    if (wantTool) unmapped.push('Web 前端没有可直接映射为工具的函数导出，工具目标未映射');
  } else if (kind === 'dsh-plugin') {
    if (wantConfig) modules.push(moduleFor('config', 'Config', '在 cordis.patch.yml 补 config 默认值，并生成配置页摘要', 'low'));
    if (wantPanel) modules.push(moduleFor('panel', '既有 UI', '沿用源插件自身槽位；不改动其交互逻辑', 'low'));
    modules.push(moduleFor('i18n', 'locale', '补齐 meta.title/description/detail（保留原文案时则不动）', 'low'));
  } else {
    unmapped.push('无法识别项目类型：既不是 DSH 插件、MCP server、VS Code 扩展、CLI/Node 库，也不是 Web 前端');
  }

  if (wantConfig && kind !== 'dsh-plugin' && kind !== 'vscode-ext') {
    modules.push(moduleFor('config', '需求', '生成 Config 项：输出根、自动安装开关、源地址留档', 'low'));
  }
  modules.push(moduleFor('i18n', 'locale', '生成中英文 meta 与面板文案', 'low'));

  if (req.trim()) notes.push(`需求原文：${req.trim().slice(0, 400)}`);
  notes.push('原项目代码逐字节保留在 vendor/；适配层只做协议翻译，不改原实现');

  return {
    targetName: name,
    slug: baseSlug,
    kind,
    requirement: req.trim(),
    modules,
    unmapped: [...new Set(unmapped)],
    notes,
    labels: {
      title: facts.label || facts.name || baseSlug,
      description: facts.description || `由 ${facts.name || baseSlug} 改造的 DSH 插件`,
    },
  };
}
