/** Hash routes of the web UI. Pure: no React, so it can be tested. */

export const PROJECT_TABS = ['worktrees', 'sandboxes', 'commands', 'audit', 'settings'] as const;
export type ProjectTab = (typeof PROJECT_TABS)[number];

export const SETTINGS_SECTIONS = ['general', 'git', 'claude', 'features', 'file'] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export type Route =
  | { page: 'projects' }
  | { page: 'project'; id: string; tab: ProjectTab; worktree: string | null; sub: string | null }
  | { page: 'settings' };

const isTab = (s: string | undefined): s is ProjectTab => (PROJECT_TABS as readonly string[]).includes(s ?? '');

/**
 * `#/` · `#/settings` · `#/project/:id[?worktree=:wt]` (the Worktrees tab, as
 * links have always been) · `#/project/:id/<tab>[/<sub>]`.
 */
export function parseRoute(hash: string): Route {
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  const [, page, id, tab, sub] = path.split('/');
  if (page === 'project' && id) {
    return {
      page: 'project',
      id,
      tab: isTab(tab) ? tab : 'worktrees',
      worktree: new URLSearchParams(query).get('worktree'),
      sub: sub ? sub : null,
    };
  }
  if (page === 'settings') return { page: 'settings' };
  return { page: 'projects' };
}

/** The link to a project's tab; the Worktrees tab keeps the short form. */
export function projectHref(id: string, tab: ProjectTab = 'worktrees', sub?: string): string {
  const base = `#/project/${id}`;
  if (tab === 'worktrees') return base;
  return sub ? `${base}/${tab}/${sub}` : `${base}/${tab}`;
}

/** The settings section named by a route, or the first one. */
export function settingsSection(sub: string | null): SettingsSection {
  return (SETTINGS_SECTIONS as readonly string[]).includes(sub ?? '') ? (sub as SettingsSection) : 'general';
}
