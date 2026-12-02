// Installs an emitted bundle into the running profile.
// Two edits (dependencies + dsh.profile.bundles) and one junction; all backed up so a
// half-finished install can always be reverted by the same function.
import { copyFile, mkdir, readlink, rm, symlink, stat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileExists, nowIso, readJson, writeJson } from '../util.js';

function forward(p) {
  return resolve(p).replaceAll('\\', '/');
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function stamp() {
  return nowIso().replace(/[:.]/g, '-');
}

/**
 * @returns {Promise<{ok:boolean, message:string, backup:string[], changed:string[]}>}
 */
export async function installBundle({ pkgDir, profileDir, name } = {}) {
  const dir = resolve(pkgDir);
  const profile = resolve(profileDir);
  const pkg = await readJson(join(dir, 'package.json'));
  if (!pkg?.name) return { ok: false, message: '生成包缺 package.json 或 name', backup: [], changed: [] };
  const pkgName = name || pkg.name;

  const profilePkgPath = join(profile, 'package.json');
  const patchPath = join(profile, 'cordis.patch.yml');
  const profilePkg = await readJson(profilePkgPath);
  if (!profilePkg) return { ok: false, message: `profile 的 ${profilePkgPath} 无法解析，已中止（未改动任何文件）`, backup: [], changed: [] };
  if (!(await fileExists(patchPath))) return { ok: false, message: `profile 缺 cordis.patch.yml（${patchPath}），已中止`, backup: [], changed: [] };

  const linkPath = join(profile, 'node_modules', ...pkgName.split('/'));
  const desiredSpec = `file:${forward(dir)}`;
  const existingDep = profilePkg.dependencies?.[pkgName];

  if (existingDep && existingDep !== desiredSpec) {
    return {
      ok: false,
      message: `profile 已有同名依赖 ${pkgName} → ${existingDep}，为避免覆盖已中止；换一个包名或先卸载旧包`,
      backup: [],
      changed: [],
    };
  }
  if (await exists(linkPath)) {
    const current = await readlink(linkPath).catch(() => null);
    if (current && resolve(current) !== dir) {
      return { ok: false, message: `${linkPath} 已存在并指向 ${current}，不是本包，已中止`, backup: [], changed: [] };
    }
  }

  const ts = stamp();
  const backup = [];
  for (const file of [profilePkgPath, patchPath]) {
    const bak = `${file}.autofit-bak-${ts}`;
    await copyFile(file, bak);
    backup.push(bak);
  }

  const rollback = async (reason) => {
    for (const bak of backup) {
      const target = bak.replace(/\.autofit-bak-[^\\/]+$/, '');
      await copyFile(bak, target).catch(() => {});
    }
    await rm(linkPath, { recursive: true, force: true }).catch(() => {});
    return { ok: false, message: reason, backup, changed: [] };
  };

  try {
    profilePkg.dependencies = profilePkg.dependencies ?? {};
    profilePkg.dependencies[pkgName] = desiredSpec;
    const bundles = Array.isArray(profilePkg.dsh?.profile?.bundles) ? profilePkg.dsh.profile.bundles : [];
    if (!bundles.includes(pkgName)) bundles.push(pkgName);
    profilePkg.dsh = profilePkg.dsh ?? {};
    profilePkg.dsh.profile = profilePkg.dsh.profile ?? {};
    profilePkg.dsh.profile.bundles = bundles;
    await writeJson(profilePkgPath, profilePkg);

    await mkdir(dirname(linkPath), { recursive: true });
    if (!(await exists(linkPath))) {
      await symlink(dir, linkPath, 'junction');
    }

    const readback = await readJson(profilePkgPath);
    const okDep = readback?.dependencies?.[pkgName] === desiredSpec;
    const okBundle = Array.isArray(readback?.dsh?.profile?.bundles) && readback.dsh.profile.bundles.includes(pkgName);
    const okLink = await exists(linkPath);
    if (!okDep || !okBundle || !okLink) {
      return rollback(`安装校验失败（dependencies=${okDep}, bundles=${okBundle}, link=${okLink}），已回滚`);
    }

    return {
      ok: true,
      message: `已安装 ${pkgName} → ${dir}；重启 DSH 后生效`,
      backup,
      changed: [profilePkgPath, linkPath],
    };
  } catch (error) {
    return rollback(`安装异常：${error?.message || error}，已回滚`);
  }
}

export { forward };
