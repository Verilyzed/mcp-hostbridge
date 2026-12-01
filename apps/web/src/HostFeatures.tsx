import type { FeatureInfo, FeatureSettings, ProjectView, ToolApproval } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { ModeBadge } from './modes';
import { ErrorText, FoldSection } from './ui';

const APPROVAL_LABEL: Record<ToolApproval, string> = { auto: 'runs without asking', ask: 'asks you first' };

/**
 * What sandboxes may use on this Mac besides host commands: features HostBridge
 * implements itself, with your credentials. Per project: on/off, and whether
 * each agent tool asks first. Isolated sandboxes get only these.
 */
export function HostFeaturesPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const features = useQuery({ queryKey: ['features', p.id], queryFn: () => api.features(p.id) });
  const save = useMutation({ mutationFn: (s: FeatureSettings) => api.setFeatures(p.id, s), onSettled: () => qc.invalidateQueries() });
  const settings = p.features;
  const list = features.data ?? [];
  const on = list.filter((f) => f.enabled);
  const unhealthy = on.filter((f) => f.health && !f.health.ok);

  return (
    <FoldSection id="features" title="Host features" meta={features.data ? `${on.length} on` : undefined} attention={unhealthy.length > 0}>
      <p className="muted small">
        HostBridge does these on this Mac with your credentials; sandboxes only get the results, never a token. Isolated sandboxes get only these, no host
        commands. Agent calls are in the audit log.
      </p>
      {features.isLoading && <p className="muted">Loading…</p>}
      <ul className="feature-list">
        {list.map((f) => (
          <li key={f.id}>
            <FeatureRow
              feature={f}
              disabled={save.isPending}
              onEnabled={(enabled) => save.mutate({ ...settings, enabled: { ...settings.enabled, [f.id]: enabled } })}
              onApproval={(tool, approval) => save.mutate({ ...settings, approvals: { ...settings.approvals, [tool]: approval } })}
            />
          </li>
        ))}
      </ul>
      <ErrorText error={features.error ?? save.error} />
    </FoldSection>
  );
}

function FeatureRow({
  feature: f,
  disabled,
  onEnabled,
  onApproval,
}: {
  feature: FeatureInfo;
  disabled: boolean;
  onEnabled: (enabled: boolean) => void;
  onApproval: (tool: string, approval: ToolApproval) => void;
}) {
  const id = `feature-${f.id}`;
  return (
    <article className={`feature${f.enabled ? '' : ' off'}`}>
      <div className="row wrap-row feature-head">
        <label className="toggle" htmlFor={id}>
          <input id={id} type="checkbox" checked={f.enabled} disabled={disabled} onChange={(e) => onEnabled(e.target.checked)} />
          <strong>{f.name}</strong>
        </label>
        <span className="row">
          {f.modes.map((m) => (
            <ModeBadge key={m} mode={m} />
          ))}
        </span>
      </div>
      <p className="muted small">{f.description}</p>
      {f.enabled && f.health && <p className={`small ${f.health.ok ? 'ok-text' : 'error'}`}>{f.health.ok ? `✓ ${f.health.detail}` : `✗ ${f.health.detail}`}</p>}
      {f.enabled && (
        <table className="feature-tools">
          <tbody>
            {f.tools.map((t) => (
              <tr key={t.name}>
                <th scope="row">
                  <code>{t.name}</code>
                </th>
                <td>
                  <select
                    aria-label={`When the agent calls ${t.name}`}
                    value={t.approval}
                    disabled={disabled}
                    onChange={(e) => onApproval(t.name, e.target.value as ToolApproval)}
                  >
                    {(['ask', 'auto'] as const).map((a) => (
                      <option key={a} value={a}>
                        {APPROVAL_LABEL[a]}
                        {a === t.defaultApproval ? ' (default)' : ''}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </article>
  );
}
