import type { GitAuth, GitAuthCheck, ProjectView, WorkspaceMode } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from './api';
import { HostFeaturesPanel } from './HostFeatures';
import { MODES } from './modes';
import { projectHref, SETTINGS_SECTIONS, type SettingsSection, settingsSection } from './routes';
import { ConfirmButton, ErrorText, FlatSections, FoldSection } from './ui';

const SECTION_LABEL: Record<SettingsSection, string> = {
  general: 'General',
  git: 'Git login',
  claude: 'Claude login',
  features: 'Host features',
  file: 'Project file',
};

/** One project's settings: a section at a time, each with its own link. */
export function ProjectSettings({ project: p, sub }: { project: ProjectView; sub: string | null }) {
  const section = settingsSection(sub);
  return (
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="Project settings">
        {SETTINGS_SECTIONS.map((s) => (
          <a key={s} href={projectHref(p.id, 'settings', s)} aria-current={s === section ? 'page' : undefined}>
            {SECTION_LABEL[s]}
            {s === 'file' && p.configDrift !== 'none' && <span className="count hot-count"> !</span>}
          </a>
        ))}
      </nav>
      <div className="stack settings-body">
        <FlatSections>
          {section === 'general' && <GeneralPanel project={p} />}
          {section === 'git' && <GitAuthPanel project={p} />}
          {section === 'claude' && <ClaudeLoginPanel project={p} />}
          {section === 'features' && <HostFeaturesPanel project={p} />}
          {section === 'file' && <ProjectFilePanel project={p} />}
        </FlatSections>
      </div>
    </div>
  );
}

function GeneralPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const setMode = useMutation({ mutationFn: (m: WorkspaceMode) => api.setDefaultMode(p.id, m), onSettled: () => qc.invalidateQueries() });
  const remove = useMutation({
    mutationFn: () => api.removeProject(p.id),
    onSuccess: () => {
      qc.invalidateQueries();
      location.hash = '#/';
    },
  });
  const busy = p.worktrees.some((w) => w.state === 'creating' || w.state === 'deleting');
  return (
    <>
      <section className="panel">
        <div className="section-head">
          <h2>General</h2>
        </div>
        <dl className="facts">
          <dt>Name</dt>
          <dd>{p.name}</dd>
          <dt>Folder</dt>
          <dd>
            <code>{p.hostPath}</code>
          </dd>
        </dl>
        <h3>Default mode for new worktrees</h3>
        <div className="row">
          {(['mounted', 'isolated'] as const).map((m) => (
            <label key={m} className="toggle" title={MODES[m].hint}>
              <input type="radio" name={`default-mode-${p.id}`} checked={p.defaultMode === m} disabled={setMode.isPending} onChange={() => setMode.mutate(m)} />
              {MODES[m].label}
            </label>
          ))}
        </div>
        <p className="muted small">Each worktree can still choose its own mode when it is created; it keeps that mode for life.</p>
        <ErrorText error={setMode.error} />
      </section>
      <section className="panel danger">
        <div className="section-head">
          <h2>Remove project</h2>
        </div>
        <p className="muted small">Deletes this project's sandboxes and its HostBridge data. The folder on this Mac stays.</p>
        <ConfirmButton
          label="Remove project"
          confirm="Delete the sandboxes? The folder stays."
          disabled={busy || remove.isPending}
          onConfirm={() => remove.mutate()}
        />
        {busy && <p className="muted small">Wait until no worktree is being created or deleted.</p>}
        <ErrorText error={remove.error} />
      </section>
    </>
  );
}

/** The accepted `.hostbridge/project.json` and, while it differs on disk, the review. */
function ProjectFilePanel({ project: p }: { project: ProjectView }) {
  if (p.configDrift !== 'none') return <ConfigReview project={p} />;
  return (
    <section className="panel">
      <div className="section-head">
        <h2>Project file</h2>
      </div>
      <p className="muted">
        <code>.hostbridge/project.json</code> in the project folder matches the version you accepted
        {p.configHash ? <> (<code>{p.configHash.slice(0, 12)}</code>)</> : ' (there is no file yet)'}.
      </p>
      <p className="muted small">
        It holds this project's palettes and command overrides and is shared with the team through git. If it changes on disk, HostBridge keeps using the
        accepted version and shows the change here for review.
      </p>
    </section>
  );
}

