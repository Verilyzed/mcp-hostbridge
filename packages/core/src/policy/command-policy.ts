import type { Approval, CommandSpec } from '../domain/palette';

/** A palette command after the project's overrides are applied. */
export interface EffectiveCommand {
  spec: CommandSpec;
  paletteId: string;
  paletteVersion: string;
  disabled: boolean;
  requiresOs: string[] | null;
}

export type PolicyDecision = { decision: 'allow' | 'ask' | 'deny'; reason: string };

const byApproval: Record<Approval, PolicyDecision> = {
  auto: { decision: 'allow', reason: 'runs without asking' },
  ask: { decision: 'ask', reason: 'needs your approval each time' },
  deny: { decision: 'deny', reason: 'denied by its approval policy' },
};

/**
 * The single place that decides whether a command may run in a project.
 * run_command, per-command MCP tools and (later) request_command all use it.
 */
export function decide(command: EffectiveCommand, host: { os: string }): PolicyDecision {
  if (command.disabled) return { decision: 'deny', reason: 'disabled in this project' };
  if (command.requiresOs && !command.requiresOs.includes(host.os)) {
    return { decision: 'deny', reason: `needs ${command.requiresOs.join(' or ')}, host is ${host.os}` };
  }
  return byApproval[command.spec.approval];
}
