# AutoFit

**Input:** the address of a project plus what you want it to become.

| 项目 | 说明 |
| --- | --- |
| **输入** | GitHub 仓库地址或本地目录 + 一句定制化需求 |
| **支持源** | DSH 插件 / MCP server / VS Code 扩展 / OpenCode 插件 / CLI·Node 库 / Electron 插件 / Web 前端 |
| **产物** | 可直接安装的 DSH 插件包（含清单、注册入口、配置项） |
| **保证** | 原核心功能与交互逻辑保留；原作者签名保留并校验 |

## 工作方式

面板里点「新建改造任务并开会话」：先记一条任务（源 + 需求 + 任务 id），再在产物根目录上开一个工作区和**新会话**，把任务说明作为该会话的第一条消息发出去 —— 改造由那个会话的智能体用 `dsh_autofit` 完成，产物路径与校验结论回写到任务上，之后可从面板一键回到该会话。

改造流水线本身是纯确定性的：`acquire → detect → analyze → plan → emit → verify → install`。生成器不调用模型；没映射上的 API 进 `.dsh-autofit/unmapped.json`，面板提供「复制精修说明」交给当前会话处理。

## 六类源怎么落地

1. **原 DSH 插件** —— 原样继承，补 package 清单、`cordis.patch.yml`、详情页。
2. **MCP server** —— 生成一条 DSH 插件里的 MCP 连接 + 一个 stdio 代理 Tool。
3. **CLI / Node 库** —— 每个命令一个 DSH Tool，执行 `node vendor/<bin>`。
4. **VS Code 扩展** —— `contributes.commands` → Tool，`contributes.configuration` → 配置项，`vscode.*` 用最小 shim，未覆盖 API 记入 unmapped。
5. **OpenCode 插件** —— 源插件的 hook 表里，文本变换类 hook（`experimental.text.complete`）生成一个 `{ text } → { text }` 的 Tool；入口是 TypeScript 时用 `stripTypeScriptTypes` 转出 `vendor/*.mjs`（原 `.ts` 不动）；依赖事件流的 hook 记入 unmapped；缺 Bun 运行时 API 时补最小 shim。
6. **Web 前端** —— 静态托管在 `/plugin-assets/<slug>/`，面板显示启动卡跳转（不用 iframe）。

## 从其他 Agent 软件批量导入

「扫描本机」会检查 Claude Code、Claude Desktop、Codex、GitHub Copilot CLI、VS Code、Cursor、Windsurf、Trae、Qoder、Kiro、Zed、JetBrains、npm 全局包、OpenCode 的插件 / 扩展 / 技能目录，逐个识别类型、版本、作者，并算出导入后会占用的包名、工具名、侧栏 id。

- **另存为**：选中项先原样复制到 `<DSH_HOME>/dsh-autofit/import/<batchId>/raw/<slug>/`，作为改写前底本。
- **改写**：在工作区 `packages/<slug>/` 生成 DSH 插件，原代码进 `vendor/`，标题统一 `DSH …`，包名 `@local/dsh-…`。
- **冲突（三类）**：包名对 profile 已声明依赖、工具名对已装插件注册的 Tool、侧栏 id 对已占用的 `sidebar.panellist` id；每条候选都会标出与谁冲突。
- **三种处理**：`保留原名`（可能覆盖/遮蔽，会给出提示）、`改名`（自动加 `-2` / `_2` 后缀）、`跳过`（不落盘）。
- **导入后**：`batch.json` 记录整批结果与冲突来源；按新名字在插件面板里逐个确认，要覆盖就用原名重装，要并存就保持改名。

## 先看看市场里有没有重复的

读包的 `package.json`（name / description / keywords）、`.dsh-autofit/manifest.json` 与 README，去插件市场索引（`https://awesome-dsh-plugin.com/plugins.json`，14 000+ 条，缓存 `<DSH_HOME>/dsh-autofit/cache/plugins.json` 六小时）里找功能重叠的插件。

- **排序**：按词在整个市场里的稀有度加权（IDF），取最相关的 5 个词求和；README 正文与「定制需求」不参与打分——前者是散文，后者描述的是改法而不是插件本身。
- **结果**：名称、作者、分类、描述、命中词、star / 下载数、市场页面地址。
- **点击**：`在插件市场打开` 会切到插件市场面板（`layout.selectPanel('dsh-market')`）并把插件名写进剪贴板；`复制名称` / `详情页` 给出另外两条路径。安装、冲突判断都交给插件市场，AutoFit 不重复实现。

## 签名与许可

`author` / `contributors` / `repository` / `license` 原样拷贝；`LICENSE` 复制；`NOTICE` 记录来源 URL、commit、类型与原始签名；`.dsh-autofit/manifest.json` 存生成时签名快照。`dsh_autofit` 的 `verify` 动作比对 author，被篡改即报错。

## 配置项（`cordis.patch.yml`）

```yaml
- id: auto-fit
  name: 'dsh-autofit'
  config:
    autoInstall: true      # 生成后是否自动装入当前 profile
    allowLocal: true       # 是否允许本地目录作为源
    outputRoot: null       # 产物根目录，默认 <DSH_HOME>/dsh-autofit/out
```

输出包位置：`%DSH_HOME%\dsh-autofit\out\<slug>`（默认 `~/.dsh/...`）。安装写入 `~/.dsh/profiles/<profile>`，重启 DSH 生效。

## 限制

- 生成器不生成业务逻辑，只做协议翻译与接线；无法自动映射的 API 需要后续精修。
- Web 前端只做静态托管，不做前后端联调；需要后端时以 Tool 形式另接。
- 仅在本机 loopback 上暴露 `/api/dsh-autofit/*`，跨站请求与外部地址一律拒绝。
