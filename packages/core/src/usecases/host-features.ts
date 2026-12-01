import { z } from 'zod';
import type { CommandRun } from '../domain/audit';
import { errors, type DomainError } from '../domain/errors';
import { type FeatureInfo, FeatureSettings, featurePaletteId, NO_FEATURE_SETTINGS, type ToolApproval } from '../domain/host-feature';
import type { Project } from '../domain/project';
import { err, ok, type Result } from '../domain/result';
import type { GitState } from '../domain/sandbox';
import { workspaceGit } from '../features/git/workspace-git';
import type { AnyFeatureTool, FeatureScope, HostFeature } from '../features/host-feature';
import { pullRequestOf } from '../features/pull-requests/pull-requests-feature';
import { createHostFeatures } from '../features/registry';
import type { PullRequest } from '../ports/pull-requests';
import type { CoreDeps } from './deps';
import { type AgentContext, createRunEngine, DecisionGate } from './run-engine';
import { toDomainError } from './shared';

/** Runs one job per key at a time, in call order (git operations on one worktree must not interleave). */
class SerialQueue {
  readonly #tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const next = (this.#tails.get(key) ?? Promise.resolve()).then(job, job);
    const tail = next.catch(() => {});
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return next;
  }
}

interface ToolEntry {
  feature: HostFeature;
  tool: AnyFeatureTool;
}

export interface AgentToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * The host feature runner: which tools a worktree gets, and the one path every
 * call takes (enabled? right mode? valid input? approval, audit row, one git
 * operation per worktree at a time). Features only implement their tools.
 */
