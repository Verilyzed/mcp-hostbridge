import { parsePalette } from '@hostbridge/core';
import { describe, expect, it } from 'vitest';
import { builtinPalettes } from '../src';

describe('built-in palettes', () => {
  it.each(builtinPalettes.map((p) => [(p as { id: string }).id, p]))('%s is valid', (_id, raw) => {
    const r = parsePalette(raw);
    expect(r.ok ? [] : r.issues).toEqual([]);
  });

  it('only allows local URLs in browser-open', () => {
    const r = parsePalette(builtinPalettes.find((p) => (p as { id: string }).id === 'browser-open'));
    if (!r.ok) throw new Error();
    const pattern = new RegExp(`^(?:${r.palette.commands[0]?.params.url?.pattern})$`, 'u');
    expect(pattern.test('http://localhost:3000/app?x=1')).toBe(true);
    expect(pattern.test('http://hb-shop.orb.local:5173/')).toBe(true);
    expect(pattern.test('https://evil.example/phish')).toBe(false);
    expect(pattern.test('file:///etc/passwd')).toBe(false);
  });
});
