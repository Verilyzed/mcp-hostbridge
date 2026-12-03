import type { RunningCommand } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Argv, ErrorText, time } from './ui';

/** Background commands (flutter run, watchers) running for one worktree, with live output, their keys and Stop. */
export function RunningCommands({ projectId, worktreeId }: { projectId: string; worktreeId: string }) {
  const running = useQuery({ queryKey: ['running', projectId], queryFn: () => api.running(projectId), refetchInterval: 3_000 });
  const mine = running.data?.filter((r) => r.worktreeId === worktreeId) ?? [];
  if (mine.length === 0) return null;
  return (
    <section className="running" aria-label="Running host commands">
      {mine.map((r) => (
        <RunningCommandView key={r.runId} run={r} />
      ))}
    </section>
  );
}

const KEEP = 20_000;

function RunningCommandView({ run: r }: { run: RunningCommand }) {
  const qc = useQueryClient();
  const output = useLiveOutput(r.runId);
  const send = useMutation({ mutationFn: (key: string) => api.sendKey(r.runId, key) });
  const stop = useMutation({ mutationFn: () => api.stopRun(r.runId), onSettled: () => qc.invalidateQueries() });
  return (
    <article className="running-command">
      <header className="row wrap-row">
        <span className="pulse" aria-hidden="true" />
        <strong>{r.commandId}</strong>
        <span className="muted small">running since {time(r.startedAt)}</span>
        <span className="row grow end">
          {Object.entries(r.input).map(([key, what]) => (
            <button key={key} type="button" className="secondary small" disabled={send.isPending} title={`Sends ${key}`} onClick={() => send.mutate(key)}>
              {capitalize(what)}
            </button>
          ))}
          <button type="button" className="danger small" disabled={stop.isPending} onClick={() => stop.mutate()}>
            {stop.isPending ? 'Stopping…' : 'Stop'}
          </button>
        </span>
      </header>
      <Argv argv={r.argv} />
      <pre className="live-output" ref={output.ref} aria-live="off">
        {output.text || '…'}
      </pre>
      <ErrorText error={send.error ?? stop.error} />
    </article>
  );
}

/** Polls a run's output from the last offset and keeps the newest part, scrolled to the end. */
function useLiveOutput(runId: string) {
  const [text, setText] = useState('');
  const offset = useRef(0);
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const out = await api.runOutput(runId, offset.current);
        if (!alive) return;
        offset.current = out.offset + out.text.length;
        if (out.text) setText((t) => (t + out.text).slice(-KEEP));
      } catch {
        /* finished or daemon restarting: the list refresh removes it */
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 1000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [runId]);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  return { text, ref };
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
