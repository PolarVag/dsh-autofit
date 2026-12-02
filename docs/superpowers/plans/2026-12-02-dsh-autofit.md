# DSH AutoFit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一个 DSH 插件：左侧栏面板输入源项目地址 + 定制需求，确定性引擎把源项目改造成标准 DSH bundle，校验通过后自动装入当前 profile。

**Architecture:** Host 半区（`index.js` + `lib/engine/*`）实现全部迁移逻辑；同一套函数由 Tool `dsh_autofit` 与同源 HTTP 桥 `/api/dsh-autofit/*` 调用；Client 半区（`client.js`）只做 UI，通过 `fetch` 调桥。生成物恒定为标准 bundle 结构：`vendor/` 存原代码，`adapters/` 只做协议翻译。

**Tech Stack:** Node 24 ESM（无构建步骤）、React（由浏览器模块表提供）、`node:fs`/`node:child_process`、DSH 插件 API（`ctx.tools`、`ctx.webServer`、`ctx.slots`）。

**Spec:** `docs/superpowers/specs/2026-12-02-dsh-autofit-design.md`

## Global Constraints

- 包名 `@local/dsh-autofit`；patch 行 id 与侧栏 id 均为 `auto-fit`。
- `main` slot 用 `key` 注册，`sidebar.panellist` 用 `id` 注册，label 必须是函数。
- UI 文案只来自 `locale/{zh,en}.json`；颜色只用 `--dsw-alias-*` 主题变量；不用 iframe；不 require 其他 Harness Client 包。
- 所有外部命令走 `execFile(cmd, argsArray)`，禁止 shell 拼接。
- 生成的包必须保留源 `author/contributors/repository/license` 原值。
- 生成目录内每个 `.js` 必须通过 `node --check`。
- 安装前备份 profile 的 `package.json` 与 `cordis.patch.yml`，失败整批回滚。

## Review Focus

- 源项目没有 `author` 字段 → 不编造，verify 记 warn 而非 error。
- `git clone` 超时/失败 → 报明确原因并提示改用本地路径，不静默继续。
- 本地路径指向不存在的目录 → 与 clone 失败同等对待，`unknown` 才是"无法识别类型"。
- 生成包名与 profile 里已有包重名 → refuse，要求换名。
- 安装时 profile `package.json` 结构异常（非 JSON）→ 中止并保留备份。

---

### Task 1: 工具层与任务注册表

**Files:** Create `lib/util.js`, `lib/jobs.js`, `test/util.test.mjs`

**Interfaces:**
- `slugify(input) -> string`：小写、非字母数字转 `-`、截断 48。
- `async run(cmd, args, {cwd, timeoutMs}) -> {code, stdout, stderr}`（`execFile`，不抛错）。
- `async copyTree(src, dst, {skip})`：递归复制，`skip(name)` 返回 true 的目录跳过。
- `createJobs() -> {start(kind, meta), append(id, line), finish(id, status, result), fail(id, message), get(id), cancel(id)}`；log 环形 2000 行。

- [ ] 写 `test/util.test.mjs`：断言 `slugify('My Cool_Ext v2!') === 'my-cool-ext-v2'`、`run('node',['-e','console.log(1)'])` 返回 `code:0, stdout:'1'`、`copyTree` 跳过 `node_modules`、`createJobs` 追加 2500 行后长度 2000。
- [ ] 运行 `node test/util.test.mjs`，确认失败（模块不存在）。
- [ ] 实现 `lib/util.js`、`lib/jobs.js`。
- [ ] 再跑，全绿。

### Task 2: 识别器

**Files:** Create `lib/engine/detect.js`, `test/fixtures/*`, `test/detect.test.mjs`

**Interfaces:**
- `detectProject(rootDir) -> Promise<{kind, evidence: string[], confidence: 'high'|'medium'|'low'|'none'}>`；`kind ∈ dsh-plugin|mcp-server|cli|vscode-ext|electron|web-app|unknown`。

- [ ] fixtures：`fx-cli`（`bin`+commander 依赖）、`fx-vscode`（`engines.vscode`+`contributes.commands`）、`fx-mcp`（`@modelcontextprotocol/sdk`）、`fx-dsh`（`dsh.bundle`）、`fx-web`（`index.html`+`vite`）。
- [ ] 测试断言 5 个 fixture 的 `kind` 与最低 confidence，及空目录 → `unknown`。
- [ ] 实现打分：命中 `dsh-plugin` 3 分、`mcp-server` 2 分……以最高分定 kind，并把命中的每条写进 `evidence`。
- [ ] 跑测试全绿。

### Task 3: 分析器

**Files:** Create `lib/engine/analyze.js`, `test/analyze.test.mjs`

**Interfaces:**
- `analyzeProject(rootDir, kind) -> Promise<ProjectFacts>`，`ProjectFacts = {name, version, entry, bin: [{name, path}], commands: [{id, description}], configSchema: object|null, views: string[], uiAssets: [{path, url}], license, author, contributors, repository, label, unmapped: string[]}`。

- [ ] 对 `fx-cli` 断言 `bin[0].name`、`commands` 含 commander 的 `.command('hello')`；对 `fx-vscode` 断言 `commands` 来自 `contributes.commands`、`configSchema` 含 `configuration` 键；对 `fx-web` 断言 `uiAssets` 含 `index.html`。
- [ ] 实现：读 `package.json`；`bin` 归一化；`contributes` 解析；commander/yargs 源码正则（`\.command\(\s*['"]([^'"]+)`、`\.option\(\s*['"]([^'"]+)`）；web 入口探测（`index.html`、`dist/index.html`、vite/webpack 配置）。
- [ ] 跑测试全绿。

