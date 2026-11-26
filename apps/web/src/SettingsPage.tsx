import type { ClaudeLoginKind } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from './api';
import { Chip, ConfirmButton, ErrorText, time } from './ui';

export function SettingsPage() {
  return (
    <div className="stack">
      <section>
        <h1>Settings</h1>
      </section>
      <ClaudeLoginPanel />
    </div>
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
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (secret.trim()) save.mutate();
        }}
      >
        <label htmlFor="claude-secret">{status?.configured ? 'Replace with a new token or key' : 'Token or API key'}</label>
        <p className="muted small">
          With a Claude subscription, run <code>claude setup-token</code> in a terminal on this Mac and paste the token
          it prints. With an Anthropic Console account, paste an API key.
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
