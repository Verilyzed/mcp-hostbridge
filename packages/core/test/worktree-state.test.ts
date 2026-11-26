import { describe, expect, it } from 'vitest';
import { canTransition, folderRejection, slugify } from '../src';

describe('worktree state machine', () => {
  it('allows the transitions from the design doc', () => {
    expect(canTransition('creating', 'ready')).toBe(true);
    expect(canTransition('creating', 'failed')).toBe(true);
    expect(canTransition('failed', 'creating')).toBe(true);
    expect(canTransition('failed', 'deleting')).toBe(true);
    expect(canTransition('ready', 'deleting')).toBe(true);
    expect(canTransition('deleting', 'failed')).toBe(true);
  });

  it('forbids skipping states', () => {
    expect(canTransition('creating', 'deleting')).toBe(false);
    expect(canTransition('deleting', 'ready')).toBe(false);
    expect(canTransition('failed', 'ready')).toBe(false);
  });
});

describe('slugify', () => {
  it.each([
    ['Shop App', 'shop-app'],
    ['  Über Projekt!! ', 'uber-projekt'],
    ['---', 'project'],
    ['a'.repeat(60), 'a'.repeat(40)],
  ])('%s -> %s', (input, slug) => expect(slugify(input)).toBe(slug));
});

describe('folderRejection', () => {
  it('allows normal project folders', () => {
    expect(folderRejection('/Users/dev/code/shop', '/Users/dev')).toBeNull();
    expect(folderRejection('/Volumes/Data/shop', '/Users/dev')).toBeNull();
  });
});