### Task 4: 计划器

**Files:** Create `lib/engine/plan.js`, `test/plan.test.mjs`

**Interfaces:**
- `buildPlan({kind, facts, requirement, targetName}) -> {targetName, modules: [{source, target, how, risk}], unmapped: string[], config: object}`；`target` ∈ `tool|command|panel|config|i18n|mcp`。

- [ ] 测试：需求含「面板/界面/UI」→ modules 里有 `panel`；含「命令/tool/工具」→ `tool`；需求为空 → 用 kind 默认映射；`web-app` 的 UI 资产在 `unmapped` 里注明「需构建，交给精修」。
- [ ] 实现需求关键词表（中英）与 kind 默认映射矩阵。
- [ ] 跑测试全绿。

### Task 5: 生成器 + 签名

**Files:** Create `lib/engine/emit.js`, `lib/engine/signature.js`, `test/emit.test.mjs`

**Interfaces:**
- `emitBundle({outDir, plan, facts, sourceRoot, provenance}) -> {files: string[], warnings: string[]}`
- `preserveSignature({outDir, facts, sourceRoot, provenance}) -> {author, license, noticePath}`

- [ ] 测试：对 `fx-cli` 生成后断言 `package.json.author` 与源相同、`LICENSE` 存在、`NOTICE` 含源 URL、`vendor/` 里有 `bin` 文件、`cordis.patch.yml` 有 `- insert:` 与 `id: auto-fit-<slug>`。
- [ ] 实现模板：`package.json`、`cordis.patch.yml`、`index.js`（按 plan 生成 tool 注册）、`client.js`（仅 panel）、`locale/*.json`、`icon.svg`、`docs/DETAIL.md`、`docs/ADAPTATION.md`、`.dsh-autofit/manifest.json`。
- [ ] 跑测试全绿。

### Task 6: 校验器

**Files:** Create `lib/engine/verify.js`, `test/verify.test.mjs`

**Interfaces:**
- `verifyBundle({outDir, expect}) -> Promise<{ok, errors: string[], warnings: string[]}>`

- [ ] 测试：正常包 → `ok:true`；删掉生成包 `author` → 有 error；写坏一个 `.js` 语法 → 有 error；缺 `cordis.patch.yml` → 有 error。
- [ ] 实现：`node --check` 逐文件、JSON 解析、patch 结构、必需文件、author 比对。
- [ ] 跑测试全绿。

### Task 7: 安装器

**Files:** Create `lib/engine/install.js`, `test/install.test.mjs`

**Interfaces:**
- `installBundle({pkgDir, profileDir, name}) -> Promise<{ok, message, rollback}>`

- [ ] 测试：造一个假 profile（`package.json` + `cordis.patch.yml`），安装后断言 `dependencies[name]` 与 `dsh.profile.bundles` 含该名、`node_modules/<name>` 为链接；再对 JSON 损坏的假 profile 断言拒绝且原文件未变。
- [ ] 实现：读 JSON → 查重名 → 备份 → 写回 → `fs.symlinkSync(..., 'junction')` → 失败回滚。
- [ ] 跑测试全绿。

### Task 8: Host 入口、桥、Tool

**Files:** Create `lib/tool.js`, `lib/bridge.js`, `index.js`, `test/host.test.mjs`

**Interfaces:**
- `createTool({runMigrate, ...}) -> toolDefinition`；`createRoutes({...}) -> WebRoute[]`；`apply(ctx, config)`。

- [ ] 测试：用 stub ctx（含 `inject`/`tools.register`/`webServer.register`/`effect`/`log`）加载 `index.js`，断言注册了 1 个 tool 且 id 为 `dsh_autofit`、注册了 ≥4 条 `/api/dsh-autofit/` 路由；对路由 handler 直接喂假 `req/res`，断言跨站请求 403。
- [ ] 实现 `index.js`：`export const inject = ['tools']`；`ctx.inject(['tools','webServer'], ...)` 内注册；Config schema（outputRoot、workRoot、profileDir、autoInstall、timeoutMs）。
- [ ] 跑测试全绿。

### Task 9: Client 面板

**Files:** Create `client.js`, `locale/zh.json`, `locale/en.json`, `icon.svg`, `docs/DETAIL.md`, `test/client.test.mjs`

**Interfaces:** `window.__ModuleLoader__.load({id, factory})`；返回 `{inject:['slots'], apply(ctx)}`。

- [ ] 测试：在 `node:vm` 里给假 `window`/`React`/`fetch`，取出 factory 返回值，断言 `apply` 调用了 `slots.inject('sidebar.panellist')` 与 `slots.inject('main')`，且 `main` 注册项含 `key:'auto-fit'`。
- [ ] 实现面板：源地址 + 需求 + 高级选项 + 进度 + 日志 + 结果卡片 + 精修按钮 + 配置页摘要。
- [ ] 跑测试全绿。

### Task 10: 端到端与真机安装

**Files:** Create `test/e2e.test.mjs`, `README.md`, `LICENSE`

- [ ] e2e：对 5 个 fixture 各跑 `run()`（acquire 用本地拷贝），断言 `verifyBundle().ok`，且产物里 `author` 与源一致。
- [ ] 全部测试 `node --test test/` 或逐个跑，全绿。
- [ ] 把本插件装进真实 profile（`C:\Users\Person\.dsh\profiles\desktop`），确认 `package.json` 与 `bundles` 条目正确。
- [ ] 提示用户重启 DSH 后在左侧栏看到 `auto-fit` 入口。
