import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useStored } from './storage';
import { highlightParts } from './worktree-list';

export function Chip({ tone, children, title }: { tone: string; children: ReactNode; title?: string }) {
  return (
    <span className={`chip tone-${tone}`} title={title}>
      {children}
    </span>
  );
}

const policyLabel = { allow: 'auto', ask: 'asks', deny: 'denied' } as const;
export function PolicyChip({ decision, reason }: { decision: 'allow' | 'ask' | 'deny'; reason?: string }) {
  return (
    <Chip tone={decision === 'allow' ? 'ok' : decision === 'ask' ? 'warn' : 'bad'} title={reason}>
      {policyLabel[decision]}
    </Chip>
  );
}

export function Argv({ argv }: { argv: string[] }) {
  return (
    <code className="argv">
      {argv.map((a, i) => (
        // argv position is the identity of an argument
        <span key={i} className="arg">
          {a === '' || /\s/.test(a) ? JSON.stringify(a) : a}
        </span>
      ))}
    </code>
  );
}

export function CopyText({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="copy">
      <code>{text}</code>
      <button
        type="button"
        className="ghost small"
        onClick={() =>
          navigator.clipboard.writeText(text).then(
            () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            },
            () => {},
          )
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </span>
  );
}

/** Two-step button: first click asks, second click does it. */
export function ConfirmButton({
  label,
  confirm,
  onConfirm,
  disabled,
  tone = 'danger',
  small = false,
  onAsking,
}: {
  label: string;
  confirm: string;
  onConfirm: () => void;
  disabled?: boolean;
  tone?: 'danger' | 'secondary';
  /** Matches the other `small` buttons in a row. */
  small?: boolean;
  /** Told when the question shows and goes, so a row can hide its other actions meanwhile. */
  onAsking?: (asking: boolean) => void;
}) {
  const [asking, setAskingState] = useState(false);
  const setAsking = (next: boolean) => {
    setAskingState(next);
    onAsking?.(next);
  };
  const size = small ? ' small' : '';
  if (!asking)
    return (
      <button type="button" className={`${tone}${size}`} disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  return (
    <span className={`confirm${size}`}>
      <span>{confirm}</span>
      <button
        type="button"
        className={`${tone === 'danger' ? 'danger solid' : 'primary'}${size}`}
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        Yes, {label.toLowerCase()}
      </button>
      <button type="button" className={`ghost${size}`} onClick={() => setAsking(false)}>
        Cancel
      </button>
    </span>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return <p className="error">{error instanceof Error ? error.message : String(error)}</p>;
}

export const time = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Text with the search words marked. */
export function Highlight({ text, query }: { text: string; query: string }) {
  return (
    <>
      {highlightParts(text, query).map((p, i) =>
        // position is the identity of a part
        p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>,
      )}
    </>
  );
}

/** Copies text; `copied` is the text last copied, for a short "Copied" label. */
export function useCopy(): [string | null, (text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback((text: string) => {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(text);
        setTimeout(() => setCopied((c) => (c === text ? null : c)), 1500);
      },
      () => {},
    );
  }, []);
  return [copied, copy];
}

const OPEN_SECTION = 'hostbridge:open-section';

/** Opens a FoldSection by id and scrolls to it (used by the section bar). */
export function openSection(id: string) {
  window.dispatchEvent(new CustomEvent(OPEN_SECTION, { detail: id }));
}

/** A panel whose body folds; open/closed is remembered per viewer. */
export function FoldSection({
  id,
  title,
  meta,
  actions,
  defaultOpen = false,
  attention = false,
  children,
}: {
  id: string;
  title: string;
  meta?: ReactNode;
  actions?: ReactNode;
  defaultOpen?: boolean;
  attention?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useStored(`section:${id}`, defaultOpen);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== id) return;
      setOpen(true);
      requestAnimationFrame(() => ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    };
    window.addEventListener(OPEN_SECTION, on);
    return () => window.removeEventListener(OPEN_SECTION, on);
  }, [id, setOpen]);
  const bodyId = `section-body-${id}`;
  return (
    <section ref={ref} className={`panel fold${attention ? ' attention' : ''}`} id={`section-${id}`}>
      <div className="section-head">
        <h2>
          <button type="button" className="fold-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
            <span className="caret" aria-hidden="true">
              {open ? '▾' : '▸'}
            </span>
            {title}
          </button>
          {meta && <span className="muted small section-meta">{meta}</span>}
        </h2>
        {open && actions}
      </div>
      {open && (
        <div id={bodyId} className="fold-body">
          {children}
        </div>
      )}
    </section>
  );
}
