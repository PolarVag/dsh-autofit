# AutoFit

[![tests](https://github.com/PolarVag/dsh-autofit/actions/workflows/tests.yml/badge.svg)](https://github.com/PolarVag/dsh-autofit/actions/workflows/tests.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

把已有项目改造成可直接安装的 DSH 插件。

- 仓库：<https://github.com/PolarVag/dsh-autofit>
- 从 GitHub 安装（DSH 0.2.1+）：

  ```sh
  dsh plugin --profile <profile> add github:PolarVag/dsh-autofit
  ```

- 从 Release 安装：

  ```sh
  dsh plugin --profile <profile> add https://github.com/PolarVag/dsh-autofit/releases/download/v1.0.0/dsh-autofit-1.0.0.tgz
  ```

- 本地开发安装（装进当前 profile）：

  ```powershell
  git clone https://github.com/PolarVag/dsh-autofit.git
  cd dsh-autofit
  node scripts/install-self.mjs
  ```

### HTTP 路由的宿主准入检查

- DSH 0.2.1 / 0.2.2：每条面板 HTTP 路由先调用宿主的 `connection.requestRejection(req)`，拒绝未通过校验的请求。
- DSH 0.2.3+：所有面板路由声明 `auth: 'required'`，由宿主完成准入并传入已认证的 Peer。
- 宿主若既未提供 Peer、也无法执行旧版准入检查，则返回 503，不读取请求体、不执行改造或安装等操作。原有同源和回环地址校验仍然保留。

AutoFit 在左侧栏有一个入口（`AutoFit`）。上面一行填**要迁入的地址**（GitHub 仓库 URL 或本地目录路径），下面一栏写**定制化需求**，点「新建改造任务并开会话」，它会：

1. 建任务 —— 记下源地址与需求，一条任务一个 `t-…` id。
2. 开会话 —— 在产物根目录上开一个工作区和新会话，把任务说明（含 id、源、需求、调用步骤、保留签名/功能的硬要求）作为该会话的第一条消息发出去。
3. 会话里干活 —— 那个会话的智能体用 `dsh_autofit` 工具跑 probe → run（带 `taskId`），进度与产物路径回写到这条任务上。
4. 回到 AutoFit 面板 —— 「改造任务」卡里能看到每条任务的状态、产物目录，点「打开会话」回到对应会话继续追问。

面板上的「检查项目」只做类型识别与签名侦察，不改任何文件；「高级：只在本页改造（不建会话）」保留原来的一次性跑法。

改造流水线本身：

1. 取源码 —— 远程仓库 `git clone --depth 1`；本地目录直接复制（不修改你的原件）。
2. 识别类型 —— DSH 插件、MCP server、VS Code 扩展、OpenCode 插件、CLI / Node 库、Electron 插件、Web 前端。
3. 分析 —— 命令、入口、配置项、界面资源、许可证、作者签名。
4. 定方案 —— 按定制化需求决定用哪些 DSH 模块（Tool / 面板 / 配置项 / MCP 连接 / 静态资源）。
5. 生成插件包 —— 原代码逐字节进 `vendor/`，`adapters/` 只做协议翻译。
6. 校验 —— 缺清单、缺注册、语法错误、签名被改都会拦下。
7. 安装 —— 写进当前 profile（`dependencies` + `dsh.profile.bundles` + `node_modules` 链接），重启 DSH 生效。

## OpenCode 插件怎么接

OpenCode 插件是一个「返回 hook 表的函数」，不是命令行程序，所以不能像 CLI 那样起子进程。AutoFit 的做法：

- 识别依据：依赖 `@opencode-ai/plugin`、`main` 源文件里的 `: Plugin` 类型、hook 表（`experimental.text.complete` 等）。
- 入口是 TypeScript 时，用 Node 自带的 `stripTypeScriptTypes` 在 `vendor/` 旁转出一份 `.mjs`，**原 `.ts` 逐字节保留**。
- 只把能「直接调用」的 hook 变成工具 —— 目前是文本变换类（`experimental.text.complete`）：入参 `{ text }`，适配层用 `{ text }` 作为 `output` 调源 hook，取回写好的 `output.text`。
- 依赖事件流的 hook（`tool.execute.before/after`、`chat.message`、`permission.ask`、`event`）不硬造工具，写进 `unmapped.json` 说明为什么需要精修。
- 入口转译依赖 Node ≥ 22.6 的 `stripTypeScriptTypes`（DSH 自带的 Node 24 满足）；更老的 Node 只保留 `.ts`，校验会给出告警。
- 源插件如果用了 Bun 的运行时 API（如 `Bun.stringWidth`），适配层补一个最小实现，不改 `vendor/` 里的原代码。

实测样例（[franlol/opencode-md-table-formatter](https://github.com/franlol/opencode-md-table-formatter)）：生成的 `autofit_md_table_formatter_text_complete` 能把

```
|a|bb|
|-|:-:|
|1|2|
```

补成对齐的 Markdown 表格，中文列宽按双宽计算，已对齐的表格再跑一次不会变化。

## MCP server 怎么接

MCP server 是「说 JSON-RPC 的子进程」，不需要在 DSH 里手工配连接，AutoFit 直接生成一个驱动它的工具：

- 识别依据：依赖 `@modelcontextprotocol/sdk` 或 `@modelcontextprotocol/server`、根目录有 `.mcp.json`、`bin` 名字里带 `mcp`。三类信号都比「有 bin 就是 CLI」权重高，所以 MCP server 不会被误判成命令行工具。
- 生成的工具形如 `autofit_<slug>_call`（slug 取自项目名，所以名字长短随源项目变）：传 `tool: 'list'` 先列清单，再传 `tool` 名与 `arguments` 调用。每次调用起一个短生命周期进程，`initialize → tools/call → 退出`。**以产物里 `.dsh-autofit/manifest.json` 的 `entry.toolNames` 为准**（改造结果卡也会直接列出注册的工具名）。
- 已发布的包常把入口放在 `dist/` 下。复制源项目时默认会跳过构建产物目录，**但入口所在目录会被单独补回 `vendor/`**（否则装进 DSH 后一调用就是 "Cannot find module"）。
- 源 server 必须自包含（或你另行在 `vendor/` 里装好它的依赖）；调用失败会以 `{ ok: false, summary }` 返回原因，不会把异常抛给模型。

实测样例（本机的 `@zcode/android-emulator-plugin`）：被正确识别为 MCP server，生成的 `autofit_zcode_android_emulator_plugin_call` 用 `tool: 'list'` 返回了 23 个 Android 工具（`android_list_devices`、`android_build_and_run`、`android_screenshot`……）。

## 从其他 Agent 软件批量导入

面板下方是「批量导入」卡：点「扫描本机」会把本机上装着的 Agent 软件（Claude Code、Claude Desktop、Codex、GitHub Copilot CLI、VS Code、Cursor、Windsurf、Trae、Qoder、Kiro、Zed、JetBrains、npm 全局包、OpenCode）逐个查一遍，列出它们的插件 / 扩展 / 技能目录，以及每个条目的类型、版本、作者、将要变成的包名。

勾选后，每条都要选「冲突时怎么办」——**保留原名 / 改名 / 跳过**。冲突按三类比对当前 DSH 里已存在的东西：

| 类别 | 比什么 | 改名后 |
| --- | --- | --- |
| 包名 | profile 里已声明的插件包名 | `@local/dsh-x` → `@local/dsh-x-2` |
| 工具名 | 已装插件注册的工具名 | `autofit_x_build` → `autofit_x_build_2` |
| 侧栏 id | 已占用的左侧栏入口 id | `x` → `x_2` |

导入过程（`<DSH_HOME>/dsh-autofit/import/<batchId>/`）：

1. `raw/<slug>/` —— 先把选中插件的源码**原样另存**一份，逐字节保留，作为改写前的底本。
2. `packages/<slug>/` —— 在 dsh-autofit 工作区里改写：原代码进 `vendor/`，`adapters/` 做协议翻译，标题统一改成 **`DSH …`** 开头，包名 `@local/dsh-…`。
3. 每个包都过一遍校验（清单、注册、语法、签名比对），通过的才继续。
4. `batch.json` —— 整批的结果、冲突来源、每条的处理方式都记在这里，事后可查。

导入完成后，面板会列出每条产物与它现在的包名/工具名，并提示如何逐个确认：`/api/dsh-autofit/status` 看已装清单 → 在插件面板里按新名字认一遍 → 要覆盖就保留原名重装、要并存就保持改名、不想动的直接跳过（跳过项不会落盘）。

## 先看看市场里有没有重复的

改造完（或改造前拿到源码时），点结果卡上的「查相似插件」：AutoFit 会读这个包的 `package.json`（名称、描述、keywords）、我们写的 `.dsh-autofit/manifest.json` 和 README，然后去插件市场的完整索引（14 000+ 条）里找功能重叠的插件。索引缓存在 `<DSH_HOME>/dsh-autofit/cache/plugins.json`，六小时有效，离线时用旧的。

排序不是关键词计数：每个词按它在整个市场里的稀有度加权（越少见越说明问题），取最相关的 5 个词求和，所以「markdown / table」这类词会把真正的同类顶上来，而「support / mode」这类到处都有的词几乎不加分。

每条结果可以：

- **在插件市场打开** —— 切到左侧栏的插件市场，并把插件名放进剪贴板，粘贴到市场搜索框就能装；
- **复制名称** / **详情页** —— 复制包名，或在浏览器打开它的市场页面。

找不到相近的插件时，也会明确说「没有」——这时改造出来的东西大概确实是新的。

## 保留原插件

- **行为**：原代码原样保留在 `vendor/`，适配层只做翻译，不复制逻辑。
- **签名**：`author` / `contributors` / `repository` / `license` 原样带过来，`LICENSE` 复制、`NOTICE` 记录来源；校验时会比对签名，被改就报错。

## 三类产物

| 类型 | 产物 |
| --- | --- |
| 原 DSH 插件 | 原样继承，只补清单与配置项 |
| MCP server / CLI / 扩展 / OpenCode 插件 | 原代码 vendored + 生成的 DSH Tool 适配层 |
| Web 前端 | 静态托管 + 面板里的启动卡（不使用 iframe） |

## 精修

生成器本身不调模型。没映射上的 API 会写进 `.dsh-autofit/unmapped.json`，面板上「复制精修说明」会给出 `vendor/` 路径和边界，交给当前会话继续改。

## 不做的事

- 不改写、不重新授权原作者的代码与许可。
- 源项目无作者声明时只警告，绝不编造作者名。
- 校验失败不安装，产物留在输出目录供复查。

## 目录

- `index.js` —— 插件入口（Host）：注册 Tool、HTTP 路由
- `client.js` —— 左侧栏入口与主面板（改造任务 + 批量导入）
- `lib/engine/` —— acquire / detect / analyze / plan / emit / verify / install
- `lib/import/` —— 本机 Agent 扫描（scan/facts）、冲突判定（conflicts）、技能改写（skill）、整批执行（run）
- `lib/tasks.js` —— 改造任务记录（`<DSH_HOME>/dsh-autofit/tasks.json`）
- `docs/DETAIL.md` —— 在插件详情页展示的说明

## 开发

```powershell
npm test
```

## 生效与自检

- 装进当前 profile：`node scripts/install-self.mjs`（写 `dependencies`、`dsh.profile.bundles`、`node_modules` 链接；改前自动备份为 `*.autofit-bak-<时间戳>`）。
- 或者走 DSH 自己的安装器：`plugin_manager` 的 `install_bundle`，target 传 `file:<产物绝对路径>`。它会 pnpm 安装并**热应用**（返回 `application: "applied"` / `"failed"`），**不用重启 DSH**；失败的包会在诊断里点名（例如 `cannot get property "tools" without inject`）。
- 要替换一个已装包：先 `remove_bundle`（按包名），再 `install_bundle`。注意 `remove_bundle` 偶尔会把 `file:` 目标目录清空，稳妥顺序是 **remove → 重新生成 → install**。
- 左侧栏入口：刷新 DSH 网页即可看到 `AutoFit`；Host 侧（Tool / HTTP 路由）的改动需要重启 DSH。
- 接口探活：`POST /api/dsh-autofit/status` 返回当前配置；GET 一律 405，跨站与外部地址被拒。
- 一次真实改造（不装进 profile）：`node scripts/demo-migrate.mjs <本地目录>`。

## 排错：装了却没生效

热应用只**加载一次**模块。一个 patch 行如果曾经激活失败（比如升级前那版生成的入口有缺陷），即使之后重新安装同一行，DSH 也不会再试一次——表现是安装返回 `applied`、日志里没有新报错，但工具/面板就是不出现。重启 DSH 即可清掉这份失败态。

判断方法：把 `plugin_manager` 的 `install_bundle` 目标换成一个**改了包名与 patch id** 的副本，如果副本立刻可用、原来那份不可用，就是这种"失败态残留"，不是生成代码的问题。

另一个静默失效点：`cordis.patch.yml` 里那一行的 `name:` 必须等于 `package.json` 的 `name`，否则宿主按包名解析不到模块。`verifyBundle` 现在会把它当错误拦下来（`cordis.patch.yml 的 name（…）与 package.json（…）不一致`）。
