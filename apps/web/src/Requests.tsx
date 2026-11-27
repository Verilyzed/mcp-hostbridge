import type { CommandRequest, CommandSpec } from '@hostbridge/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from './api';
import { Argv, Chip, ErrorText, time } from './ui';

const STATUS_LABEL: Record<CommandRequest['status'], { text: string; tone: string }> = {
  pending: { text: 'waiting', tone: 'warn' },
  'approved-once': { text: 'ran once', tone: 'ok' },
  'approved-always': { text: 'added to project', tone: 'ok' },
  denied: { text: 'denied', tone: 'bad' },
  expired: { text: 'expired', tone: 'muted' },
};

export function RequestStatus({ status }: { status: CommandRequest['status'] }) {
  const s = STATUS_LABEL[status];
  return <Chip tone={s.tone}>{s.text}</Chip>;
}

/** A command the agent asked for: review, optionally edit, then run once, keep, or deny. */
export function RequestRow({ request: r, projectName }: { request: CommandRequest; projectName: string }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [specText, setSpecText] = useState(() => JSON.stringify(withoutApproval(r.proposed), null, 2));
  const [specError, setSpecError] = useState<string | null>(null);
  const [keepApproval, setKeepApproval] = useState<'ask' | 'auto'>('ask');
  const [reason, setReason] = useState('');
  const decide = useMutation({
    mutationFn: (body: Parameters<typeof api.decideRequest>[1]) => api.decideRequest(r.id, body),
    onSettled: () => qc.invalidateQueries(),
  });

  const edited = (): unknown | undefined => {
    if (!editing) return undefined;
    try {
      setSpecError(null);
      return JSON.parse(specText);
    } catch (e) {
      setSpecError(`Not valid JSON: ${(e as Error).message}`);
      return null;
    }
  };
  const approve = (decision: 'once' | 'always') => {
    const spec = edited();
    if (spec === null) return;
    decide.mutate({ decision, ...(spec !== undefined ? { spec } : {}), ...(decision === 'always' ? { approval: keepApproval } : {}) });
  };
  const high = r.risks.filter((x) => x.level === 'high');

  return (
    <article className="approval request">
      <div className="approval-head">
        <Chip tone="warn">new command</Chip>
        <strong>{r.proposed.id}</strong>
        <span className="muted">
          {projectName} · {r.proposed.description}
        </span>
        <span className="muted small">expires {time(r.expiresAt)}</span>
      </div>
      <blockquote className="reason">
        <span className="muted small">Claude's reason</span>
        <p>{r.reason}</p>
      </blockquote>
      <div>
        <span className="muted small">This run</span>
        <Argv argv={r.preview} />
      </div>
      {r.risks.length > 0 && (
        <ul className="risks" aria-label="Risk hints">
          {r.risks.map((x) => (
            <li key={x.message} className={x.level === 'high' ? 'risk-high' : 'risk-medium'}>
              <span aria-hidden="true">{x.level === 'high' ? '⚠' : '•'}</span> {x.message}
            </li>
          ))}
        </ul>
      )}
      {r.risks.length === 0 && <p className="muted small">No risk hints for this command. Still check what it does.</p>}
      <details
        open={editing}
        onToggle={(e) => setEditing((e.target as HTMLDetailsElement).open)}
      >
        <summary>Template{Object.keys(r.proposed.params).length ? ' and parameters' : ''} · edit before approving</summary>
        <textarea
          aria-label="Command template (JSON)"
          rows={Math.min(18, specText.split('\n').length + 1)}
          value={specText}
          onChange={(e) => setSpecText(e.target.value)}
          spellCheck={false}
        />
        <p className="muted small">
          Palette format. Approving checks it again; Claude's arguments must still fit, or it gets an error and can ask
          again.
        </p>
        {specError && <p className="error">{specError}</p>}
      </details>
      <div className="row wrap-row">
        <button type="button" className="primary" disabled={decide.isPending} onClick={() => approve('once')}>
          Run once
        </button>
        <span className="row">
          <button type="button" className="secondary" disabled={decide.isPending} onClick={() => approve('always')}>
            Run and keep
          </button>
          <select
            aria-label="Approval for the kept command"
            value={keepApproval}
            onChange={(e) => setKeepApproval(e.target.value as 'ask' | 'auto')}
            disabled={decide.isPending}
          >
            <option value="ask">ask every time</option>
            <option value="auto" disabled={high.length > 0}>
              run without asking
            </option>
          </select>
        </span>
        <input
          aria-label="Reason for denying (optional, sent to the agent)"
          placeholder="Reason for denying (optional, sent to the agent)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <button
          type="button"
          className="danger"
          disabled={decide.isPending}
          onClick={() => decide.mutate({ decision: 'deny', ...(reason.trim() ? { reason: reason.trim() } : {}) })}
        >
          Deny
        </button>
      </div>
      <p className="muted small">
        <em>Run and keep</em> saves it to <code>.hostbridge/project.json</code> as a project command.
      </p>
      <ErrorText error={decide.error} />
    </article>
  );
}

function withoutApproval(spec: CommandSpec): Omit<CommandSpec, 'approval'> {
  const { approval: _approval, ...rest } = spec;
  return rest;
}
