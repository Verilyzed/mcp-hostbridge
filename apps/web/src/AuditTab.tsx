import type { CommandRun, ProjectView } from '@hostbridge/core';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { useStored } from './storage';
import { Argv, Chip, ErrorText, FoldSection, time } from './ui';
import { EMPTY_RUN_FILTER, filterRuns, type RunFilter, type RunOutcome } from './worktree-list';

const decisionTone: Record<CommandRun['decision'], string> = {
  auto: 'ok',
  approved: 'ok',
  denied: 'bad',
  expired: 'bad',
  'policy-deny': 'bad',
  pending: 'warn',
  user: 'ok',
};

const outcomeLabel: Record<RunOutcome, string> = { ok: 'Succeeded', failed: 'Failed', denied: 'Denied', open: 'Running / waiting' };

export function AuditLog({ project: p }: { project: ProjectView }) {
  const runs = useQuery({ queryKey: ['runs', p.id], queryFn: () => api.runs(p.id) });
  const [filter, setFilter] = useStored<RunFilter>(`audit-filter:${p.id}`, EMPTY_RUN_FILTER);
  const all = runs.data ?? [];
  const shown = filterRuns(all, filter);
  const commandIds = [...new Set(all.map((r) => r.commandId))].sort();
  // Runs keep their branch after the worktree is deleted; offer both live and archived ones.
  const worktrees = new Map<string, string>();
  for (const r of all) worktrees.set(r.worktreeId, r.branch ?? 'Main folder');
  for (const w of p.worktrees) worktrees.set(w.id, w.branch ?? 'Main folder');
  const filtering = filter.worktreeId || filter.commandId || filter.outcome || filter.text.trim();
  return (
    <FoldSection id="audit" title="Audit log" meta={runs.data ? `last ${all.length}` : undefined}>
      {all.length === 0 && <p className="muted">No commands have run yet.</p>}
      {all.length > 0 && (
        <div className="list-tools">
          <input
            id={`audit-search-${p.id}`}
            type="search"
            className="search"
            aria-label="Search the audit log by command, arguments or branch"
            placeholder="Search command, arguments, branch"
            value={filter.text}
            onChange={(e) => setFilter((f) => ({ ...f, text: e.target.value }))}
          />
          <select id={`audit-worktree-${p.id}`} aria-label="Worktree" value={filter.worktreeId} onChange={(e) => setFilter((f) => ({ ...f, worktreeId: e.target.value }))}>
            <option value="">All worktrees</option>
            {[...worktrees].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select id={`audit-command-${p.id}`} aria-label="Command" value={filter.commandId} onChange={(e) => setFilter((f) => ({ ...f, commandId: e.target.value }))}>
            <option value="">All commands</option>
            {commandIds.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select
            id={`audit-outcome-${p.id}`}
            aria-label="Outcome"
            value={filter.outcome}
            onChange={(e) => setFilter((f) => ({ ...f, outcome: e.target.value as RunFilter['outcome'] }))}
          >
            <option value="">Any outcome</option>
            {(Object.keys(outcomeLabel) as RunOutcome[]).map((o) => (
              <option key={o} value={o}>
                {outcomeLabel[o]}
              </option>
            ))}
          </select>
        </div>
      )}
      {filtering && (
        <p className="muted small">
          {shown.length} of {all.length} shown ·{' '}
          <button type="button" className="link" onClick={() => setFilter(EMPTY_RUN_FILTER)}>
            Clear filters
          </button>
        </p>
      )}
      {shown.length > 0 && (
        <div className="table-wrap">
          <table className="audit">
            <thead>
              <tr>
                <th>When</th>
                <th>Command</th>
                <th>Decision</th>
                <th className="num">Exit</th>
                <th className="num">Time</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id}>
                  <td className="nowrap small">
                    {time(r.startedAt)}
                    {r.branch && <div className="muted small">{r.branch}</div>}
                  </td>
                  <td>
                    <details>
                      <summary>
                        <strong>{r.commandId}</strong> {r.argv.length > 0 && <Argv argv={r.argv} />}
                      </summary>
                      {r.error && <p className="error">{r.error}</p>}
                      {r.stdout && <pre>{r.stdout}</pre>}
                      {r.stderr && <pre className="stderr">{r.stderr}</pre>}
                    </details>
                  </td>
                  <td>
                    <Chip tone={decisionTone[r.decision]}>{r.decision === 'user' ? 'by you' : r.decision}</Chip>
                  </td>
                  <td className="num">{r.exitCode ?? '–'}</td>
                  <td className="num">{r.durationMs === null ? '–' : `${(r.durationMs / 1000).toFixed(1)} s`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ErrorText error={runs.error} />
    </FoldSection>
  );
}
