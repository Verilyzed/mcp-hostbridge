import { type ReactNode, useState } from 'react';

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
}: {
  label: string;
  confirm: string;
  onConfirm: () => void;
  disabled?: boolean;
  tone?: 'danger' | 'secondary';
}) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button type="button" className={tone} disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  return (
    <span className="confirm">
      <span>{confirm}</span>
      <button
        type="button"
        className={tone === 'danger' ? 'danger solid' : 'primary'}
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        Yes, {label.toLowerCase()}
      </button>
      <button type="button" className="ghost" onClick={() => setAsking(false)}>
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
