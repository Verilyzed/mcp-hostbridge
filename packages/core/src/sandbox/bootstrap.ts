/**
 * Provider-agnostic setup of a sandbox (Debian/Ubuntu images): Node for the
 * HostBridge guest agent, Claude Code from Anthropic's signed apt repository,
 * and the `hostbridge` MCP server registered for the default user.
 * Every script is idempotent.
 */
export const BOOTSTRAP_VERSION = 1;
export const GUEST_DIR = '/opt/hostbridge';
export const GUEST_NODE = '/opt/hostbridge/node/bin/node';
export const GUEST_SCRIPT = '/opt/hostbridge/guest.js';
export const GUEST_MCP_COMMAND = '/usr/local/bin/hostbridge-mcp';
export const GUEST_CLAUDE_COMMAND = '/usr/local/bin/hostbridge-claude';
/**
 * `claude` itself, ahead of the real one (`/usr/bin/claude`) in PATH: the same
 * launcher as `hostbridge-claude`, so a plain `claude` in any terminal or editor
 * starts with the shared login. It runs the real Claude by its full path.
 */
export const GUEST_CLAUDE_SHIM = '/usr/local/bin/claude';
/** Every wrapper carries this line; the launcher skips such files when it looks for the real `claude`. */
export const GUEST_WRAPPER_MARK = '# hostbridge wrapper';
/** git's remote helper for `hostbridge://` URLs (isolated sandboxes' `origin`). */
export const GUEST_GIT_REMOTE_COMMAND = '/usr/local/bin/git-remote-hostbridge';
export const MCP_SERVER_NAME = 'hostbridge';

const NODE_VERSION = '22.23.5';
const NODE_SHA256 = {
  arm64: '2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09',
  x64: 'cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8',
};
const CLAUDE_KEY_FINGERPRINT = '31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE';

/** The packaged Claude Code binary, bypassing HostBridge's launcher (no relay during provisioning). */
const REAL_CLAUDE = `"$(dpkg -L claude-code 2>/dev/null | grep -m1 '/bin/claude$' || echo claude)"`;

const ROOT_SCRIPT = `
set -eu
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin DEBIAN_FRONTEND=noninteractive
test "$(id -u)" -eq 0
command -v apt-get >/dev/null 2>&1 || { echo "HostBridge bootstrap supports Debian/Ubuntu images only" >&2; exit 20; }
dl() { curl --fail --silent --show-error --location --proto =https --proto-redir =https --tlsv1.2 --connect-timeout 15 --max-time 900 "$1" -o "$2"; }
aptq() { apt-get -o DPkg::Lock::Timeout=120 -qq "$@" >/dev/null; }
work=$(mktemp -d /tmp/hostbridge-bootstrap.XXXXXX)
trap 'rm -rf -- "$work"' EXIT

aptq update
aptq install -y --no-install-recommends ca-certificates curl gnupg xz-utils git "$@"

case "$(uname -m)" in
  aarch64|arm64) arch=arm64; sum=${NODE_SHA256.arm64} ;;
  x86_64) arch=x64; sum=${NODE_SHA256.x64} ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 21 ;;
esac
if [ "$(${GUEST_NODE} --version 2>/dev/null || true)" != "v${NODE_VERSION}" ]; then
  dl "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-$arch.tar.xz" "$work/node.tar.xz"
  echo "$sum  $work/node.tar.xz" | sha256sum -c - >/dev/null
  rm -rf ${GUEST_DIR}/node
  mkdir -p ${GUEST_DIR}/node
  tar --no-same-owner -xJf "$work/node.tar.xz" -C ${GUEST_DIR}/node --strip-components=1
fi

# By package, not PATH: /usr/local/bin/claude is HostBridge's launcher.
if ! dpkg -s claude-code >/dev/null 2>&1; then
  dl https://downloads.claude.ai/keys/claude-code.asc "$work/key.asc"
  mkdir -m 0700 "$work/gpg"
  fpr=$(GNUPGHOME="$work/gpg" gpg --batch --with-colons --show-keys "$work/key.asc" 2>/dev/null | awk -F: '$1=="fpr" {print $10; exit}')
  test "$fpr" = ${CLAUDE_KEY_FINGERPRINT} || { echo "Claude Code signing key has an unexpected fingerprint: $fpr" >&2; exit 22; }
  install -d -m 0755 /etc/apt/keyrings
  install -m 0644 "$work/key.asc" /etc/apt/keyrings/claude-code.asc
  echo "deb [signed-by=/etc/apt/keyrings/claude-code.asc] https://downloads.claude.ai/claude-code/apt/stable stable main" > /etc/apt/sources.list.d/claude-code.list
  aptq update
  aptq install -y --no-install-recommends claude-code
fi

echo "bootstrap=${BOOTSTRAP_VERSION}"
echo "node=$(${GUEST_NODE} --version)"
echo "claude=$(${REAL_CLAUDE} --version 2>/dev/null | head -n 1)"
`;

const APT_PACKAGE = /^[a-z0-9][a-z0-9.+-]{0,63}$/;

/** Runs as root. Extra apt packages come from stack detection and are passed as data. */
export function rootBootstrapArgv(aptPackages: readonly string[]): string[] {
  const packages = aptPackages.filter((p) => APT_PACKAGE.test(p));
  return ['/bin/sh', '-c', ROOT_SCRIPT, 'hb-bootstrap', ...packages];
}

const wrapper = (target: string, mode: string) =>
  `printf '#!/bin/sh\\n${GUEST_WRAPPER_MARK}\\nexec ${GUEST_NODE} ${GUEST_SCRIPT} ${mode} "$@"\\n' > ${target}.tmp && chmod 0755 ${target}.tmp && mv ${target}.tmp ${target}`;

/**
 * Runs as root with the guest agent source on stdin: installs guest.js and the
 * `hostbridge-mcp` / `hostbridge-claude` wrappers. Idempotent; the daemon runs it
 * again before every relay start so older sandboxes get the current agent.
 */
export function installGuestArgv(): string[] {
  return [
    '/bin/sh',
    '-c',
    [
      'set -e',
      'umask 022',
      `mkdir -p ${GUEST_DIR}`,
      `cat > ${GUEST_SCRIPT}.tmp`,
      `mv ${GUEST_SCRIPT}.tmp ${GUEST_SCRIPT}`,
      wrapper(GUEST_MCP_COMMAND, 'mcp'),
      wrapper(GUEST_CLAUDE_COMMAND, 'claude'),
      wrapper(GUEST_CLAUDE_SHIM, 'claude'),
      wrapper(GUEST_GIT_REMOTE_COMMAND, 'git-remote'),
    ].join('\n'),
    'hb-install-guest',
  ];
}

/** Runs as the default user: registers the stdio MCP server with Claude Code. */
export function registerMcpArgv(): string[] {
  return [
    '/bin/sh',
    '-c',
    `c=${REAL_CLAUDE}; "$c" mcp remove --scope user ${MCP_SERVER_NAME} >/dev/null 2>&1 || true; "$c" mcp add --scope user ${MCP_SERVER_NAME} -- ${GUEST_MCP_COMMAND}`,
    'hb-register-mcp',
  ];
}

/**
 * How a person starts Claude in a sandbox: the guest agent fetches the shared
 * Claude login over the relay (if one is set), then runs `claude` with it.
 */
export function claudeLaunchArgv(): string[] {
  return [GUEST_CLAUDE_COMMAND];
}

/** The relay: started by the daemon, stays connected over stdio. */
export function relayArgv(): string[] {
  return [GUEST_NODE, GUEST_SCRIPT, 'relay'];
}
