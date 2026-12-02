import type { WorktreeView } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api } from './api';
import { ErrorText, time } from './ui';
import { syncSummary } from './worktree-list';

/**
 * The worktree's branch and the remote, for both modes: state, Fetch, Push and
 * its pull request. The same Git host feature the agent uses, started by the
 * user. Isolated clones live in the sandbox, so it must be running.
 */
export function GitPanel({ worktree: w, running }: { worktree: WorktreeView; running: boolean }) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries();
  const check = useMutation({ mutationFn: () => api.refreshGit(w.id), onSettled: refresh });
  const fetchIn = useMutation({ mutationFn: () => api.gitFetch(w.id), onSettled: refresh });
  const push = useMutation({ mutationFn: () => api.gitPush(w.id), onSettled: refresh });
  const isolated = w.mode === 'isolated';
  const reachable = !isolated || running;
  const git = w.sandbox?.git;
  const sync = syncSummary(git);
  const busy = check.isPending || fetchIn.isPending || push.isPending;
  // Opening the card shows fresh numbers (at most once a minute).
  const stale = !git || Date.now() - Date.parse(git.checkedAt) > 60_000;
  const { mutate: recheck } = check;
  useEffect(() => {
    if (reachable && stale) recheck();
  }, [reachable, stale, recheck]);
  const toPush = git ? (git.upstream ? git.ahead : git.unpushed) : 0;

  return (
    <section className={`git-panel mode-${w.mode}`} aria-label="Git">
      <div className="row wrap-row git-head">
        <strong>Git</strong>
        <span>{git ? sync.parts.join(' · ') : reachable ? 'Checking…' : 'Start the sandbox to see its git state'}</span>
        {git && <span className="muted small">checked {time(git.checkedAt)}</span>}
      </div>
      {git?.otherBranch && (
        <p className="muted small">
          The sandbox has <code>{git.otherBranch}</code> checked out, not <code>{w.branch}</code>. Push sends <code>{w.branch}</code>.
        </p>
      )}
      <div className="row wrap-row">
        <button type="button" className="secondary" disabled={!reachable || busy} onClick={() => fetchIn.mutate()}>
          {fetchIn.isPending ? 'Fetching…' : 'Fetch'}
        </button>
        <button type="button" className={toPush ? 'primary' : 'secondary'} disabled={!reachable || busy || !git?.head} onClick={() => push.mutate()}>
          {push.isPending ? 'Pushing…' : `Push ${w.branch}`}
        </button>
        <button type="button" className="ghost small" disabled={!reachable || busy} onClick={() => check.mutate()}>
          Refresh
        </button>
      </div>
      {fetchIn.data && (
        <p className="muted small" aria-live="polite">
          {fetchIn.data.updatedRefs ? `${fetchIn.data.updatedRefs} branch(es) or tag(s) updated from origin.` : 'Already up to date with origin.'}
          {fetchIn.data.warning && <span className="error"> {fetchIn.data.warning}</span>}
        </p>
      )}
      {push.data && (
        <p className="ok-text small" aria-live="polite">
          Pushed <code>{push.data.sha.slice(0, 10)}</code> to origin/{push.data.branch}.
          {push.data.warning && <span className="error"> {push.data.warning}</span>}
        </p>
      )}
      <ErrorText error={check.error ?? fetchIn.error ?? push.error} />
      <PullRequestLine worktreeId={w.id} />
      <p className="muted small">
        Fetch and push run on this Mac with your git credentials; {isolated ? 'the sandbox has none' : 'the sandbox never gets them'}. Push sends only{' '}
        <code>{w.branch}</code>, never forced. The agent has the same tools (<code>git_fetch</code>, <code>git_push</code>); whether its pushes ask first is set under
        Host features.
      </p>
    </section>
  );
}

const REVIEW: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', REVIEW_REQUIRED: 'review required' };

/** The branch's pull request on GitHub, if the Pull requests feature is on and one exists. */
function PullRequestLine({ worktreeId }: { worktreeId: string }) {
  const pr = useQuery({ queryKey: ['pull-request', worktreeId], queryFn: () => api.pullRequest(worktreeId), staleTime: 60_000, retry: false });
  if (pr.error) return <p className="muted small">Pull request: {pr.error instanceof Error ? pr.error.message : String(pr.error)}</p>;
  const p = pr.data?.pullRequest;
  if (!p) return null;
  const review = p.reviewDecision ? REVIEW[p.reviewDecision] ?? p.reviewDecision.toLowerCase() : null;
  return (
    <p className="row wrap-row pr-line">
      <span>Pull request</span>
      <a href={p.url} target="_blank" rel="noreferrer">
        #{p.number} {p.title}
      </a>
      <span className={`chip tone-${p.state === 'open' ? 'ok' : p.state === 'merged' ? 'muted' : 'bad'}`}>{p.draft ? 'draft' : p.state}</span>
      {review && <span className="muted small">{review}</span>}
    </p>
  );
}
