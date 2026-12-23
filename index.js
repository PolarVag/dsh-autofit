// dsh-autofit — migrate any project into an installable DSH plugin.
//
// Host half: registers the dsh_autofit tool and the same-origin bridge the panel calls.
// All migration logic lives in lib/engine/; this file only wires services together.
import { resolveConfig } from './lib/config.js';
import { Engine } from './lib/engine/index.js';
import { createRoutes } from './lib/bridge.js';
import { createTool } from './lib/tool.js';

export const name = 'autofit';
export const inject = ['tools', 'webServer'];

export function apply(ctx, userConfig) {
  const config = resolveConfig(userConfig);
  const engine = new Engine(config, { log: (line) => ctx.logger?.info?.(`[dsh-autofit] ${line}`) });
  const log = ctx.logger;

  const register = () => {
    const disposers = [];
    const tools = ctx.tools ?? ctx.get?.('tools');
    const webServer = ctx.webServer ?? ctx.get?.('webServer');
    if (tools && typeof tools.register === 'function') {
      disposers.push(tools.register(createTool(engine)));
    } else {
      log?.warn?.('[dsh-autofit] tools 服务不可用，工具未注册');
    }
    if (webServer && typeof webServer.register === 'function') {
      // Resolve the live service for older DSH at request time. Newer hosts
      // supply an admitted Peer and do not need to look up connection here.
      for (const route of createRoutes(engine, () => ctx.get?.('connection'))) {
        disposers.push(webServer.register(route));
      }
    } else {
      log?.warn?.('[dsh-autofit] webServer 服务不可用，面板无法调用引擎');
    }
    return () => {
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          /* ignore */
        }
      }
    };
  };

  log?.info?.(`[dsh-autofit] ready — output=${config.outputRoot} profile=${config.profileDir}`);

  // Returning the disposer is optional for Cordis (ctx.effect already owns it),
  // but callers embedding apply() directly can release the registrations.
  if (typeof ctx.effect === 'function') return ctx.effect(register, 'dsh-autofit:services');
  return register();
}

export default { name, inject, apply };
