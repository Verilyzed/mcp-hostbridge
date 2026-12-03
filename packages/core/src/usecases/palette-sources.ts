import { errors, type DomainError } from '../domain/errors';
import { MarketIndex, type MarketplaceSource } from '../domain/marketplace';
import { type Palette, parsePalette } from '../domain/palette';
import { FILE_SOURCE, type PaletteRef } from '../domain/project-config';
import { err, ok, type Result } from '../domain/result';
import type { CoreDeps } from './deps';

/**
 * Reading palettes out of marketplace sources, and loading what a project has
 * installed. Shared by the palette and marketplace use cases.
 */

/** The hash a project pins: SHA-256 of the parsed palette's JSON (formatting in the file does not matter). */
export const paletteHash = (deps: CoreDeps, palette: Palette): string => deps.hash.sha256(JSON.stringify(palette));

export async function readIndex(deps: CoreDeps, source: MarketplaceSource): Promise<Result<MarketIndex, DomainError>> {
  let json: unknown;
  try {
    json = JSON.parse(await deps.marketplace.readFile(source, 'index.json'));
  } catch (e) {
    return err(errors.sourceInvalid(`${source.name}: cannot read index.json: ${(e as Error).message}`));
  }
  const parsed = MarketIndex.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    return err(errors.sourceInvalid(`${source.name}: invalid index.json: ${detail}`));
  }
  return ok(parsed.data);
}

/** Parses and checks a palette; the same rules for marketplace and file palettes. */
export function checkPalette(deps: CoreDeps, raw: unknown): Result<{ palette: Palette; sha256: string }, DomainError> {
  const parsed = parsePalette(raw);
  if (!parsed.ok) return err(errors.paletteInvalid(parsed.issues));
  return ok({ palette: parsed.palette, sha256: paletteHash(deps, parsed.palette) });
}

/** One palette version from a source, checked, with its hash. */
export async function fetchPalette(
  deps: CoreDeps,
  source: MarketplaceSource,
  id: string,
  version: string,
): Promise<Result<{ palette: Palette; sha256: string }, DomainError>> {
  const index = await readIndex(deps, source);
  if (!index.ok) return index;
  const entry = index.value.palettes.find((p) => p.id === id && p.version === version);
  if (!entry) return err(errors.paletteNotFound(id, version));
  let raw: unknown;
  try {
    raw = JSON.parse(await deps.marketplace.readFile(source, entry.path));
  } catch (e) {
    return err(errors.sourceInvalid(`${source.name}: cannot read ${entry.path}: ${(e as Error).message}`));
  }
  const checked = checkPalette(deps, raw);
  if (!checked.ok) return checked;
  if (checked.value.palette.id !== id || checked.value.palette.version !== version) {
    const { id: gotId, version: gotVersion } = checked.value.palette;
    return err(errors.sourceInvalid(`${source.name}: ${entry.path} is ${gotId}@${gotVersion}, index.json says ${id}@${version}`));
  }
  return ok(checked.value);
}

/**
 * An installed palette's content: from the store, else (a teammate's first
 * open of the project) from its source, which must serve exactly the pinned
 * content. Returns a reason when it cannot be loaded.
 */
export async function loadInstalled(deps: CoreDeps, ref: PaletteRef): Promise<Result<Palette, string>> {
  const stored = await deps.palettes.get(ref.sha256);
  if (stored) return ok(stored);
  if (ref.source === FILE_SOURCE) return err(`${ref.id}@${ref.version} was installed from a file that is not on this Mac: install the file again`);
  const source = await deps.sources.get(ref.source);
  if (!source) return err(`${ref.id}@${ref.version} comes from the marketplace "${ref.source}", which is not added here`);
  const fetched = await fetchPalette(deps, source, ref.id, ref.version);
  if (!fetched.ok) return err(`${ref.id}@${ref.version}: ${fetched.error.message}`);
  if (fetched.value.sha256 !== ref.sha256) {
    return err(`${ref.id}@${ref.version} in "${source.name}" is not the content this project pinned; install it again to review the difference`);
  }
  await deps.palettes.save(ref.sha256, fetched.value.palette);
  return ok(fetched.value.palette);
}
