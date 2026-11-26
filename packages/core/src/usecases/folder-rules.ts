const SYSTEM_ROOTS = ['/System', '/Library', '/Applications', '/private', '/etc', '/usr', '/bin', '/sbin', '/dev'];

/**
 * Returns why a host folder may not become a project, or null if it may.
 * The folder is shared read-write with an untrusted agent, so anything that
 * contains credentials or the whole user profile is refused.
 */
export function folderRejection(realPath: string, homeDir: string): string | null {
  const path = trimSlash(realPath);
  const home = trimSlash(homeDir);
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'the path contains control characters';
  if (path === '' || path === '/') return 'the root folder would share the whole disk';
  if (path === home) return 'the home folder would share all your files and credentials';
  if (isInside(home, path)) return 'the folder contains your home folder';
  for (const root of SYSTEM_ROOTS) {
    if (path === root || isInside(path, root)) return `system folders (${root}) cannot be shared`;
  }
  if (isInside(path, home)) {
    const first = path.slice(home.length + 1).split('/')[0] ?? '';
    if (first.startsWith('.')) return `hidden folders in your home (~/${first}) often hold credentials`;
    if (first === 'Library') return '~/Library holds app data and keychains';
  }
  return null;
}

/** True if `child` is strictly inside `parent`. */
export function isInside(child: string, parent: string): boolean {
  const p = trimSlash(parent);
  return child !== p && child.startsWith(p === '' ? '/' : `${p}/`);
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path === '/' ? '' : path;
}
