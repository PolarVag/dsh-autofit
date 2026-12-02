// Conflict detection for batch imports.
// Three classes matter because they shadow three different things in DSH:
//   package  — the profile dependency / node_modules entry (overwrites an install)
//   tool     — a Host tool name (two tools with one name: one of them is unreachable)
//   sidebar  — a sidebar.panellist id (two entries addressing the same main panel)
import { slugify } from '../util.js';

/** Display names start with DSH; an already-prefixed title is not doubled. */
export function dshTitle(title, fallback = '插件') {
  const text = String(title ?? '').trim() || fallback;
  if (/^dsh(\s|-|_|$)/i.test(text)) return text.replace(/^dsh(\s|-|_)+/i, 'DSH ').trim();
  // "greeter" reads better as "DSH Greeter"; hyphenated ids are left alone because
  // title-casing them ("Dsh Quote Shot") is worse than the id itself.
  const pretty = /^[a-z][a-z0-9]*$/.test(text) ? text[0].toUpperCase() + text.slice(1) : text;
  return `DSH ${pretty}`;
}

/**
 * The names a candidate would take once rewritten. Kept in one place: the importer
 * previews them before import, and the emitted bundle must contain exactly these.
 */
export function plannedNames({ slug, kind, title, commands = [], name }) {
  const clean = slugify(slug || name || 'plugin');
  const tools = [];
  if (kind === 'cli' || kind === 'vscode-ext') {
    for (const cmd of commands) {
      if (!cmd?.id || String(cmd.id).startsWith('-')) continue;
      tools.push(('autofit_' + clean + '_' + slugify(cmd.id)).replace(/-/g, '_').slice(0, 60));
    }
  } else if (kind === 'mcp-server') {
    tools.push(('autofit_' + clean + '_call').replace(/-/g, '_').slice(0, 60));
  } else if (kind === 'skill') {
    tools.push(('skill_' + clean).replace(/-/g, '_').slice(0, 60));
  }
  return {
    slug: clean,
    targetName: `@local/dsh-${clean}`,
    panelId: clean,
    tools: [...new Set(tools)],
    title: dshTitle(title || name || clean),
  };
}

/**
 * @param {{targetName:string,panelId:string,tools:string[]}} planned
 * @param {{packages:Array<{name:string}>, toolNames:string[], sidebarIds:string[]}} dsh
 */
export function detectConflicts(planned, dsh) {
  const conflicts = [];
  const packageNames = new Set((dsh.packages ?? []).map((p) => (typeof p === 'string' ? p : p.name)));
  if (packageNames.has(planned.targetName)) {
    conflicts.push({ klass: 'package', key: planned.targetName, existing: planned.targetName });
  }
  const toolNames = new Set(dsh.toolNames ?? []);
  for (const tool of planned.tools ?? []) {
    if (toolNames.has(tool)) conflicts.push({ klass: 'tool', key: tool, existing: tool });
  }
  const sidebarIds = new Set(dsh.sidebarIds ?? []);
  if (sidebarIds.has(planned.panelId)) {
    conflicts.push({ klass: 'sidebar', key: planned.panelId, existing: planned.panelId });
  }
  return conflicts;
}

/** Appends -2, -3 … (or _2 for identifiers) until the name is free. */
export function uniqueName(name, taken, { ident = false } = {}) {
  const set = taken instanceof Set ? taken : new Set(taken ?? []);
  if (!set.has(name)) return name;
  const sep = ident ? '_' : '-';
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${name}${sep}${index}`;
    if (!set.has(candidate)) return candidate;
  }
  return `${name}${sep}${Date.now()}`;
}

/**
 * Applies one pre-import decision to one candidate's planned names.
 *  keep   — import under the planned DSH name even if it collides (overwrite risk)
 *  rename — append a suffix to the colliding name(s) only
 *  skip   — do not import this plugin
 */
export function applyDecision({ planned, conflicts, decision, taken }) {
  const names = { ...planned, tools: [...planned.tools], notes: [] };
  if (decision === 'skip') return { ...names, skipped: true, notes: ['按冲突处理选择跳过，未导入'] };
  if (decision !== 'rename' || !conflicts.length) {
    if (conflicts.length) names.notes.push('按「保留原名」导入：与现有插件同名/同 id，可能覆盖或互相遮蔽');
    return { ...names, skipped: false };
  }

  const packages = new Set(taken?.packages ?? []);
  const tools = new Set(taken?.tools ?? []);
  const sidebars = new Set(taken?.sidebars ?? []);

  if (conflicts.some((c) => c.klass === 'package')) {
    const next = uniqueName(planned.targetName, packages);
    if (next !== planned.targetName) {
      names.targetName = next;
      names.slug = next.replace(/^@[^/]+\//, '');
      names.notes.push(`包名改名为 ${next}`);
    }
    packages.add(next);
  }
  names.tools = names.tools.map((tool) => {
    const hit = conflicts.some((c) => c.klass === 'tool' && c.key === tool);
    if (!hit) {
      tools.add(tool);
      return tool;
    }
    const next = uniqueName(tool, tools, { ident: true });
    if (next !== tool) names.notes.push(`工具名改名为 ${next}`);
    tools.add(next);
    return next;
  });
  if (conflicts.some((c) => c.klass === 'sidebar')) {
    const next = uniqueName(planned.panelId, sidebars, { ident: true });
    if (next !== planned.panelId) {
      names.panelId = next;
      names.notes.push(`侧栏 id 改名为 ${next}`);
    }
    sidebars.add(next);
  }
  return { ...names, skipped: false };
}

export const CONFLICT_LABELS = {
  package: '包名',
  tool: '工具名',
  sidebar: '侧栏 id',
};
