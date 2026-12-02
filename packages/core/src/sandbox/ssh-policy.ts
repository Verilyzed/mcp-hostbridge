/**
 * What an SSH connection into a sandbox must not carry back to the Mac. Checked
 * on the Mac against the effective client config (`ssh -G`) before HostBridge
 * hands VS Code a connection: the sandbox cannot change that config.
 */
export function sshForwardingProblems(config: ReadonlyMap<string, readonly string[]>): string[] {
  const one = (key: string) => config.get(key)?.[0]?.toLowerCase();
  const problems: string[] = [];
  if (config.size === 0) return ['the ssh config for the sandbox could not be read'];
  if (one('forwardagent') !== 'no') problems.push('ForwardAgent is on: the sandbox could use your SSH keys');
  if (one('forwardx11') === 'yes' || one('forwardx11trusted') === 'yes') problems.push('X11 forwarding is on');
  if ((config.get('remoteforward') ?? []).length > 0) problems.push('RemoteForward is set: the sandbox could reach ports on your Mac');
  return problems;
}

/**
 * VS Code settings that let a remote window ask this Mac for git credentials
 * (VS Code answers git's credential prompt in the remote, silently when signed
 * in to GitHub). Both must be off before an isolated sandbox gets a VS Code window.
 */
export const VSCODE_CREDENTIAL_BRIDGES = [
  { section: 'git', key: 'terminalAuthentication' },
  { section: 'github', key: 'gitAuthentication' },
] as const;

export const credentialBridgeName = (b: (typeof VSCODE_CREDENTIAL_BRIDGES)[number]) => `${b.section}.${b.key}`;
