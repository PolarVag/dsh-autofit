# DSH AutoFit — 设计说明（spec）

日期：2026-12-02
状态：已批准（用户确认四项关键取舍）

## 1. 目标

给 DeepSeek Harness 做一个可迁移任意项目的插件：用户在左侧栏面板里粘贴一个
GitHub 地址或本地路径，再写下定制化需求，插件把一个**非 DSH 插件**（或不满足
需求的旧插件）改造成一个**可直接安装使用的 DSH 插件包**。

硬性要求：

1. 输出必须是标准 DSH bundle：能被 profile 的 `dsh.profile.bundles` 加载，左侧栏出现入口，配置项可被 `cordis.patch.yml` 覆盖。
2. 强制保留源项目核心功能与交互逻辑：原代码逐字节进 `vendor/`，适配层只做协议翻译，不改原实现。
3. 强制保留原作者签名：三重复刻并在校验阶段逐项核对。
4. 生成后自动安装到当前 profile（失败回滚，产物保留）。

## 2. 关键取舍（用户已确认）

| 取舍 | 决定 |
|---|---|
| 改造引擎 | 混合：确定性引擎为主，跑完列出未映射项，可选交给当前会话的智能体精修 |
| 产物交付 | 生成到输出目录 + 自动安装进当前 profile |
| 支持源类型 | DSH 插件、MCP server、VS Code 扩展 / Electron 插件、CLI 工具 / Node 库、Web 前端项目 |
| 签名强度 | 元数据 + LICENSE/NOTICE + 关于区，校验器核对 |

## 3. 插件自身形态

- 包名 `@local/dsh-autofit`，patch 行 id `auto-fit`，Client 侧栏 id `auto-fit`。
- 左侧栏：`sidebar.panellist` 注册 `{name:'sidebar.panellist', id:'auto-fit', order: 60, label: () => t('sidebar.label')}`，图标 18×18 `currentColor` SVG（由宿主包装按钮与 active 态）。
- 主面板：`main` slot 用 **`key`** 注册 `{name:'main', key:'auto-fit'}`（`main` 用 key，不是 id）。
- 插件配置页：`plugins.row.config` key `${pkg}#auto-fit`，展示能力摘要。
- Host 半区 `index.js`：注册 Tool `dsh_autofit`（action 参数：plan / run / status / install / verify）与 HTTP 桥 `/api/dsh-autofit/*`。
- UI 与 Tool 共用同一套 engine 函数（`lib/engine/*`），不维护两份逻辑。

### 文件结构

```
package.json            dsh.bundle.patch + dsh.client(platform:web)
cordis.patch.yml        id: auto-fit
index.js                Host：Tool + HTTP 桥注册
client.js               Client：侧栏图标 + 主面板 + 配置页
lib/util.js             fs/spawn/slug/log 等纯工具
lib/jobs.js             任务注册表（内存）+ 日志环形缓冲
lib/engine/acquire.js   clone / 本地拷贝
lib/engine/detect.js    五类 + unknown 识别（信号打分）
lib/engine/analyze.js   每类分析器（入口/命令/配置/UI/签名）
lib/engine/plan.js      需求文本 → 能力映射计划
lib/engine/emit.js      生成标准 bundle
lib/engine/signature.js 作者签名三重复刻
lib/engine/verify.js    语法/清单/签名/结构校验
lib/engine/install.js   装入 profile + 备份回滚
lib/bridge.js           同源 + loopback 守卫的路由
lib/tool.js             Tool 定义（与 UI 同一入口）
locale/en.json zh.json  icon.svg  docs/DETAIL.md
```

## 4. 流水线（一次 run）

1. **获取**：`https://…` → `git clone --depth 1` 到 `<work>/src/<slug>`；本地路径 → 校验存在后复制，跳过 `node_modules`、`.git`（`keepGit` 可保留）。
2. **识别**：信号打分，返回 `kind` 与命中的证据列表；无信号 → `unknown`，直接失败并列出「缺哪些证据」，不生成假包。
3. **分析**：入口、命令/工具、配置项、UI 资产、`license`、`author/contributors/repository`。
4. **规划**：需求文本用规则命中映射到目标能力，逐条产出 `{source, target, how, risk}`，并统计 `unmapped[]`。
5. **生成**：标准 bundle；`vendor/` 放原代码；`adapters/` 放翻译层；`docs/ADAPTATION.md` 写映射报告与未映射清单；`.dsh-autofit/manifest.json` 记录来源 URL、commit、slug、kind、生成时间。
6. **校验**：对生成目录内全部 `.js` 跑 `node --check`；`package.json` 解析与必需字段；`cordis.patch.yml` 结构；必需文件齐备；`author` 与源一致；Config 可解析。任一失败 → 不安装。
7. **安装**：写 profile `package.json`（`dependencies["<name>"] = "file:<abs>"` + `dsh.profile.bundles` 追加）→ 在 profile `node_modules/<name>` 建 junction → 备份 `cordis.patch.yml` 与 `package.json`（`.dsh-autofit.bak-<ts>`）→ 失败回滚。
8. **生效**：DSH 的 bundle 在启动时组装；安装完成后面板显示「已安装，重启 DSH 生效」。