export function hostFeatureUseCases(deps: CoreDeps, gate: DecisionGate = new DecisionGate(), features: HostFeature[] = createHostFeatures(deps)) {
  const engine = createRunEngine(deps);
  const now = engine.now;
  const queue = new SerialQueue();
  const all: ToolEntry[] = features.flatMap((feature) => feature.tools.map((tool) => ({ feature, tool })));

  const settingsOf = (p: Project) => p.features ?? NO_FEATURE_SETTINGS;
  const isEnabled = (p: Project, f: HostFeature) => settingsOf(p).enabled[f.id] ?? f.enabledByDefault;
  const approvalOf = (p: Project, t: AnyFeatureTool): ToolApproval => settingsOf(p).approvals[t.name] ?? t.defaultApproval;

  /** Tools this worktree may call: feature on, mode served, tool applies. */
  const toolsFor = ({ project, worktree }: Pick<FeatureScope, 'project' | 'worktree'>) =>
    all.filter(({ feature, tool }) => isEnabled(project, feature) && feature.modes.includes(worktree.mode) && tool.appliesTo(worktree));

  /** Why a tool is not offered here, as the error the caller sees. */
  function notOffered(scope: FeatureScope, name: string): DomainError {
    const entry = all.find((e) => e.tool.name === name);
    if (!entry) return errors.commandNotAllowed(name, 'no such tool');
    const { feature } = entry;
    if (!isEnabled(scope.project, feature)) return errors.featureUnavailable(feature.id, `${feature.name} is turned off for this project`);
    if (!feature.modes.includes(scope.worktree.mode)) {
      return errors.featureUnavailable(feature.id, `${feature.name} is not available in ${scope.worktree.mode} worktrees`);
    }
    return errors.invalidArguments([{ path: 'tool', message: `${name} does not apply to this worktree (the main folder has no branch of its own)` }]);
  }

  async function loadScope(worktreeId: string, projectId?: string): Promise<Result<FeatureScope, DomainError>> {
    const worktree = await deps.worktrees.get(worktreeId);
    if (!worktree || (projectId && worktree.projectId !== projectId)) return err(errors.worktreeNotFound(worktreeId));
    if (worktree.state !== 'ready') return err(errors.worktreeBusy(worktreeId, worktree.state));
    const project = await deps.projects.get(worktree.projectId);
    if (!project) return err(errors.projectNotFound(worktree.projectId));
    return ok({ project, worktree, sandbox: await deps.sandboxes.getByWorktree(worktreeId) });
  }

  function auditRow(scope: FeatureScope, entry: ToolEntry, argv: string[], agent: boolean): CommandRun {
    return {
      id: deps.ids.next('run'),
      projectId: scope.project.id,
      worktreeId: scope.worktree.id,
      branch: scope.worktree.branch,
      commandId: entry.tool.name,
      paletteId: featurePaletteId(entry.feature.id),
      paletteVersion: '1',
      args: {},
      argv,
      cwd: scope.project.hostPath,
      decision: agent ? 'pending' : 'user',
      status: 'awaiting-approval',
      exitCode: null,
      stdout: '',
      stderr: '',
      truncated: false,
      error: null,
      startedAt: now(),
      finishedAt: null,
      durationMs: null,
    };
  }

  /** Runs the tool as the started run and records how it ended. */
  async function execute(run: CommandRun, entry: ToolEntry, scope: FeatureScope, input: unknown): Promise<Result<unknown, DomainError>> {
    const started = deps.clock.now().getTime();
    const running: CommandRun = { ...run, status: 'running', startedAt: now() };
    await deps.runs.save(running);
    deps.events.publish({ type: 'CommandRunStarted', at: running.startedAt, projectId: run.projectId, runId: run.id, commandId: run.commandId });
    let result: Result<unknown, DomainError>;
    try {
      result = await entry.tool.run(scope, input);
    } catch (e) {
      result = err(toDomainError(entry.tool.name, e));
    }
    await engine.finishRun(running, {
      status: 'finished',
      exitCode: result.ok ? 0 : 1,
      stdout: result.ok ? entry.tool.report(result.value) : '',
      stderr: result.ok ? '' : result.error.message,
      finishedAt: now(),
      durationMs: deps.clock.now().getTime() - started,
    });
    return result;
  }

  async function call(worktreeId: string, name: string, raw: unknown, agent: AgentContext | null): Promise<Result<unknown, DomainError>> {
    const loaded = await loadScope(worktreeId, agent?.projectId);
    if (!loaded.ok) return loaded;
    const scope = loaded.value;
    const entry = toolsFor(scope).find((e) => e.tool.name === name);
    if (!entry) return err(notOffered(scope, name));
    const parsed = entry.tool.input.safeParse(raw ?? {});
    if (!parsed.success) {
      return err(errors.invalidArguments(parsed.error.issues.map((i) => ({ path: i.path.join('.') || name, message: i.message }))));
    }
    const { argv, summary } = await entry.tool.describe(scope, parsed.data);
    let run = auditRow(scope, entry, argv, agent !== null);
    await deps.runs.save(run);
    if (agent && approvalOf(scope.project, entry.tool) === 'ask') {
      const approved = await engine.askUser(gate, run, summary);
      if (!approved.ok) return approved;
      run = approved.value;
    } else if (agent) run = { ...run, decision: 'auto' };
    return queue.run(worktreeId, () => execute(run, entry, scope, parsed.data));
  }

  return {
    /** MCP tool list additions for a sandbox (follows the project's settings and the worktree's mode). */
    async listAgentFeatureTools(ctx: AgentContext): Promise<AgentToolInfo[]> {
      const worktree = await deps.worktrees.get(ctx.worktreeId);
      const project = await deps.projects.get(ctx.projectId);
      if (!worktree || !project || worktree.projectId !== project.id) return [];
      return toolsFor({ project, worktree }).map(({ tool }) => {
        const { $schema: _, ...schema } = z.toJSONSchema(tool.input, { io: 'input' }) as Record<string, unknown>;
        return { name: tool.name, description: tool.description, inputSchema: schema };
      });
    },

    isFeatureTool: (name: string) => all.some((e) => e.tool.name === name),

    /** From the agent: approval as the project says. */
    callFeatureTool: (ctx: AgentContext, name: string, input: unknown) => call(ctx.worktreeId, name, input, ctx),

    /** From the user (UI buttons): no approval, the user started it. Still audited. */
    runFeatureTool: (worktreeId: string, name: string, input: unknown) => call(worktreeId, name, input, null),

    /** For the *Host features* panel. */
    async listFeatures(projectId: string): Promise<Result<FeatureInfo[], DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      return ok(
        await Promise.all(
          features.map(async (f) => ({
            id: f.id,
            name: f.name,
            description: f.description,
            modes: f.modes,
            enabled: isEnabled(project, f),
            enabledByDefault: f.enabledByDefault,
            tools: f.tools.map((t) => ({ name: t.name, description: t.description, approval: approvalOf(project, t), defaultApproval: t.defaultApproval })),
            health: f.health ? await f.health(project).catch((e) => ({ ok: false, detail: e instanceof Error ? e.message : String(e) })) : null,
          })),
        ),
      );
    },

    /** Replaces the project's feature settings; unknown features or tools are refused. */
    async setFeatureSettings(projectId: string, raw: unknown): Promise<Result<FeatureSettings, DomainError>> {
      const parsed = FeatureSettings.safeParse(raw);
      if (!parsed.success) return err(errors.invalidArguments(parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))));
      const unknown = [
        ...Object.keys(parsed.data.enabled).filter((id) => !features.some((f) => f.id === id)),
        ...Object.keys(parsed.data.approvals).filter((name) => !all.some((e) => e.tool.name === name)),
      ];
      if (unknown.length) return err(errors.invalidArguments(unknown.map((k) => ({ path: k, message: 'no such feature or tool' }))));
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      await deps.projects.save({ ...project, features: parsed.data });
      deps.events.publish({ type: 'ProjectConfigChanged', at: now(), projectId });
      return ok(parsed.data);
    },

    /** Reads the worktree's git state again (UI *Refresh*); for isolated ones the sandbox must run. */
    async refreshWorktreeGit(worktreeId: string): Promise<Result<GitState | null, DomainError>> {
      const loaded = await loadScope(worktreeId);
      if (!loaded.ok) return loaded;
      const git = workspaceGit(deps, loaded.value);
      if (git.needsRunningSandbox) {
        const sandbox = loaded.value.sandbox;
        if (!sandbox || (await deps.provider.status(sandbox.ref).catch(() => 'unknown')) !== 'running') {
          return err(errors.sandboxNotRunning(sandbox?.ref.name ?? worktreeId));
        }
      }
      try {
        return ok(await queue.run(worktreeId, () => git.state()));
      } catch (e) {
        return err(toDomainError('git.status', e));
      }
    },

    /** For the worktree card: its branch's pull request (a read the user made: not audited). */
    async worktreePullRequest(worktreeId: string): Promise<Result<PullRequest | null, DomainError>> {
      const loaded = await loadScope(worktreeId);
      if (!loaded.ok) return loaded;
      const feature = features.find((f) => f.id === 'pull-requests');
      if (!feature || !isEnabled(loaded.value.project, feature)) return ok(null);
      try {
        return ok(await pullRequestOf(deps, loaded.value));
      } catch (e) {
        return err(errors.featureUnavailable('pull-requests', e instanceof Error ? e.message : String(e)));
      }
    },
  };
}
