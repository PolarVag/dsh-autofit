// Same-origin HTTP bridge for the panel. Every route requires DSH admission.
// Older webservers do not enforce route-level auth; their connection service
// checks the credentials explicitly. Keep browser/loopback checks as a second fence.
import { isLoopback } from './util.js';

const PREFIX = '/api/dsh-autofit';
const MAX_BODY = 1_048_576;

function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error(`请求体超过 ${limit} 字节`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function hostIsLoopback(hostHeader) {
  if (!hostHeader) return false;
  const host = String(hostHeader).replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0';
}

export function isBridgeRequestAllowed(req) {
  const headers = req.headers ?? {};
  const host = headers.host;
  if (!host) return { ok: false, reason: '缺少 Host 头' };
  const site = headers['sec-fetch-site'];
  if (site === 'cross-site') return { ok: false, reason: '拒绝跨站请求' };
  const origin = headers.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return { ok: false, reason: 'Origin 非法' };
    }
    if (originHost !== host) return { ok: false, reason: 'Origin 与 Host 不同源' };
  }
  if (hostIsLoopback(host)) {
    const remote = req.socket?.remoteAddress ?? '';
    if (remote && !isLoopback(remote)) return { ok: false, reason: 'loopback 主机名但来源地址不是本机' };
  }
  return { ok: true };
}

// DSH 0.2.3+ dispatches auth:'required' routes with an admitted Peer. Older
// DSH 0.2.1/0.2.2 dispatches (req, res) only, so use its synchronous
// connection.requestRejection() admission check. Never treat absence of the
// older service as successful admission when the host supplied no Peer.
function withHostAdmission(getConnection, handler) {
  return async (req, res, peer) => {
    if (peer != null && typeof peer === 'object') return handler(req, res);

    let rejection = 503;
    try {
      const connection = getConnection();
      if (typeof connection?.requestRejection === 'function') {
        rejection = connection.requestRejection(req);
      }
    } catch {
      // Authentication unavailable; leave the route closed.
    }
    if (rejection !== undefined) {
      const status = rejection === 401 || rejection === 403 ? rejection : 503;
      const error = status === 401 ? '未登录或凭据已失效'
        : status === 403 ? 'DSH 拒绝了此请求'
          : 'DSH 身份验证服务不可用';
      writeJson(res, status, { ok: false, error });
      return;
    }
    return handler(req, res);
  };
}

function guard(handler) {
  return async (req, res) => {
    const verdict = isBridgeRequestAllowed(req);
    if (!verdict.ok) {
      writeJson(res, 403, { ok: false, error: verdict.reason });
      return;
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: '仅支持 POST' });
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      writeJson(res, 400, { ok: false, error: error?.message || '请求体读取失败' });
      return;
    }
    try {
      const out = await handler(body ?? {}, req);
      writeJson(res, 200, { ok: true, ...out });
    } catch (error) {
      writeJson(res, 500, { ok: false, error: error?.message || String(error) });
    }
  };
}

/**
 * @returns {Array<{kind:'exact', path:string, auth:'required', handler:Function}>}
 */
export function createRoutes(engine, getConnection = () => undefined) {
  return [
    {
      kind: 'exact',
      path: `${PREFIX}/status`,
      handler: guard(async () => ({ status: await engine.status() })),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/similar`,
      handler: guard(async (body) => {
        const dir = String(body.dir ?? '').trim();
        if (!dir) {
          throw new Error('缺少目录：请给出产物目录或源项目目录');
        }
        return engine.similarPlugins({ dir, requirement: body.requirement ?? '' });
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/task/create`,
      handler: guard(async (body) => {
        const outputRoot = await engine.ensureOutputRoot();
        const task = await engine.createTask({
          source: body.source,
          requirement: body.requirement,
          targetName: body.targetName,
        });
        return { task, brief: engine.taskBrief(task), outputRoot };
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/task/list`,
      handler: guard(async () => ({ tasks: await engine.listTasks() })),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/task/bind`,
      handler: guard(async (body) => {
        const task = await engine.bindTask(String(body.id ?? ''), String(body.sessionId ?? ''));
        return { task };
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/probe`,
      handler: guard(async (body) => {
        const result = await engine.probe({ source: body.source, requirement: body.requirement ?? '' });
        return {
          probe: {
            ok: result.ok,
            error: result.error ?? null,
            evidence: result.evidence ?? [],
            detection: result.detection ?? null,
            facts: result.facts
              ? {
                  kind: result.facts.kind,
                  name: result.facts.name,
                  version: result.facts.version,
                  author: result.facts.author,
                  authorName: result.facts.authorName,
                  license: result.facts.license,
                  repository: result.facts.repository,
                  commands: result.facts.commands.slice(0, 40),
                  uiAssets: result.facts.uiAssets.slice(0, 20),
                  unmapped: result.facts.unmapped,
                }
              : null,
            plan: result.plan
              ? { targetName: result.plan.targetName, slug: result.plan.slug, modules: result.plan.modules, unmapped: result.plan.unmapped }
              : null,
            provenance: result.provenance ?? null,
          },
        };
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/run`,
      handler: guard(async (body) => {
        const job = engine.startRun({
          source: body.source,
          requirement: body.requirement ?? '',
          options: { targetName: body.targetName },
          taskId: body.taskId ?? null,
        });
        return { jobId: job.id };
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/job`,
      handler: guard(async (body) => {
        const view = engine.jobs.view(String(body.id ?? ''));
        if (!view) throw new Error('任务不存在或已过期');
        return { job: view };
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/verify`,
      handler: guard(async (body) => {
        const dir = String(body.dir ?? '');
        if (!dir) throw new Error('缺 dir');
        return { verdict: await engine.verifyDir(dir) };
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/install`,
      handler: guard(async (body) => {
        const dir = String(body.dir ?? '');
        if (!dir) throw new Error('缺 dir');
        return { install: await engine.installDir(dir) };
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/refine`,
      handler: guard(async (body) => {
        const dir = String(body.dir ?? '');
        if (!dir) throw new Error('缺 dir');
        return { prompt: engine.refinerPrompt({ dir, unmapped: Array.isArray(body.unmapped) ? body.unmapped : [], requirement: String(body.requirement ?? '') }) };
      }),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/import/scan`,
      handler: guard(async () => ({ scan: await engine.scanImports() })),
    },
    {
      kind: 'exact',
      path: `${PREFIX}/import/run`,
      handler: guard(async (body) => {
        const items = Array.isArray(body.items) ? body.items : [];
        if (!items.length) throw new Error('没有勾选任何插件');
        const job = engine.startImport({
          items,
          requirement: String(body.requirement ?? ''),
          autoInstall: body.autoInstall === false ? false : undefined,
        });
        return { jobId: job.id };
      }),
    },
  ].map(route => ({
    ...route,
    auth: 'required',
    handler: withHostAdmission(getConnection, route.handler),
  }));
}

export { PREFIX };