export function ConfigReview({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const review = useQuery({ queryKey: ['config', p.id], queryFn: () => api.config(p.id) });
  const done = () => qc.invalidateQueries();
  const accept = useMutation({ mutationFn: (hash: string | null) => api.acceptConfig(p.id, hash), onSettled: done });
  const revert = useMutation({ mutationFn: () => api.revertConfig(p.id), onSettled: done });
  const r = review.data;
  return (
    <section className="panel attention">
      <h2>.hostbridge/project.json changed on disk</h2>
      <p>
        HostBridge keeps using the version you accepted. The change may come from git (a teammate) or from the agent,
        which can write to this folder. Review it before accepting.
      </p>
      {r?.unsafeReason && <p className="error">{r.unsafeReason}. Fix the folder by hand; HostBridge will not follow links.</p>}
      {r && !r.unsafeReason && (
        <>
          {r.drift === 'deleted' && <p>The file was deleted. Accepting removes all palettes and overrides.</p>}
          {r.issues.length > 0 && (
            <ul className="error">
              {r.issues.map((i) => (
                <li key={i.path + i.message}>
                  {i.path || 'file'}: {i.message}
                </li>
              ))}
            </ul>
          )}
          {(r.paletteChanges.added.length > 0 || r.paletteChanges.removed.length > 0) && (
            <ul>
              {r.paletteChanges.added.map((x) => (
                <li key={`a${x.id}${x.version}`}>
                  Adds palette <code>{x.id}@{x.version}</code> <span className="muted small">from {x.source}</span>
                  {r.paletteChanges.unavailable
                    .filter((u) => u.ref.id === x.id && u.ref.version === x.version)
                    .map((u) => (
                      <span key={u.reason} className="error">
                        {' '}
                        ({u.reason})
                      </span>
                    ))}
                </li>
              ))}
              {r.paletteChanges.removed.map((x) => (
                <li key={`r${x.id}${x.version}`}>
                  Removes palette <code>{x.id}@{x.version}</code>
                </li>
              ))}
            </ul>
          )}
          <div className="diff">
            <div>
              <h3>Accepted</h3>
              <pre>{JSON.stringify(r.accepted, null, 2)}</pre>
            </div>
            <div>
              <h3>On disk</h3>
              <pre>{r.proposedText ?? '(deleted)'}</pre>
            </div>
          </div>
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={r.issues.length > 0 || accept.isPending}
              onClick={() => accept.mutate(r.proposedHash)}
            >
              Accept the file on disk
            </button>
            <button type="button" className="secondary" disabled={revert.isPending} onClick={() => revert.mutate()}>
              Restore the accepted version
            </button>
          </div>
        </>
      )}
      <ErrorText error={review.error ?? accept.error ?? revert.error} />
    </section>
  );
}

const gitAuthLabel = (a: GitAuth) => (a.kind === 'ssh' ? `ssh key ${a.keyPath}` : a.kind === 'gh' ? `gh account ${a.account}` : 'default');

/** Which login the host uses for this project's git remote and pull requests. */
function GitAuthPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const saved = p.gitAuth;
  const [kind, setKind] = useState<GitAuth['kind']>(saved.kind);
  const [keyPath, setKeyPath] = useState(saved.kind === 'ssh' ? saved.keyPath : '~/.ssh/');
  const [account, setAccount] = useState(saved.kind === 'gh' ? saved.account : '');
  const [check, setCheck] = useState<GitAuthCheck | null>(null);
  const draft: GitAuth = kind === 'ssh' ? { kind, keyPath } : kind === 'gh' ? { kind, account } : { kind: 'default' };
  const save = useMutation({
    mutationFn: () => api.setGitAuth(p.id, draft),
    onSuccess: () => setCheck(null),
    onSettled: () => qc.invalidateQueries(),
  });
  const test = useMutation({ mutationFn: () => api.testGitAuth(p.id), onSuccess: setCheck });
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  return (
    <FoldSection id="git-auth" title="Git login" meta={gitAuthLabel(saved)}>
      <p className="muted small">
        What this Mac uses to fetch, push and open pull requests for this project. The sandbox never sees it, and a repository cannot set it for itself.
      </p>
      <div className="row">
        <label>
          <input type="radio" name={`git-auth-${p.id}`} checked={kind === 'default'} onChange={() => setKind('default')} /> Default (your git, ssh and gh setup)
        </label>
        <label>
          <input type="radio" name={`git-auth-${p.id}`} checked={kind === 'ssh'} onChange={() => setKind('ssh')} /> SSH key
        </label>
        <label>
          <input type="radio" name={`git-auth-${p.id}`} checked={kind === 'gh'} onChange={() => setKind('gh')} /> GitHub CLI account
        </label>
      </div>
      {kind === 'ssh' && (
        <p>
          <input
            aria-label="SSH private key path"
            value={keyPath}
            onChange={(e) => setKeyPath(e.target.value)}
            placeholder="~/.ssh/id_ed25519_work"
            size={44}
          />
          <span className="muted small"> Only this key is offered for ssh remotes. A key loaded in ssh-agent works; there is no passphrase prompt.</span>
        </p>
      )}
      {kind === 'gh' && (
        <p>
          <input aria-label="GitHub account" value={account} onChange={(e) => setAccount(e.target.value)} placeholder="github user name" size={24} />
          <span className="muted small"> Used for https remotes and pull requests; log in first with gh auth login. ssh remotes keep using ssh.</span>
        </p>
      )}
      <p>
        <button disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
          Save
        </button>{' '}
        <button disabled={dirty || test.isPending} onClick={() => test.mutate()}>
          Test connection
        </button>
        {check && <span className={check.ok ? 'ok' : 'bad'}> {check.detail}</span>}
      </p>
      <ErrorText error={save.error ?? test.error} />
    </FoldSection>
  );
}

function ClaudeLoginPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const login = useQuery({ queryKey: ['claude-login'], queryFn: api.claudeLogin });
  const set = useMutation({ mutationFn: (shared: boolean) => api.setSharedLogin(p.id, shared), onSettled: () => qc.invalidateQueries() });
  return (
    <FoldSection id="login" title="Claude login" meta={p.sharedClaudeLogin ? 'shared login' : 'own login per sandbox'}>
      <label className="toggle" htmlFor="shared-login">
        <input
          id="shared-login"
          type="checkbox"
          checked={p.sharedClaudeLogin}
          disabled={set.isPending}
          onChange={(e) => set.mutate(e.target.checked)}
        />
        Sandboxes of this project start Claude with the shared login
      </label>
      <p className="muted small">
        {!login.data?.configured
          ? 'No shared login is saved yet; set one under Settings.'
          : p.sharedClaudeLogin
            ? 'Turn this off to log in separately inside each sandbox of this project (takes effect on the next Claude start).'
            : 'Each sandbox asks for its own login when Claude starts.'}{' '}
        <a href="#/settings">Settings</a>
      </p>
      <ErrorText error={set.error} />
    </FoldSection>
  );
}

