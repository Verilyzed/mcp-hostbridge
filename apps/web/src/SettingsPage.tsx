import type { ClaudeLoginKind } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from './api';
import { MarketplacesPanel } from './Marketplaces';
import { LONG_RUN_MS, NOTIFY_KEY, notificationsSupported } from './notify';
import { useStored } from './storage';
import { Chip, ConfirmButton, ErrorText, time } from './ui';

export function SettingsPage() {
  return (
    <div className="stack">
      <section>
        <h1>Settings</h1>
      </section>
      <ClaudeLoginPanel />
      <ClaudeModelPanel />
      <MarketplacesPanel />
      <NotificationsPanel />
    </div>
  );
}

/** Claude Code's model aliases; anything else is entered as a full model id. */
const MODEL_CHOICES: { value: string; label: string }[] = [
  { value: '', label: 'Claude Code’s default' },
  { value: 'opus', label: 'Opus (opus)' },
  { value: 'sonnet', label: 'Sonnet (sonnet)' },
  { value: 'haiku', label: 'Haiku (haiku)' },
  { value: 'opusplan', label: 'Opus for planning, Sonnet otherwise (opusplan)' },
];
const OTHER = 'other';

function ClaudeModelPanel() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['claude-settings'], queryFn: api.claudeSettings });
  const save = useMutation({ mutationFn: (model: string | null) => api.setClaudeSettings({ model }), onSettled: () => qc.invalidateQueries({ queryKey: ['claude-settings'] }) });
  const current = settings.data?.model ?? null;
  const known = current === null || MODEL_CHOICES.some((c) => c.value === current);
  const [choice, setChoice] = useState<string | null>(null);
  const [custom, setCustom] = useState('');
  const selected = choice ?? (known ? current ?? '' : OTHER);
  useEffect(() => {
    if (current && !MODEL_CHOICES.some((c) => c.value === current)) setCustom(current);
  }, [current]);
  return (
    <section className="panel">
      <h2>Claude model</h2>
      <p className="muted">
        The model <code>claude</code> starts with in every sandbox. It applies the next time Claude starts; <code>/model</code> in a session and{' '}
        <code>--model</code> still switch.
      </p>
      <form
        className="row wrap-row"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(selected === OTHER ? custom.trim() || null : selected || null, { onSuccess: () => setChoice(null) });
        }}
      >
        <select id="claude-model" aria-label="Default Claude model" value={selected} disabled={settings.isLoading} onChange={(e) => setChoice(e.target.value)}>
          {MODEL_CHOICES.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
          <option value={OTHER}>Another model id…</option>
        </select>
        {selected === OTHER && (
          <input
            id="claude-model-id"
            aria-label="Model id"
            className="grow"
            placeholder="e.g. claude-opus-5-5 or sonnet[1m]"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            spellCheck={false}
          />
        )}
        <button type="submit" className="secondary" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
        {save.isSuccess && choice === null && <span className="ok-text small">Saved</span>}
      </form>
      <ErrorText error={settings.error ?? save.error} />
    </section>
  );
}

function NotificationsPanel() {
  const supported = notificationsSupported();
  const [on, setOn] = useStored(NOTIFY_KEY, false);
  const [permission, setPermission] = useState(supported ? Notification.permission : 'denied');
  const enable = async (next: boolean) => {
    if (next && supported && Notification.permission === 'default') {
      setPermission(await Notification.requestPermission());
    }
    setOn(next);
  };
  return (
    <section className="panel">
      <h2>Notifications</h2>
      <label className="toggle" htmlFor="notify-toggle">
        <input id="notify-toggle" type="checkbox" checked={on && permission === 'granted'} disabled={!supported || permission === 'denied'} onChange={(e) => void enable(e.target.checked)} />
        Notify me in this browser when a command waits for approval, Claude asks for a new command, or a host command that ran longer
        than {LONG_RUN_MS / 1000} seconds has finished
      </label>
      <p className="muted small">
        {!supported
          ? 'This browser does not support notifications.'
          : permission === 'denied'
            ? 'Notifications are blocked for this page. Allow them in the browser’s site settings, then come back.'
            : 'Only while a HostBridge tab is open and not in front. Clicking one opens the worktree. The page title also shows how many are waiting.'}
      </p>
    </section>
  );
}

const KIND_LABEL: Record<ClaudeLoginKind, string> = { oauth: 'Claude subscription token', apiKey: 'Anthropic API key' };

