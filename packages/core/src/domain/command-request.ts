import { z } from 'zod';
import { Approval, CommandSpec, ParamValue } from './palette';

export const CommandRequestStatus = z.enum(['pending', 'approved-once', 'approved-always', 'denied', 'expired']);
export type CommandRequestStatus = z.infer<typeof CommandRequestStatus>;

export const RiskHint = z.object({ level: z.enum(['high', 'medium']), message: z.string() });
export type RiskHint = z.infer<typeof RiskHint>;

/**
 * What the agent sends with `request_command`. The command is proposed in the
 * palette format (argv template, typed params); `approval` is never taken from
 * the agent, and neither are extra environment variables.
 */
export const CommandRequestInput = z
  .object({
    id: z.string(),
    description: z.string().min(1).max(500),
    reason: z.string().trim().min(1, 'Explain why you need this command').max(1000),
    exec: z.array(z.string()).min(1).max(100),
    params: z.record(z.string(), z.unknown()).default({}),
    cwd: z.string().max(1024).optional(),
    timeoutSec: z.number().int().min(1).max(7200).optional(),
    args: z.record(z.string(), ParamValue).default({}),
  })
  .strict();
export type CommandRequestInput = z.input<typeof CommandRequestInput>;

/** One request from the agent for a host command no palette provides. Kept as audit record. */
export const CommandRequest = z.object({
  id: z.string(),
  projectId: z.string(),
  worktreeId: z.string(),
  /** As proposed by the agent (approval forced to `ask`). */
  proposed: CommandSpec,
  /** What the user approved, possibly edited; null until decided. */
  approved: CommandSpec.nullable(),
  reason: z.string(),
  args: z.record(z.string(), ParamValue),
  /** The proposed command with this run's arguments filled in (paths as the agent gave them). */
  preview: z.array(z.string()),
  risks: z.array(RiskHint),
  status: CommandRequestStatus,
  /** The user's reason for a denial, passed to the agent. */
  decisionNote: z.string().nullable(),
  runId: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type CommandRequest = z.infer<typeof CommandRequest>;

export const CommandRequestDecision = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('deny'), reason: z.string().max(500).optional() }).strict(),
  z
    .object({
      decision: z.enum(['once', 'always']),
      /** The command as edited by the user; defaults to the proposal. */
      spec: z.unknown().optional(),
      /** Approval policy of the saved project command (only for `always`). */
      approval: Approval.optional(),
    })
    .strict(),
]);
export type CommandRequestDecision = z.infer<typeof CommandRequestDecision>;

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'osascript', 'eval', 'xargs', 'env', 'nohup']);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'php', 'deno', 'bun', 'lua', 'swift']);
const INLINE_CODE_FLAGS = new Set(['-c', '-e', '--eval', '-p', '--print', '-r']);
const PRIVILEGE = new Set(['sudo', 'su', 'doas', 'pkexec', 'launchctl', 'dscl', 'security', 'chown', 'chmod', 'csrutil', 'spctl']);
const DESTRUCTIVE = new Set(['rm', 'rmdir', 'dd', 'mkfs', 'shred', 'truncate', 'diskutil', 'srm', 'unlink', 'mv']);
const NETWORK = new Set(['curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'socat']);
const PUBLISH = [/^git$/, /^npm$|^pnpm$|^yarn$/, /^docker$|^podman$/, /^gh$/];
const PUBLISH_ARGS = new Set(['push', 'publish', 'login', 'release', 'deploy']);
const SENSITIVE_PATHS = [/^~/, /^\/(etc|usr|bin|sbin|System|Library|private|var|opt)(\/|$)/, /\/\.ssh(\/|$)/, /\/\.aws(\/|$)/, /\/\.config(\/|$)/, /\/Keychains?(\/|$)/i];

const base = (program: string) => program.split('/').pop() ?? program;

/**
 * Plain-language warnings for the review screen. Hints, not a security
 * boundary: the user decides, and argv templates never go through a shell.
 */
export function assessRisks(spec: CommandSpec): RiskHint[] {
  const risks: RiskHint[] = [];
  const add = (level: RiskHint['level'], message: string) => {
    if (!risks.some((r) => r.message === message)) risks.push({ level, message });
  };
  const program = base(spec.exec[0] ?? '');
  const args = spec.exec.slice(1);
  const programName = program.replace(/[0-9.]+$/, '') || program;

  if (PRIVILEGE.has(program)) add('high', `${program} changes privileges or system settings`);
  if (SHELLS.has(program)) add('high', `${program} runs whatever it is given: this is a shell, not a single command`);
  if (INTERPRETERS.has(program) || INTERPRETERS.has(programName)) {
    if (args.some((a) => INLINE_CODE_FLAGS.has(a))) add('high', `${program} runs inline code`);
    else add('medium', `${program} runs a script; check what the script does`);
  }
  if (DESTRUCTIVE.has(program)) add('high', `${program} can delete or overwrite files`);
  if (NETWORK.has(program)) add('medium', `${program} talks to the network`);
  if (program === 'open') add('medium', 'open starts apps, files or URLs on the Mac');
  if (PUBLISH.some((re) => re.test(program)) && args.some((a) => PUBLISH_ARGS.has(a))) {
    add('high', `${program} ${args.find((a) => PUBLISH_ARGS.has(a))} sends things outside this machine`);
  }
  if (args.some((a) => a === '-rf' || a === '-fr' || a === '--force' || a === '-f')) add('medium', 'uses a force flag');
  for (const a of spec.exec) {
    if (SENSITIVE_PATHS.some((re) => re.test(a))) add('high', `touches a path outside the project: ${a}`);
    else if (a.startsWith('/') && a !== spec.exec[0]) add('medium', `uses an absolute path: ${a}`);
    if (/(^|\/)\.\.(\/|$)/.test(a)) add('medium', `uses .. in a path: ${a}`);
  }
  if (spec.exec[0]?.startsWith('/') && !/^\/(usr\/bin|bin|usr\/sbin|sbin|opt\/homebrew\/bin|usr\/local\/bin)\//.test(spec.exec[0])) {
    add('medium', `runs a program from an unusual location: ${spec.exec[0]}`);
  }
  for (const [name, p] of Object.entries(spec.params)) {
    if (p.unconstrained) add('high', `parameter ${name} accepts any text`);
  }
  if (spec.timeoutSec > 1800) add('medium', `may run for up to ${Math.round(spec.timeoutSec / 60)} minutes`);
  return risks;
}