## 5. 五类源项目的确定性映射

| kind | 识别信号 | 映射 |
|---|---|---|
| dsh-plugin | `package.json.dsh.bundle` 或导出 `apply` | 原样继承清单与代码；按需求改 `meta.title/description`、icon、locale、Config 默认值；旧版十节结构不动 |
| mcp-server | `@modelcontextprotocol/sdk` 依赖、`mcp.json`、`mcpServers` | 配置型 bundle：`cordis.patch.yml` 插入 MCP 连接行（command/args/env），不生成代码 |
| cli-node-lib | `package.json.bin` 或 `main` 导出 | 每个命令/导出 → 一个 Tool；handler 走 `node vendor/<bin>` 或 `createRequire` 直接调用，参数从 commander/yargs/`--help` 结构解析 |
| vscode-ext | `engines.vscode`、`contributes` | `contributes.commands` 每条 → Tool；生成 `adapters/vscode-shim.js` 提供最小 `vscode` API 子集（commands/window/workspace/Uri/Configuration）；`contributes.configuration` → Config schema |
| electron-plugin | 依赖 `electron` + `main` | 主进程纯 Node 模块 → Tool；`ipcMain.handle` 通道 → Tool 参数；渲染层静态资源走静态托管 |
| web-app | vite/webpack/next 配置、`index.html` | 静态托管前缀路由 `/plugin/<slug>/`；面板给原应用启动卡与路由/页面清单（不做 iframe） |
| unknown | 无 | 失败并给出证据缺口 |

**诚实边界**：VS Code 扩展依赖编辑器 API 的部分、Web 应用需要构建的部分，会在
`docs/ADAPTATION.md` 里显式列为未映射项，并在面板上呈现，不伪装成功。

## 6. 精修（混合路线的边界）

引擎自身不调用模型。run 结束后：

1. 未映射项写入 `<out>/<slug>/docs/ADAPTATION.md` 的「未映射」段与 `.dsh-autofit/unmapped.json`；
2. 面板列出清单并提供「交给智能体精修」按钮；
3. 点击后 `ctx.sessions.scopeOf(ctx)` 取当前会话，`binding(id).session.prompt([{type:'text', text}], 'queue')` 投一条任务消息（含产物路径与清单），由当前 agent 用编辑工具改写；
4. 改完在面板点「重新校验」→ 跑第 6 步，不重新生成。

## 7. 作者签名（强制）

- `author`、`contributors`、`repository`、`license`、`homepage` 原样继承到生成包的 `package.json`；
- 源 `LICENSE` 复制为 `<out>/<slug>/LICENSE`；`NOTICE` 由引擎生成（原项目名、URL、commit sha、版权行、改造工具与时间）；
- `docs/DETAIL.md` 与配置页「关于」区展示「原作者 / 改造者」；
- 若源项目 `author` 缺失且 `LICENSE` 无版权主体 → 校验标为 `warn` 并在报告里写明"源项目未声明作者，已原样保留空值"，不编造。

## 8. 通信与安全

- 面板 ↔ Host 走同源 `fetch('/api/dsh-autofit/<endpoint>')`，POST only。
- 守卫：`sec-fetch-site: cross-site` 拒绝；`Origin` 若存在必须与 `Host` 同源；`Host` 只允许 loopback 或绑定的本地地址；body ≤ 1 MiB。
- 任务状态只存内存（进程内），重启即失效；日志环形缓冲 2000 行。
- 任何 `execFile` 调用都传参数数组、不拼 shell，`git` 超时 180s。

## 9. 不做

- 不对外发布、不 push 到 GitHub。
- 不猜证书、不代填 API key。
- 非 JS 生态源（纯 Python CLI 等）不硬造：报「需 MCP server 或人工介入」。
- 不写死任何用户目录；输出根与 work 根都可由 Config 覆盖。

## 10. 验收

1. 面板能在左侧栏出现并可打开主面板（安装后重启 DSH）。
2. 对 5 类 fixture 各跑一次 run，生成包通过 `verify`（0 error）。
3. 生成的包能装进 profile 且 `package.json` / `bundles` 条目正确、可回滚。
4. Tool `dsh_autofit` 与面板按钮走同一 engine，结果一致。
5. 签名校验：故意删掉生成包的 `author` → verify 报 error。
