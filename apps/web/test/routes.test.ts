import { describe, expect, it } from 'vitest';
import { deepLink } from '../src/worktree-list';
import { parseRoute, projectHref, settingsSection } from '../src/routes';

describe('routes', () => {
  it('keeps every old link working', () => {
    expect(parseRoute('')).toEqual({ page: 'projects' });
    expect(parseRoute('#/')).toEqual({ page: 'projects' });
    expect(parseRoute('#/settings')).toEqual({ page: 'settings' });
    expect(parseRoute('#/project/prj_1')).toEqual({ page: 'project', id: 'prj_1', tab: 'worktrees', worktree: null, sub: null });
    expect(parseRoute('#/project/prj_1?worktree=wt_2')).toMatchObject({ tab: 'worktrees', worktree: 'wt_2' });
  });

  it('reads tabs and their sub pages', () => {
    expect(parseRoute('#/project/prj_1/sandboxes')).toMatchObject({ tab: 'sandboxes', sub: null });
    expect(parseRoute('#/project/prj_1/sandboxes/sbx_3')).toMatchObject({ tab: 'sandboxes', sub: 'sbx_3' });
    expect(parseRoute('#/project/prj_1/settings/git')).toMatchObject({ tab: 'settings', sub: 'git' });
    expect(parseRoute('#/project/prj_1/audit')).toMatchObject({ tab: 'audit' });
  });

  it('falls back to the worktrees tab for an unknown tab', () => {
    expect(parseRoute('#/project/prj_1/nope')).toMatchObject({ tab: 'worktrees' });
  });

  it('builds links that parse back', () => {
    for (const [tab, sub] of [['worktrees'], ['sandboxes'], ['sandboxes', 'sbx_1'], ['commands'], ['audit'], ['settings', 'features']] as const) {
      expect(parseRoute(projectHref('prj_1', tab, sub))).toMatchObject({ page: 'project', id: 'prj_1', tab, sub: sub ?? null });
    }
    expect(projectHref('prj_1')).toBe('#/project/prj_1');
  });

  it('worktree deep links land on the worktrees tab', () => {
    expect(parseRoute(deepLink('prj_1', 'wt_9'))).toMatchObject({ tab: 'worktrees', worktree: 'wt_9' });
  });

  it('picks a settings section, defaulting to general', () => {
    expect(settingsSection('git')).toBe('git');
    expect(settingsSection(null)).toBe('general');
    expect(settingsSection('bogus')).toBe('general');
  });
});
