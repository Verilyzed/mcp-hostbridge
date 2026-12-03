import type { ParamSpec, ValueProviderId } from '../domain/palette';
import { err, ok, type Result } from '../domain/result';
import type { ProjectValue } from '../ports/host-folder';
import type { CoreDeps } from './deps';

/** Allowed values from one provider in a worktree; a read failure becomes a message for the agent and the UI. */
export async function readProjectValues(deps: CoreDeps, provider: ValueProviderId, root: string): Promise<Result<ProjectValue[], string>> {
  try {
    return ok(await deps.projectValues.read(provider, root));
  } catch (e) {
    return err(`the project's ${provider} could not be read: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Values for every `valuesFrom` param of a command, for its tool schema. */
export async function valuesForParams(deps: CoreDeps, params: Record<string, ParamSpec>, root: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [name, spec] of Object.entries(params)) {
    if (!spec.valuesFrom) continue;
    const read = await readProjectValues(deps, spec.valuesFrom, root);
    out[name] = read.ok ? read.value.map((v) => v.value) : [];
  }
  return out;
}
