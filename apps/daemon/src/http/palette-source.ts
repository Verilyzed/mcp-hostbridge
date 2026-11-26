/** Reads a palette given inline or by https URL (import from file/clipboard happens in the browser). */
export async function loadPaletteInput(body: unknown): Promise<{ raw: unknown; source: string } | { error: string }> {
  const b = (body ?? {}) as { palette?: unknown; url?: unknown; source?: unknown };
  if (b.palette !== undefined) {
    if (typeof b.palette === 'string') {
      try {
        return { raw: JSON.parse(b.palette), source: typeof b.source === 'string' ? b.source.slice(0, 20) : 'clipboard' };
      } catch (e) {
        return { error: `Not valid JSON: ${(e as Error).message}` };
      }
    }
    return { raw: b.palette, source: typeof b.source === 'string' ? b.source.slice(0, 20) : 'file' };
  }
  if (typeof b.url === 'string') {
    let url: URL;
    try {
      url = new URL(b.url);
    } catch {
      return { error: 'Invalid URL' };
    }
    if (url.protocol !== 'https:') return { error: 'Only https URLs can be imported' };
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { error: `Download failed: HTTP ${res.status}` };
      const text = await res.text();
      if (text.length > 1024 * 1024) return { error: 'Palette file is larger than 1 MB' };
      return { raw: JSON.parse(text), source: `url:${url.host}` };
    } catch (e) {
      return { error: `Download failed: ${(e as Error).message}` };
    }
  }
  return { error: 'Send "palette" (JSON) or "url"' };
}
