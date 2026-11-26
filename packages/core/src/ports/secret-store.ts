/**
 * Host-side storage for secrets HostBridge hands out (the shared Claude login).
 * macOS: the login Keychain. Values never go to SQLite or project files.
 */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}
