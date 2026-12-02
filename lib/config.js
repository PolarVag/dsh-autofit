// Config resolution. Everything is optional: the plugin must work with an empty
// `config: {}` in cordis.patch.yml, and every path must be overridable.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function env(name) {
  const v = process.env[name];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export function dshHome() {
  return env('DSH_HOME') || join(homedir(), '.dsh');
}

export function guessProfileDir() {
  const explicit = env('DSH_PROFILE_DIR');
  if (explicit) return resolve(explicit);
  const name = env('DSH_PROFILE') || 'desktop';
  return join(dshHome(), 'profiles', name);
}

export const DEFAULTS = Object.freeze({
  outputRoot: null, // resolved below
  workRoot: null,
  profileDir: null,
  autoInstall: true,
  allowLocal: true,
  cloneTimeoutMs: 180_000,
  maxLogLines: 2000,
});

export function resolveConfig(config = {}) {
  const cfg = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const profileDir = resolve(cfg.profileDir || guessProfileDir());
  const outputRoot = resolve(cfg.outputRoot || join(dshHome(), 'dsh-autofit', 'out'));
  const workRoot = resolve(cfg.workRoot || join(dshHome(), 'dsh-autofit', 'work'));
  return {
    ...cfg,
    profileDir,
    outputRoot,
    workRoot,
    autoInstall: cfg.autoInstall !== false,
    allowLocal: cfg.allowLocal !== false,
  };
}
