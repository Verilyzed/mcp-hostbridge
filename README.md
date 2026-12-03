# HostBridge

HostBridge runs AI coding agents inside isolated VMs next to your project folders, and will let them run only the host commands you approve over MCP. A short feature list is in [docs/features.md](docs/features.md); the full design is in [docs/design.md](docs/design.md).

**Status: phase 2 (editor and worktrees).** Add a project folder; HostBridge creates an isolated OrbStack machine that mounts only that folder at `/workspace`, proves it, installs Claude Code, and connects it to a `hostbridge` MCP server. Claude can then run the host commands you allow (palettes), with approvals and an audit log.

## Requirements

- macOS with [OrbStack](https://orbstack.dev) running (the daemon calls `orbctl` on the host)
- Node.js ≥ 22.13 and pnpm 10 (`corepack enable` or `npm i -g pnpm@10`)

## Getting started

```sh
pnpm install
pnpm build        # builds the web UI into apps/web/dist
pnpm dev          # daemon on http://127.0.0.1:7420, restarts on change
```

Open http://127.0.0.1:7420, choose a folder and add the project. The sandbox `hb-<name>` is created, proven isolated, and bootstrapped (Node, Claude Code, the HostBridge guest agent); the first time this takes a few minutes. Then:

1. On the project page, under *Commands*, click *Add palette*. It lists HostBridge's own marketplace (Flutter, Melos, Docker, …), with the ones that fit the project first. `diagnostics` is a harmless one to start with.
2. Start Claude in the sandbox: `orb -m hb-<name> -w /workspace claude` (copy it from the project page). Log in once per sandbox.
3. Ask Claude to use HostBridge, for example "list the host commands you can run". Commands set to *ask* show up at the top of the web UI until you run or deny them.

Per ticket, enter a branch name under *Worktrees* on the project page (or run *HostBridge: New Worktree for Branch…* in VS Code). HostBridge adds a git worktree next to the project (`<project>.worktrees/<branch>`) with its own sandbox. *Delete worktree…* shows what would be lost, then removes the sandbox, the worktree and, if you tick it, the local and remote branch.

**VS Code:** `pnpm --filter hostbridge-vscode package`, then `code --install-extension apps/vscode/hostbridge.vsix`. Open a project or worktree folder and click the sandbox name in the status bar to open Claude in it. Approvals also appear in the Explorer view *HostBridge Approvals*.

**Marketplaces:** palettes come only from marketplaces. HostBridge's own (`marketplace/` in this repo) is on by default. Under Settings, add a team one (a git repository or folder with an `index.json`, format in `docs/design.md`) or turn one off. Newer versions of installed palettes show up in each project's *Commands* section, never applied on their own. A single palette file can still be installed from *Add palette → File or URL*.

**Long-running commands:** some commands keep running, like `flutter_run` (hot reload), `flutter_attach`, `build_runner_watch` and `compose_logs_follow`. The agent reads their output while they run, sends the keys the palette allows (`r` for hot reload) and stops them. They show on the worktree card with live output and buttons. HostBridge stops them after their time limit (8 h by default), with the worktree or its sandbox, and when it shuts down.

**Melos and npm scripts:** `melos_run` only takes script names the project defines (`melos.yaml`, or `melos:` in `pubspec.yaml`). The agent sees the exact list, and the approval shows what the script runs.

Every run is in the project's audit log. If `.hostbridge/project.json` changes on disk (git pull, or the agent), the project page asks you to review it; until then the accepted version stays in force.

For UI work, run `pnpm dev:web` as well and open the Vite URL. It proxies `/api` to the daemon using the token from `~/.hostbridge/daemon.json`.

Without OrbStack (for example inside a Linux VM), start the daemon with a fake provider: `HB_PROVIDER=fake pnpm dev`. Its "sandboxes" run the relay locally; the daemon prints the socket to use with `HB_SOCKET=… node packages/guest/guest.js call list_commands`.

**Command requests:** when Claude needs a host command no palette offers, it asks with `request_command`. The request appears at the top of the web UI (and as a macOS notification) with Claude's reason and risk hints; run it once, keep it as a project command (saved in `.hostbridge/project.json`), edit it first, or deny it.

**Claude login:** under Settings, click *Sign in with Claude subscription* (or paste a token from `claude setup-token`, or an Anthropic API key) once. It is kept in the macOS Keychain, and in every sandbox `claude` starts logged in with it (and with the default model you pick under *Settings → Claude model*, if any): *Open Claude*, the VS Code extension, and a plain `claude` typed in any terminal (also in a VS Code window opened over SSH).

**Isolated worktrees:** next to the branch field, switch *Mounted* to *Isolated* (padlock). The sandbox then gets its own clone of the repository instead of a shared folder: nothing on your Mac is visible to it, it runs no host commands, and it has no git credentials. Its card shows what is still to push; *Fetch* and *Push* (or the agent's `git_fetch` / `git_push` tools, whose pushes you approve) run on your Mac with your credentials and push only that branch, never forced. Open Claude in it with the *Claude* button, or the whole sandbox folder with *VS Code* (over SSH; needs the *Remote - SSH* extension; HostBridge first checks that your ssh config forwards nothing into the sandbox, and the HostBridge extension asks to switch off VS Code's git credential bridge). *HostBridge: Switch Worktree…* in VS Code offers both.

**Host features:** besides host commands, every sandbox can use features HostBridge itself runs on your Mac with your credentials; the sandbox never gets a token. *Git* (`git_fetch`, `git_push` of the worktree's own branch, never forced; replaces the retired `git-host` palette) and *Pull requests* on GitHub (`pr_create`, `pr_view`, `pr_checks`, `pr_comment`, using your `gh auth login`). Turn them on or off and choose which agent calls ask first under *Host features* on the project page. Isolated sandboxes get only these.

**Finding things:** press `⌘K` anywhere to jump to a project or worktree (`⌘Enter` opens it in VS Code). On a project page, `/` focuses the worktree search; worktrees fold into one row each, with VS Code, Claude, start/stop and copy actions on the row. In VS Code, *HostBridge: Switch Worktree…* opens another worktree in a new window. Browser notifications are opt-in under Settings.

## "Done when" checks

Phase 8, with the daemon running and a simulator or emulator up. It works on a throwaway clone of your Flutter (or Melos) project:

```sh
pnpm phase8:check --project ~/dev/my_app --device <id from flutter devices> [--script test]
```

Before that, once: `pnpm spike:flutter-keys --project ~/dev/my_app --device <id>` shows whether Flutter takes keys without a terminal. Then by hand: ask Claude for a Melos script and check that the approval shows what it runs.

Phase 7, with the daemon running, `gh auth login` done, and a scratch GitHub repository you can push to (it pushes one branch, opens a draft pull request, then closes it and deletes the branch):

```sh
pnpm phase7:check --remote git@github.com:you/scratch.git
```

Then by hand: open an isolated worktree with *VS Code*, accept the prompt, check `echo $SSH_AUTH_SOCK` is empty in its terminal.

Phase 6, with the daemon running and a scratch repository you can push to (it pushes one throwaway branch and deletes it):

```sh
pnpm phase6:check --remote git@github.com:you/scratch.git
```

Phase 4, with the daemon running:

```sh
pnpm phase4:check              # throwaway project: the agent requests host commands from inside the sandbox; run once, keep, deny
pnpm phase4:check --keep       # keep it to look at the request history in the web UI
```

Then by hand: Settings → *Sign in with Claude subscription*.

Phase 3, with the daemon running and a Claude login saved under Settings:

```sh
pnpm phase3:check              # throwaway Flutter project: Claude answers in a fresh sandbox without logging in; flutter_devices over MCP if flutter is installed
pnpm phase3:check --keep       # keep it, then try the printed hostbridge-claude command
```

Phase 2, with the daemon running:

```sh
pnpm phase2:check              # throwaway repo: worktree + sandbox from a branch, Claude/git inside it, one-call delete
pnpm phase2:check --keep       # keep it, then open it in VS Code with the extension installed
```

Phase 1, with the daemon running (`pnpm dev`):

```sh
pnpm phase1:check              # adds a throwaway project, calls run_command from inside the sandbox, cleans up
pnpm phase1:check --claude     # also asks Claude itself (needs a logged-in claude in the sandbox, use with --keep)
pnpm phase1:check --keep       # keep it, then try: orb -m hb-phase1-… -w /workspace claude
```

It passes when an MCP call made inside the sandbox returns the Mac's `uname` (Darwin) and the run is in the audit log.

Phase 0

(isolation only), on the Mac:

```sh
pnpm phase0:check              # throwaway folder in your home, removed afterwards
pnpm phase0:check ~/dev/app    # an existing folder (never modified)
pnpm phase0:check --keep       # keep the sandbox to inspect it
pnpm test:integration          # provider contract suite against real OrbStack
```

The check runs the real *add project* use case against OrbStack and prints each isolation check. It passes only if `/workspace` is the only host folder the machine can see, `/Users` and `/mnt/mac` are absent, `mac` commands fail, no SSH agent is forwarded, and `/workspace` holds this project's files.

## Repo layout

| Path | What |
| --- | --- |
| `packages/core` | Domain, ports, use cases, isolation probe. Pure TypeScript, only `zod` |
| `packages/providers/orbstack` | `SandboxProvider` on `orbctl`; creates `--isolated` machines |
| `packages/providers/fake` | In-memory provider for tests and `HB_PROVIDER=fake` |
| `packages/providers/contract` | Contract suite every provider must pass |
| `marketplace/` | HostBridge's own palette marketplace: `index.json` and `palettes/` (flutter, melos, docker-compose, ios-dev, android-dev, browser-open, diagnostics) |
| `packages/guest` | `guest.js`, copied into each sandbox: the relay and the stdio MCP server Claude starts |
| `apps/daemon` | Composition root, REST + SSE, MCP server and relay supervisor, SQLite (Drizzle + `node:sqlite`), process runner |
| `apps/web` | React UI (Vite, TanStack Query) |
| `apps/vscode` | VS Code extension (status bar, Open Claude, approvals view, new worktree) |
| `scripts/phase{0,1,2}-check.ts` | End-to-end checks against real OrbStack |

## Commands

| Command | Does |
| --- | --- |
| `pnpm test` | Unit tests (core, providers, daemon with SQLite) |
| `pnpm typecheck` | `tsc` for every package |
| `pnpm lint:deps` | Package boundaries (dependency-cruiser) |
| `pnpm check` | All of the above plus the UI build |
| `pnpm --filter @hostbridge/daemon db:generate` | New migration after a schema change |

## Configuration

All settings are environment variables read by the daemon.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HB_HOME` | `~/.hostbridge` | Database, logs, `daemon.json` |
| `HB_PORT` | `7420` | Port on 127.0.0.1 |
| `HB_PROVIDER` | `orbstack` | `orbstack` or `fake` |
| `HB_ORBCTL` | auto-detected | Path to `orbctl` |
| `HB_IMAGE` | `ubuntu` | OrbStack image for new sandboxes |
| `HB_ISOLATE_NETWORK` | `1` | `0` lets sandboxes reach other OrbStack machines |
| `HB_COMMAND_PATH` | your login shell's `PATH`, plus Homebrew + system paths | `PATH` for host commands, git and `gh`. Without it HostBridge asks your login shell once at start (launchd gives the daemon a minimal one); restart HostBridge after changing your `PATH` |
| `HB_APPROVAL_TIMEOUT_SEC` | `600` | How long a command waits for approval |
| `HB_BUNDLE_MAX_MB` | `500` | Largest git bundle accepted from an isolated sandbox |
| `HB_GITHUB_HOSTS` | `github.com` | Comma-separated hosts that count as GitHub for pull requests (add your GitHub Enterprise host) |
| `HB_GH` | auto-detected | Path to the GitHub CLI (`gh`) |
| `HB_VSCODE_USER_DIR` | VS Code's user folder | Where VS Code's `settings.json` lives; checked before a sandbox gets a VS Code window |
| `HB_LOG` | file | `stdout` logs to the terminal instead of `~/.hostbridge/logs/daemon.log` |

## Security notes

- The daemon listens only on 127.0.0.1. It rejects foreign `Host` headers (DNS rebinding) and foreign `Origin` headers. `/api` needs the session token from `daemon.json` (mode 0600) or the `SameSite=Strict` cookie the UI page sets.
- Projects cannot be `/`, your home folder or anything containing it, system folders, `~/Library`, or hidden folders in your home.
- A sandbox that fails the isolation probe is stopped and its worktree marked `failed`. HostBridge never takes over an existing machine it has no record of.
- The agent reaches the host only through the relay the daemon starts in its sandbox. The channel itself identifies the project; there are no tokens to steal.
- Host commands are argv templates, never shell strings. Arguments are validated against each param's enum, pattern or type; path arguments must resolve inside the project.
- `.hostbridge/project.json` is only a proposal until you accept it, because the agent can write it.
- The repository's `.git` is agent-writable too. HostBridge's own git calls disable hooks, fsmonitor and filter drivers, and remote operations refuse repo-local credential/ssh/URL settings. The Git host feature pushes only the worktree's own branch, never forced, and refuses a repository whose `.git/config` sets credential helpers, ssh commands, URL rewrites or signing programs.
- VS Code over SSH into an isolated sandbox opens only when `"git.terminalAuthentication": false` and `"github.gitAuthentication": false` are set in your VS Code user settings (the extension offers to set them); otherwise a terminal in that window could get your git credentials.
- Isolated sandboxes hold no git credentials and no SSH agent (the isolation probe checks). What they send back is a git bundle: verified, object-checked, only their own branch, fetched into hidden `refs/hostbridge/*` and never checked out on your Mac.
- Commands that build or run project code (Xcode builds, `docker compose up`) run code the agent may have written, on your Mac. Keep those on *ask*.
- OrbStack isolated machines share one Linux kernel; this is not a boundary against kernel exploits.
