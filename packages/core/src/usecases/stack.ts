import type { Project } from '../domain/project';
import { detectStack, STACK_SCAN_DEPTH, type StackInfo } from '../domain/stack';
import type { CoreDeps } from './deps';
import { readProjectValues } from './project-values';

/** The stacks of a project folder: its paths, plus Melos scripts (Melos 7 keeps them in pubspec.yaml). */
export async function scanStack(deps: CoreDeps, root: string): Promise<StackInfo> {
  const paths = await deps.folders.listTree(root, STACK_SCAN_DEPTH);
  const melos = await readProjectValues(deps, 'melos-scripts', root);
  return detectStack(paths, { melosScripts: melos.ok && melos.value.length > 0 });
}

/** Detects again (the project may have changed since it was added) and stores it when different. */
export async function refreshStack(deps: CoreDeps, project: Project): Promise<Project> {
  const stack = await scanStack(deps, project.hostPath);
  if (JSON.stringify(stack) === JSON.stringify(project.stack)) return project;
  const next = { ...project, stack };
  await deps.projects.save(next);
  return next;
}
