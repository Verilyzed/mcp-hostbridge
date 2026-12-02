import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GhPullRequests } from '../src/adapters/github-cli';
import { baseEnv, NodeProcessRunner } from '../src/adapters/process-runner';

/**
 * GhPullRequests against a fake `gh`: a script that records argv, stdin and
 * GH_HOST, and answers like the real CLI. Checks the argv HostBridge builds,
 * that text goes in on stdin, and that odd output fails closed.
 */
let dir: string;
let gh: GhPullRequests;
const repo = { host: 'github.com', owner: 'acme', name: 'shop' };
const log = () => readFileSync(join(dir, 'log'), 'utf8').trim().split('\n');

const PR = JSON.stringify({
  number: 7,
  url: 'https://github.com/acme/shop/pull/7',
  title: 'Login',
  state: 'OPEN',
  isDraft: true,
  baseRefName: 'develop',
  headRefName: 'feature/x',
  reviewDecision: '',
  reviews: [{ author: { login: 'ana' }, state: 'COMMENTED', body: 'Looks good' }],
  comments: [{ author: null, body: 'ghost' }],
});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-gh-'));
  const script = `#!/bin/sh
printf '%s|%s\\n' "$GH_HOST" "$*" >> "${dir}/log"
case "$1 $2" in
  "auth status") [ "$GH_HOST" = github.com ] && exit 0; echo "not logged in" >&2; exit 1 ;;
  "pr list") case "$*" in
      *"--head feature/x"*) echo '[{"number":9,"isCrossRepository":true,"headRepositoryOwner":{"login":"stranger"}},{"number":7,"isCrossRepository":false,"headRepositoryOwner":{"login":"Acme"}}]' ;;
      *"--head fix-typo"*) echo '[{"number":8,"isCrossRepository":true,"headRepositoryOwner":{"login":"stranger"}}]' ;;
      *) echo '[]' ;;
    esac ;;
  "pr view") echo '${PR}' ;;
  "pr create") cat > "${dir}/body"; echo "https://github.com/acme/shop/pull/7" ;;
  "pr checks") echo '[{"name":"test","state":"FAILURE","bucket":"fail","link":"https://ci/1"}]'; exit 1 ;;
  "pr comment") cat > "${dir}/comment" ;;
esac
`;
  writeFileSync(join(dir, 'gh'), script);
  chmodSync(join(dir, 'gh'), 0o755);
  gh = new GhPullRequests(new NodeProcessRunner(), baseEnv(), dir, join(dir, 'gh'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('GhPullRequests', () => {
  it('reports the login per host', async () => {
    expect(await gh.health('github.com')).toEqual({ ok: true, detail: 'gh is logged in to github.com' });
    expect((await gh.health('github.acme.com')).ok).toBe(false);
    const missing = new GhPullRequests(new NodeProcessRunner(), baseEnv(), dir, join(dir, 'no-such-gh'));
    expect((await missing.health('github.com')).detail).toMatch(/not installed/);
  });

  it('finds the pull request of a branch and maps it', async () => {
    expect(await gh.findForBranch(repo, 'other')).toBeNull();
    expect(await gh.findForBranch(repo, 'feature/x')).toEqual({
      number: 7,
      url: 'https://github.com/acme/shop/pull/7',
      title: 'Login',
      state: 'open',
      draft: true,
      base: 'develop',
      head: 'feature/x',
      reviewDecision: null,
      reviews: [{ author: 'ana', state: 'COMMENTED', body: 'Looks good' }],
      comments: [{ author: 'unknown', body: 'ghost' }],
    });
    expect(log()).toContain(
      'github.com|pr list --repo github.com/acme/shop --head feature/x --state all --limit 50 --json number,isCrossRepository,headRepositoryOwner',
    );
  });

  it("ignores pull requests from forks that use the same branch name", async () => {
    expect(await gh.findForBranch(repo, 'fix-typo')).toBeNull();
    expect(log().some((l) => l.includes('pr view 8'))).toBe(false);
  });

  it('creates with argv it builds itself and the body on stdin', async () => {
    const body = 'Line 1\n$(touch /tmp/pwned) `x`';
    const pr = await gh.create(repo, { head: 'feature/x', base: 'develop', title: '--draft; rm -rf', body, draft: false });
    expect(pr.number).toBe(7);
    expect(log()).toContain('github.com|pr create --repo github.com/acme/shop --head feature/x --base develop --title --draft; rm -rf --body-file -');
    expect(readFileSync(join(dir, 'body'), 'utf8')).toBe(body);
  });

  it('reads checks even though gh exits non-zero for failing ones, and comments from stdin', async () => {
    expect(await gh.checks(repo, 7)).toEqual([{ name: 'test', state: 'FAILURE', bucket: 'fail', link: 'https://ci/1' }]);
    await gh.comment(repo, 7, 'Fixed');
    expect(readFileSync(join(dir, 'comment'), 'utf8')).toBe('Fixed');
  });
});
