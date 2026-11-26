import type { MarketplaceSource } from '../domain/marketplace';

export interface SourceRepository {
  list(): Promise<MarketplaceSource[]>;
  get(id: string): Promise<MarketplaceSource | null>;
  save(source: MarketplaceSource): Promise<void>;
  delete(id: string): Promise<void>;
}

/** Reads marketplace files. Git sources are cloned into HostBridge's own folder. */
export interface MarketplaceReader {
  /** Clones or fast-forwards a git source; checks a folder source exists. */
  refresh(source: MarketplaceSource): Promise<void>;
  /** A file inside the source (relative path, confined to the source, size-capped). */
  readFile(source: MarketplaceSource, path: string): Promise<string>;
  /** Removes local data (a git source's clone). */
  forget(source: MarketplaceSource): Promise<void>;
}
