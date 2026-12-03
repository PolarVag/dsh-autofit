// DSH AutoFit UI half. Pure presentation: every action is a POST to the plugin's
// own /api/dsh-autofit/* routes, so the panel and the dsh_autofit tool run the
// same Host implementation.
window.__ModuleLoader__.load({
  id: 'dsh-autofit',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    const ZH = String(navigator.language || '').toLowerCase().startsWith('zh');
    const T = (zh, en) => (ZH ? zh : en);

    // The Host services this panel talks to. Fetched lazily: the decoration may
    // load before the Workspace and Session services are ready.
    let hostCtx = null;

    const TASK_STATUS = {
      created: ['新建', 'Created'],
      running: ['运行中', 'Running'],
      done: ['完成', 'Done'],
      failed: ['失败', 'Failed'],
    };
    const CONFLICT_CLASS = { package: '包名', tool: '工具名', sidebar: '侧栏 id' };
    const DECISION_TEXT = {
      keep: '保留原名（冲突项不改名）',
      rename: '改名（加后缀消解冲突）',
      skip: '跳过',
    };

    /** POST JSON to one of this plugin's Host routes; same-origin, session-trusted. */
    async function api(path, body) {
      if (!hostCtx) throw new Error(T('插件还没就绪，请刷新页面', 'Plugin not ready yet — refresh the page'));
      const response = await fetch('/api/dsh-autofit' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
      return data;
    }

    const S = {
      page: { padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', height: '100%', boxSizing: 'border-box' },
      head: { display: 'flex', flexDirection: 'column', gap: 2 },
      title: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      sub: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
      card: { display: 'flex', flexDirection: 'column', gap: 10, padding: 14, borderRadius: 10, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)' },
      row: { display: 'flex', flexDirection: 'row', gap: 8, alignItems: 'center' },
      label: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      input: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', fontSize: 13, fontFamily: 'inherit' },
      textarea: { width: '100%', boxSizing: 'border-box', minHeight: 62, resize: 'vertical', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', fontSize: 13, fontFamily: 'inherit' },
      btn: { padding: '5px 12px', borderRadius: 6, cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', fontSize: 12 },
      btnPrimary: { padding: '5px 12px', borderRadius: 6, cursor: 'pointer', border: '1px solid var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-bg-layer-1)', fontSize: 12 },
      btnDisabled: { opacity: 0.5, cursor: 'not-allowed' },
      log: { height: 150, overflowY: 'auto', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', fontFamily: 'monospace', fontSize: 11, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      code: { fontFamily: 'monospace', fontSize: 11 },
      list: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 },
      pill: { fontSize: 11, padding: '1px 6px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' },
      warnBox: { fontSize: 12, padding: '6px 8px', borderRadius: 6, color: 'var(--dsw-alias-state-warn-primary)', border: '1px dashed var(--dsw-alias-border-l2)' },
    };

    function Icon(props) {
      return h(
        'svg',
        { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, ...props },
        h('path', { d: 'M3.5 7.5a2 2 0 0 1 2-2h3.2l1.6 1.9h8.1a2 2 0 0 1 2 2v8.6a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2z' }),
        h('path', { d: 'M12 11.4l.95 2.05 2.05.95-2.05.95-.95 2.05-.95-2.05-2.05-.95 2.05-.95z' }),
      );
    }

    function Field({ label, children }) {
      return h('label', { style: { display: 'flex', flexDirection: 'column', gap: 5 } }, h('span', { style: S.label }, label), children);
    }

    /** Batch import: scan the machine, tick plugins, then archive → rewrite → install. */
    function ImportPanel() {
      const [scan, setScan] = useState(null);
      const [scanning, setScanning] = useState(false);
      const [picked, setPicked] = useState([]);
      const [decisions, setDecisions] = useState({});
      const [importReq, setImportReq] = useState('');
      const [busy, setBusy] = useState(false);
      const [job, setJob] = useState(null);
      const [result, setResult] = useState(null);
      const [error, setError] = useState('');

      useEffect(() => {
        if (!job || job.status !== 'running') return;
        let alive = true;
        let timer = null;
        const tick = async () => {
          try {
            const data = await api('/job', { id: job.id });
            if (!alive) return;
            setJob(data.job);
            if (data.job.status === 'done') {
              setResult(data.job.result || null);
              setBusy(false);
            } else if (data.job.status === 'failed') {
              setError(data.job.error || T('批量导入失败', 'Import failed'));
              setBusy(false);
            } else {
              timer = setTimeout(tick, 700);
            }
          } catch (err) {
            if (alive) {
              setError(String(err.message || err));
              setBusy(false);
            }
          }
        };
        timer = setTimeout(tick, 400);
        return () => {
          alive = false;
          if (timer) clearTimeout(timer);
        };
      }, [job]);

      async function doScan() {
        setScanning(true);
        setError('');
        try {
          const data = await api('/import/scan', {});
          const found = data.scan ?? null;
          setScan(found);
          const selectable = (found?.candidates ?? []).filter((c) => c.selectable);
          setPicked(selectable.filter((c) => !c.conflicts.length).map((c) => c.id));
          setDecisions(Object.fromEntries(selectable.map((c) => [c.id, c.conflicts.length ? 'rename' : 'keep'])));
        } catch (err) {
          setError(String(err.message || err));
        } finally {
          setScanning(false);
        }
      }

      function toggle(id) {
        setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
      }

      async function startImport() {
        const items = (scan?.candidates ?? [])
          .filter((c) => picked.includes(c.id))
          .map((c) => ({ path: c.path, name: c.name, title: c.title, kind: c.kind, decision: decisions[c.id] ?? 'rename', agentLabel: c.agentLabel, agentId: c.agentId }));
        if (!items.length) return;
        setBusy(true);
        setError('');
        setResult(null);
        try {
          const data = await api('/import/run', { items, requirement: importReq });
          setJob({ id: data.jobId, status: 'running', log: [] });
        } catch (err) {
          setError(String(err.message || err));
          setBusy(false);
        }
      }

      const candidates = scan?.candidates ?? [];
      const selectable = candidates.filter((c) => c.selectable);
      const conflicted = selectable.filter((c) => c.conflicts.length);
      const installedAgents = (scan?.agents ?? []).filter((a) => a.installed);

      return h(
        'div',
        { style: S.card },
        h('div', { style: { fontWeight: 600 } }, T('从其他 Agent 软件批量导入', 'Import from other agents')),
        h(
          'div',
          { style: S.sub },
          T(
            '扫描本机已装 Agent 软件的插件目录 → 勾选 → 先在 dsh-autofit 工作区另存为 → 改写成以 DSH 命名的插件 → 校验并安装。冲突按包名 / 工具名 / 侧栏 id 三类标注，导入前逐条选保留原名、改名或跳过。',
            'Scans the plugins of agents installed here, archives them into the AutoFit workspace, rewrites them as DSH-named plugins, then verifies and installs.',
          ),
        ),
        h(
          'div',
          { style: S.row },
          h(
            'button',
            { style: { ...S.btn, ...(scanning || busy ? S.btnDisabled : {}) }, disabled: scanning || busy, onClick: doScan },
            scanning ? T('扫描中…', 'Scanning…') : T('扫描本机', 'Scan this machine'),
          ),
          scan ? h('span', { style: S.sub }, T(`装有 ${installedAgents.length} 个 Agent 软件，扫到 ${candidates.length} 个插件`, `${installedAgents.length} agents, ${candidates.length} plugins`)) : null,
        ),
        scan ? h('div', { style: S.sub }, installedAgents.map((a) => `${a.label}：${a.count}`).join(' · ')) : null,
        scan && conflicted.length
          ? h(
              'div',
              { style: S.warnBox },
              T(
                `${conflicted.length} 个插件与当前 DSH 插件冲突，默认按「改名」导入；选「保留原名」会让它与现有插件同名/同 id，安装可能被拒绝或运行时互相遮蔽。`,
                `${conflicted.length} plugins collide with installed DSH plugins; the default is rename. "Keep" leaves the collision in place.`,
              ),
            )
          : null,
        scan
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 320, overflowY: 'auto', paddingRight: 4 } },
              candidates.map((c) =>
                h(
                  'div',
                  { key: c.id, style: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8, padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: 3, opacity: c.selectable ? 1 : 0.55 } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    h('input', { type: 'checkbox', checked: picked.includes(c.id), disabled: !c.selectable || busy, onChange: () => toggle(c.id) }),
                    h('span', { style: { fontWeight: 600 } }, c.title || c.name),
                    h('span', { style: S.sub }, `${c.kind} · ${c.agentLabel}${c.version ? ' · v' + c.version : ''}`),
                    c.planned?.targetName ? h('code', { style: S.code }, c.planned.targetName) : null,
                  ),
                  c.conflicts.length
                    ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-text-danger)' } }, T('冲突：', 'Conflicts: ') + c.conflicts.map((x) => `${CONFLICT_CLASS[x.klass] ?? x.klass}「${x.key}」`).join('、'))
                    : null,
                  c.selectable
                    ? h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 } },
                        h('span', { style: S.sub }, T('冲突处理', 'If conflicting')),
                        h(
                          'select',
                          {
                            value: decisions[c.id] ?? 'rename',
                            disabled: busy,
                            onChange: (e) => setDecisions((prev) => ({ ...prev, [c.id]: e.target.value })),
                            style: { padding: '2px 4px' },
                          },
                          ['keep', 'rename', 'skip'].map((k) => h('option', { key: k, value: k }, DECISION_TEXT[k])),
                        ),
                      )
                    : h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-text-danger)' } }, c.reason || T('不可选', 'Not selectable')),
                ),
              ),
            )
          : null,
        scan
          ? h(
              'div',
              { style: S.row },
              h('input', {
                style: { ...S.input, flex: 1 },
                placeholder: T('可选：这批插件共同的定制需求', 'Optional: shared requirement for this batch'),
                value: importReq,
                disabled: busy,
                onChange: (e) => setImportReq(e.target.value),
              }),
              h(
                'button',
                { style: { ...S.btnPrimary, ...(busy || !picked.length ? S.btnDisabled : {}) }, disabled: busy || !picked.length, onClick: startImport },
                busy ? T('导入中…', 'Importing…') : T(`导入选中的 ${picked.length} 个`, `Import ${picked.length} selected`),
              ),
            )
          : null,
        error ? h('div', { style: { color: 'var(--dsw-alias-text-danger)', fontSize: 12 } }, error) : null,
        result
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
              h('div', { style: { fontWeight: 600 } }, T(`批次完成：成功 ${result.done} / 跳过 ${result.skipped} / 失败 ${result.failed}`, `Done: ${result.done} ok / ${result.skipped} skipped / ${result.failed} failed`)),
              h('div', { style: S.sub }, `${T('归档与产物', 'Archive')}: ${result.dir}`),
              ...(result.items ?? [])
                .filter((r) => r.status === 'done')
                .map((r) =>
                  h(
                    'div',
                    { key: r.name },
                    h('code', { style: S.code }, r.targetName),
                    ` ← ${r.name}${r.installed ? T('（已安装）', ' (installed)') : T('（未安装）', ' (not installed)')}`,
                    r.notes?.length ? h('div', { style: S.sub }, r.notes.join('；')) : null,
                  ),
                ),
              ...(result.items ?? [])
                .filter((r) => r.status === 'failed' || r.status === 'installed-failed')
                .map((r) => h('div', { key: 'f-' + r.name, style: { color: 'var(--dsw-alias-text-danger)' } }, `${r.name}: ${r.error || T('安装失败', 'install failed')}`)),
              h(
                'div',
                { style: S.sub },
                T(
                  '如何逐个确认覆盖或改名：1) 想覆盖同名插件，重新导入该插件并选「保留原名」，安装被拒绝时会显示冲突的依赖名；2) 想要新名字，选「改名」会自动加 -2 / _2 后缀；3) 已导入的想再改，编辑它在 profile 的 cordis.patch.yml 里的 id 与包名后重启 DSH。',
                  'Confirm overwrite or rename per plugin: re-import with Keep to overwrite, Rename to get a suffix, or edit its cordis.patch.yml entry later.',
                ),
              ),
              result.needsRestart ? h('div', { style: { color: 'var(--dsw-alias-state-warn-primary)' } }, T('需要重启 DSH 才生效。', 'Restart DSH to apply.')) : null,
            )
          : null,
      );
    }

    function Page() {
      const [source, setSource] = useState('');
      const [requirement, setRequirement] = useState('');
      const [targetName, setTargetName] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [probe, setProbe] = useState(null);
      const [job, setJob] = useState(null);
      const [result, setResult] = useState(null);
      const [notice, setNotice] = useState('');
      const [tasks, setTasks] = useState([]);
      const [similar, setSimilar] = useState(null);
      const [similarBusy, setSimilarBusy] = useState(false);
      const logRef = useRef(null);

      useEffect(() => {
        refreshTasks();
      }, []);

      useEffect(() => {
        if (!job || (job.status !== 'running' && job.status !== 'done' && job.status !== 'failed')) return;
        let alive = true;
        let timer = null;
        const tick = async () => {
          try {
            const data = await api('/job', { id: job.id });
            if (!alive) return;
            setJob(data.job);
            if (data.job.status === 'done') {
              setResult(data.job.result || null);
              setBusy(false);
            } else if (data.job.status === 'failed') {
              setError(data.job.error || T('改造失败', 'Run failed'));
              setBusy(false);
            } else {
              timer = setTimeout(tick, 800);
            }
          } catch (err) {
            if (alive) {
              setError(String(err.message || err));
              setBusy(false);
            }
          }
        };
        if (job.status === 'running') timer = setTimeout(tick, 400);
        return () => {
          alive = false;
          if (timer) clearTimeout(timer);
        };
      }, [job]);

      useEffect(() => {
        const el = logRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [job]);

      async function refreshTasks() {
        try {
          const data = await api('/task/list', {});
          setTasks(Array.isArray(data.tasks) ? data.tasks : []);
        } catch {
          // best effort: the panel still works when the list cannot be read
        }
      }

      /**
       * Opens the Session a task owns: one durable Workspace for the artifacts root,
       * a blank Session in it, the task brief as that Session's first message, then
       * navigate there. The Session id is bound back onto the task record.
       */
      async function openTaskSession(task, brief, outputRoot) {
        const ui = hostCtx?.get?.('uiWorkspace');
        if (!ui) return 'none';
        const workspaces = hostCtx?.get?.('workspaces');
        const sessions = hostCtx?.get?.('sessions');
        if (workspaces && typeof ui.connectWorkspace === 'function') {
          const view = await workspaces.create({ path: outputRoot });
          const sessionId = await ui.connectWorkspace(view.workspaceId);
          let sent = false;
          if (sessions && typeof sessions.using === 'function') {
            const pushed = await sessions.using(sessionId, { source: 'controllerOperation' }, async (ref) => {
              const res = await ref.binding.session.prompt([{ type: 'text', text: brief }], 'queue');
              return Boolean(res?.ok);
            });
            sent = Boolean(pushed);
          }
          try {
            await api('/task/bind', { id: task.id, sessionId });
          } catch (err) {
            setNotice(String(err.message || err));
          }
          ui.openSession(sessionId);
          return sent ? 'sent' : 'opened';
        }
        if (typeof ui.startSession === 'function') {
          ui.startSession(undefined, { prompt: brief, whenDraftExists: 'replace' });
          return 'draft';
        }
        return 'none';
      }

      function openExistingSession(task) {
        const ui = hostCtx?.get?.('uiWorkspace');
        if (!ui || !task?.sessionId) return;
        try {
          ui.openSession(task.sessionId);
        } catch (err) {
          setNotice(String(err.message || err));
        }
      }

      async function createTask() {
        setBusy(true);
        setError('');
        setNotice('');
        try {
          const data = await api('/task/create', { source, requirement, targetName });
          setTasks((prev) => [data.task, ...prev.filter((t) => t.id !== data.task.id)].slice(0, 20));
          const opened = await openTaskSession(data.task, data.brief, data.outputRoot);
          setSource('');
          setRequirement('');
          setTargetName('');
          setNotice(
            opened === 'sent'
              ? T('已新建任务并打开会话：改造由会话里的智能体用 dsh_autofit 执行。', 'Task created and its Session opened — the agent runs the migration there.')
              : opened === 'opened'
                ? T('已新建任务并打开会话（任务消息没能自动发出，可到会话里重新索取）。', 'Task created and Session opened (the brief could not be delivered automatically).')
                : opened === 'draft'
                  ? T('已新建任务，任务说明已放进新会话的输入框，发送即开始。', 'Task created; the brief sits in a new Session draft — send it to start.')
                  : T('已新建任务，但没能自动打开会话。', 'Task created, but no Session could be opened.'),
          );
        } catch (err) {
          setError(String(err.message || err));
        } finally {
          setBusy(false);
        }
      }

      async function runProbe() {
        setBusy(true);
        setError('');
        setProbe(null);
        try {
          const data = await api('/probe', { source, requirement });
          setProbe(data.probe);
        } catch (err) {
          setError(String(err.message || err));
        } finally {
          setBusy(false);
        }
      }

      async function startQuickRun() {
        setBusy(true);
        setError('');
        setResult(null);
        try {
          const data = await api('/run', { source, requirement, targetName });
          setJob({ id: data.jobId, status: 'running', log: [] });
        } catch (err) {
          setError(String(err.message || err));
          setBusy(false);
        }
      }

      /** Does the market already have a plugin that does what this one does? */
      async function findSimilarFor(current) {
        setSimilarBusy(true);
        setSimilar(null);
        try {
          const data = await api('/similar', { dir: current.dir, requirement });
          setSimilar({ results: data.results ?? [], source: data.source ?? null });
        } catch (err) {
          setNotice(String(err.message || err));
        } finally {
          setSimilarBusy(false);
        }
      }

      /**
       * Jumps to the market panel and puts the plugin name on the clipboard, so
       * one paste in its search box is all that is left. The market owns search
       * and install; this button only gets the user there.
       */
      function openInMarket(item) {
        const layout = hostCtx?.get?.('layout');
        const switched = Boolean(layout?.selectPanel?.('dsh-market'));
        navigator.clipboard?.writeText?.(item.name).catch(() => {});
        setNotice(
          switched
            ? T(`已切到插件市场并复制「${item.name}」，粘贴到市场搜索框即可安装。`, `Switched to the market and copied "${item.name}" — paste it into the market search.`)
            : T(`已复制「${item.name}」：左侧栏打开 AutoFit 旁的「插件市场」，粘贴搜索即可安装。`, `Copied "${item.name}" — open the plugin market in the sidebar and paste it into search.`),
        );
      }

      const disabled = busy;
      const canCreate = !busy && Boolean(source.trim()) && Boolean(requirement.trim());
      const logLines = job?.logTail ?? job?.log ?? [];
      const fileTail = (value) => String(value || '').replace(/^.*[\\/]/, '');

      return h(
        'div',
        { style: S.page },
        h(
          'div',
          { style: S.head },
          h('div', { style: S.title }, T('AutoFit · 把已有项目改造成 DSH 插件', 'AutoFit · migrate a project into a DSH plugin')),
          h('div', { style: S.sub }, T('上面填要迁入的 GitHub 地址或本地路径，下面写定制需求；也可以在下方批量导入本机其他 Agent 软件的插件。', 'Paste a GitHub URL or local path above and write the requirement below — or batch-import plugins from other agents installed here.')),
        ),

        h(
          'div',
          { style: S.card },
          h(Field, { label: T('源地址（GitHub 地址或本机路径）', 'Source (GitHub URL or local path)') },
            h('input', {
              style: S.input,
              value: source,
              placeholder: 'https://github.com/owner/repo 或 D:\\code\\my-tool',
              spellCheck: false,
              disabled,
              onChange: (e) => setSource(e.target.value),
            })),
          h(Field, { label: T('定制需求', 'Requirement') },
            h('textarea', {
              style: S.textarea,
              value: requirement,
              placeholder: T('要改成什么样、保留什么、左侧栏要展示什么…', 'What it should become, what to keep, what the sidebar panel shows…'),
              disabled,
              onChange: (e) => setRequirement(e.target.value),
            })),
          h(Field, { label: T('生成包包名（可选）', 'Target package name (optional)') },
            h('input', {
              style: S.input,
              value: targetName,
              placeholder: '@local/dsh-autofit-<slug>',
              spellCheck: false,
              disabled,
              onChange: (e) => setTargetName(e.target.value),
            })),
          h(
            'div',
            { style: S.row },
            h('button', { style: { ...S.btn, ...(disabled ? S.btnDisabled : {}) }, disabled, onClick: runProbe }, T('检查项目', 'Inspect')),
            h('button', { style: { ...S.btnPrimary, ...(canCreate ? {} : S.btnDisabled) }, disabled: !canCreate, onClick: createTask }, T('新建改造任务并开会话', 'New task & Session')),
          ),
          h('div', { style: S.sub }, T('新建任务会自动开一个新会话，由会话里的智能体用 dsh_autofit 完成改造；产物与校验结果记在这条任务上。', 'Creating a task opens a new Session whose agent runs the migration; the output and verdict are recorded on the task.')),
          h(
            'div',
            { style: S.row },
            h('button', { style: { ...S.btn, ...(disabled ? S.btnDisabled : {}) }, disabled, onClick: startQuickRun }, T('高级：只在本页改造（不建会话）', 'Advanced: run here without a Session')),
          ),
          error ? h('div', { style: { ...S.sub, color: 'var(--dsw-alias-label-error)' } }, error) : null,
          notice ? h('div', { style: { ...S.sub, whiteSpace: 'pre-wrap' } }, notice) : null,
        ),

        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { ...S.row, justifyContent: 'space-between' } },
            h('div', { style: { fontWeight: 600 } }, T('改造任务', 'Migration tasks')),
            h('button', { style: S.btn, onClick: refreshTasks }, T('刷新', 'Refresh')),
          ),
          tasks.length
            ? h('div', { style: S.list }, tasks.slice(0, 20).map((task) =>
                h(
                  'div',
                  { key: task.id, style: { ...S.row, justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '1px solid var(--dsw-alias-border-l2)', paddingBottom: 4 } },
                  h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                    h('div', { style: S.code }, task.id + ' · ' + fileTail(task.source)),
                    h('div', { style: S.sub }, task.requirement.length > 64 ? task.requirement.slice(0, 64) + '…' : task.requirement),
                    task.dir ? h('div', { style: { ...S.sub, ...S.code } }, '→ ' + task.dir) : null,
                    task.error ? h('div', { style: { ...S.sub, color: 'var(--dsw-alias-text-danger)' } }, task.error) : null,
                  ),
                  h(
                    'div',
                    { style: S.row },
                    h('span', { style: S.pill }, (TASK_STATUS[task.status] || [task.status, task.status])[ZH ? 0 : 1]),
                    task.sessionId ? h('button', { style: S.btn, onClick: () => openExistingSession(task) }, T('打开会话', 'Open Session')) : null,
                  ),
                ),
              ))
            : h('div', { style: S.sub }, T('还没有任务。填好源地址与需求后点「新建改造任务并开会话」。', 'No tasks yet — fill the source and requirement, then create one.')),
        ),

        h(ImportPanel),

        probe
          ? h(
              'div',
              { style: S.card },
              h(
                'div',
                { style: { ...S.row, justifyContent: 'space-between' } },
                h('div', { style: { fontWeight: 600 } }, T('识别结果', 'Inspection')),
                probe.detection ? h('span', { style: S.pill }, probe.detection.kind + ' · ' + probe.detection.confidence) : null,
              ),
              probe.facts
                ? h(
                    'div',
                    { style: S.list },
                    h('div', null, 'name: ', h('span', { style: S.code }, probe.facts.name + '@' + probe.facts.version)),
                    h('div', null, T('作者：', 'Author: ') + (probe.facts.author || T('（未声明，将留空并写入 NOTICE）', '(undeclared — kept empty, noted in NOTICE)'))),
                    h('div', null, T('许可：', 'License: ') + (probe.facts.license || T('未声明', 'undeclared'))),
                    h('div', null, T('可映射命令：', 'Mappable commands: ') + probe.facts.commands.length),
                    probe.facts.commands.length
                      ? h('div', { style: { ...S.code, maxHeight: 120, overflow: 'auto' } }, probe.facts.commands.slice(0, 20).map((c) => c.id).join('  '))
                      : null,
                    probe.facts.uiAssets?.length ? h('div', null, T('页面资产：', 'Page assets: ') + probe.facts.uiAssets.length) : null,
                  )
                : null,
              probe.plan
                ? h(
                    'div',
                    { style: S.list },
                    h('div', { style: S.label }, T('映射计划', 'Plan')),
                    ...probe.plan.modules.map((m, i) => h('div', { key: i }, '· [' + m.target + '] ' + m.how)),
                    probe.plan.unmapped.length ? h('div', { style: { ...S.sub, marginTop: 4 } }, T('未映射：', 'Unmapped: ') + probe.plan.unmapped.length) : null,
                  )
                : null,
            )
          : null,

        job
          ? h(
              'div',
              { style: S.card },
              h(
                'div',
                { style: { ...S.row, justifyContent: 'space-between' } },
                h('div', { style: { fontWeight: 600 } }, T('运行', 'Run')),
                h('span', { style: S.pill }, job.status),
              ),
              h('div', { ref: logRef, style: S.log }, logLines.map((line, i) => h('div', { key: i }, String(line.text ?? line).slice(0, 240)))),
              result
                ? h(
                    'div',
                    { style: S.list },
                    h('div', null, T('产物：', 'Output: ') + result.dir),
                    h('div', null, T('校验：', 'Verdict: ') + (result.verified ? T('通过', 'passed') : T('未通过', 'failed')) + T('；安装：', '; install: ') + (result.installed ? T('已装进 profile', 'installed') : T('未安装', 'not installed'))),
                    result.unmapped?.length ? h('div', { style: S.sub }, T('未映射 ' + result.unmapped.length + ' 项：', result.unmapped.length + ' unmapped: ') + result.unmapped.slice(0, 8).join('、')) : null,
                    result.tools?.length
                      ? h('div', null, T('注册的工具：', 'Tools: ') + result.tools.join('、') + (result.panelId ? T('；侧栏 id：', '; sidebar id: ') + result.panelId : ''))
                      : null,
                    result.needsRestart ? h('div', { style: S.sub }, T('重启 DSH 后左侧栏出现入口。', 'Restart DSH for the sidebar entry to appear.')) : null,
                    h(
                      'div',
                      { style: S.row },
                      h('button', { style: S.btn, onClick: async () => { const v = await api('/verify', { dir: result.dir }); setNotice(v.verdict.ok ? T('校验通过', 'verified') : v.verdict.errors.join('；')); } }, T('重新校验', 'Re-verify')),
                      h('button', { style: S.btn, onClick: async () => { const v = await api('/install', { dir: result.dir }); setNotice(v.install.message); } }, T('安装进 profile', 'Install')),
                      h('button', { style: S.btn, disabled: similarBusy, onClick: () => findSimilarFor(result) }, similarBusy ? T('正在搜索…', 'Searching…') : T('查相似插件', 'Find similar')),
                      result.unmapped?.length
                        ? h('button', { style: S.btn, onClick: async () => { const v = await api('/refine', { dir: result.dir, unmapped: result.unmapped, requirement }); await navigator.clipboard?.writeText?.(v.prompt).catch(() => {}); setNotice(T('精修说明已复制，粘贴到任意会话即可。', 'Refine prompt copied — paste it into any Session.')); } }, T('复制精修说明', 'Copy refine prompt'))
                        : null,
                    ),
                    similar
                      ? h(
                          'div',
                          { style: S.card },
                          h('div', { style: { fontWeight: 600 } }, similar.results.length
                            ? T(`插件市场里已有 ${similar.results.length} 个相近的插件`, `${similar.results.length} similar plugins in the market`)
                            : T('插件市场里没有相近的插件', 'No similar plugin found in the market')),
                          h('div', { style: S.sub }, T('先看看别人做过什么；点开来直接在插件市场安装，不必再改造一遍。', 'Check what already exists — open one in the market and install it instead.')),
                          similar.results.length
                            ? h('div', { style: S.list }, similar.results.map((item) => h(
                                'div',
                                { key: `${item.owner}/${item.name}`, style: { borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: 8, marginTop: 8 } },
                                h('div', { style: { fontWeight: 600 } }, `${item.name}` + (item.owner ? ` · ${item.owner}` : '') + (item.category ? ` · ${item.category}` : '')),
                                h('div', { style: S.sub }, item.description),
                                h('div', { style: S.sub }, (item.hits?.length ? T('命中：', 'matched: ') + item.hits.join('、') : '') + (item.downloads ? ` · ↓ ${item.downloads}` : '') + (item.stars ? ` · ★ ${item.stars}` : '')),
                                h(
                                  'div',
                                  { style: S.row },
                                  h('button', { style: S.btnPrimary, onClick: () => openInMarket(item) }, T('在插件市场打开', 'Open in market')),
                                  h('button', { style: S.btn, onClick: () => { navigator.clipboard?.writeText?.(item.name).catch(() => {}); setNotice(T(`已复制 ${item.name}，可粘贴到插件市场搜索框。`, `Copied ${item.name} — paste it into the market search.`)); } }, T('复制名称', 'Copy name')),
                                  item.page ? h('button', { style: S.btn, onClick: () => { window.open(item.page, '_blank', 'noopener'); } }, T('详情页', 'Details')) : null,
                                ),
                              )))
                            : null,
                        )
                      : null,
                  )
                : null,
            )
          : null,
      );
    }

    /** One-line summary in Settings → Plugins, with the actions that matter there. */
    function ConfigRow() {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
        h('div', null, T('左侧栏「AutoFit」：填源地址与需求 → 新建改造任务并开会话，改造由会话里的智能体完成；产物默认在 DSH 主目录 dsh-autofit/out。', 'Sidebar “AutoFit”: source + requirement → new task & Session; artifacts live under the DSH home directory.')),
        h('div', { style: S.sub }, T('也可在下方「从其他 Agent 软件批量导入」里扫描本机插件，勾选后批量改写成 DSH 插件。', 'The “Import from other agents” card scans the plugins installed here and rewrites them as DSH plugins.')),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        hostCtx = ctx;
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'autofit', order: 60, label: () => 'AutoFit' }, Icon),
        );
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'autofit' }, Page),
        );
        ctx.slots.inject('plugins.row.config', () =>
          ctx.slots.register({ name: 'plugins.row.config', key: 'dsh-autofit#auto-fit' }, ConfigRow),
        );
      },
    };
  },
});