function ClaudeLoginPanel() {
  const qc = useQueryClient();
  const login = useQuery({ queryKey: ['claude-login'], queryFn: api.claudeLogin });
  const [secret, setSecret] = useState('');
  const [kind, setKind] = useState<'auto' | ClaudeLoginKind>('auto');
  const save = useMutation({
    mutationFn: () => api.setClaudeLogin({ secret: secret.trim(), ...(kind === 'auto' ? {} : { kind }) }),
    onSuccess: () => {
      setSecret('');
      setKind('auto');
      qc.invalidateQueries({ queryKey: ['claude-login'] });
    },
  });
  const clear = useMutation({
    mutationFn: api.clearClaudeLogin,
    onSettled: () => qc.invalidateQueries({ queryKey: ['claude-login'] }),
  });
  const status = login.data;

  return (
    <section className="panel" aria-labelledby="claude-login-title">
      <div className="section-head">
        <h2 id="claude-login-title">Claude login</h2>
        {status && (
          <Chip tone={status.configured ? 'ok' : 'muted'}>{status.configured ? 'signed in' : 'not set'}</Chip>
        )}
      </div>
      <p className="muted">
        Sign in once here and every sandbox starts <code>claude</code> already logged in. The login is kept in the macOS
        Keychain and handed to a sandbox over its own HostBridge link when Claude starts; it is never written into the
        VM.
      </p>
      {status?.configured && status.kind && (
        <dl className="facts">
          <dt>Type</dt>
          <dd>{KIND_LABEL[status.kind]}</dd>
          <dt>Ends in</dt>
          <dd>
            <code>…{status.hint}</code>
          </dd>
          <dt>Saved</dt>
          <dd>{status.setAt ? time(status.setAt) : '–'}</dd>
        </dl>
      )}
      <SignInButton configured={!!status?.configured} />
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (secret.trim()) save.mutate();
        }}
      >
        <label htmlFor="claude-secret">Or paste a token or API key</label>
        <p className="muted small">
          A token from <code>claude setup-token</code> (run in a terminal on this Mac), or an Anthropic Console API key.
        </p>
        <div className="row wrap-row">
          <input
            id="claude-secret"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="sk-ant-…"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          <select aria-label="Type" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="auto">Detect type</option>
            <option value="oauth">{KIND_LABEL.oauth}</option>
            <option value="apiKey">{KIND_LABEL.apiKey}</option>
          </select>
          <button type="submit" className="primary" disabled={!secret.trim() || save.isPending}>
            Save
          </button>
        </div>
      </form>
      {status?.configured && (
        <div className="row wrap-row">
          <ConfirmButton
            label="Sign out"
            confirm="Remove the login? Sandboxes ask for a login on their next Claude start."
            onConfirm={() => clear.mutate()}
          />
        </div>
      )}
      <p className="muted small">
        The agent inside a sandbox can read this login while Claude runs. If you suspect it leaked, sign out here and
        revoke the token (a new <code>claude setup-token</code>) or the key in the Anthropic Console.
      </p>
      <ErrorText error={login.error ?? save.error ?? clear.error} />
    </section>
  );
}

/** Runs `claude setup-token` on the Mac; the browser opens and the token is saved without copying it. */
function SignInButton({ configured }: { configured: boolean }) {
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const flow = useQuery({
    queryKey: ['sign-in'],
    queryFn: api.signInStatus,
    refetchInterval: (q) => (q.state.data?.state === 'running' ? 1000 : false),
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['sign-in'] });
    qc.invalidateQueries({ queryKey: ['claude-login'] });
  };
  const start = useMutation({ mutationFn: api.startSignIn, onSettled: refresh });
  const cancel = useMutation({ mutationFn: api.cancelSignIn, onSettled: refresh });
  const submit = useMutation({ mutationFn: () => api.submitSignInCode(code), onSuccess: () => setCode(''), onSettled: refresh });
  const s = flow.data;
  const running = s?.state === 'running';
  const finished = s?.state === 'done' ? s.startedAt : null;
  useEffect(() => {
    if (finished) qc.invalidateQueries({ queryKey: ['claude-login'] });
  }, [finished, qc]);

  return (
    <div className="form">
      <div className="row wrap-row">
        <button type="button" className="primary" disabled={running || start.isPending} onClick={() => start.mutate()}>
          {configured ? 'Sign in again with Claude subscription' : 'Sign in with Claude subscription'}
        </button>
        {running && (
          <button type="button" className="ghost" onClick={() => cancel.mutate()}>
            Cancel
          </button>
        )}
      </div>
      {running && (
        <p className="muted small" aria-live="polite">
          Waiting for the sign-in in your browser…
          {s?.url && (
            <>
              {' '}
              If no browser window opened,{' '}
              <a href={s.url} target="_blank" rel="noreferrer noopener">
                open the sign-in page
              </a>
              .
            </>
          )}
        </p>
      )}
      {running && s?.needsCode && (
        <form
          className="row wrap-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (code.trim()) submit.mutate();
          }}
        >
          <input
            aria-label="Code from the sign-in page"
            placeholder="Paste the code from the sign-in page"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <button type="submit" className="secondary" disabled={!code.trim() || submit.isPending}>
            Continue
          </button>
        </form>
      )}
      {s?.state === 'done' && <p className="ok-text small">Signed in. Sandboxes use this login from their next Claude start.</p>}
      {s?.state === 'failed' && s.error && <p className="error">{s.error}</p>}
      {running && s?.error && <p className="error">{s.error}</p>}
      <ErrorText error={flow.error ?? start.error ?? submit.error ?? cancel.error} />
    </div>
  );
}
