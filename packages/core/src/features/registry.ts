import type { CoreDeps } from '../usecases/deps';
import { createGitFeature } from './git/git-feature';
import type { HostFeature } from './host-feature';
import { createPullRequestsFeature } from './pull-requests/pull-requests-feature';

/** Every host feature, in panel order. Adding one = one factory here. */
export function createHostFeatures(deps: CoreDeps): HostFeature[] {
  return [createGitFeature(deps), createPullRequestsFeature(deps)];
}
