import { describe, expect, it } from 'vitest';
import { FALLBACK_GRACE_MS, shouldPopUp } from '../src/approval-routing';

const base = { approvalWorktreeId: 'wt_a', firstSeenMs: 1000 };

describe('approval popup routing', () => {
  it('pops up at once in the window of the request’s worktree', () => {
    expect(shouldPopUp({ ...base, windowWorktreeId: 'wt_a', nowMs: 1000 })).toBe(true);
  });
  it('keeps other windows quiet at first, including windows of other worktrees and plain folders', () => {
    expect(shouldPopUp({ ...base, windowWorktreeId: 'wt_b', nowMs: 1000 })).toBe(false);
    expect(shouldPopUp({ ...base, windowWorktreeId: null, nowMs: 1000 + FALLBACK_GRACE_MS - 1 })).toBe(false);
  });
  it('falls back to every window once the request has waited too long', () => {
    expect(shouldPopUp({ ...base, windowWorktreeId: 'wt_b', nowMs: 1000 + FALLBACK_GRACE_MS })).toBe(true);
    expect(shouldPopUp({ ...base, windowWorktreeId: null, nowMs: 5000, graceMs: 3000 })).toBe(true);
  });
});
