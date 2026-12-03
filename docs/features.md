# HostBridge features

A short list of what HostBridge can do. Details are in [design.md](design.md).

## Projects and sandboxes

- Add a project folder; HostBridge creates a sandbox (an OrbStack VM) for it.
- Every sandbox is checked before use: it may see only what it is meant to see.
- Start and stop sandboxes.
- Stack detection suggests command palettes and system packages.

## Worktrees (one per ticket)

- Create a worktree with its own sandbox from a branch name, new or existing.
- Branch suggestions while typing; new branches start from `develop` (else the default branch).
- Delete a worktree in one click; HostBridge shows first what would be lost (in isolated sandboxes also other branches and stashes).
- Two modes per worktree:
  - **Mounted:** a folder on your Mac is shared with the sandbox. Host commands available.
  - **Isolated:** the sandbox has its own copy of the code; nothing on your Mac is shared. No host commands.
- Each project has a default mode for new worktrees.

## Git and pull requests (host features)

- Fetch and push the worktree's branch with your credentials on the Mac; the sandbox never gets them.
- Pushes go only to the worktree's own branch and are never forced.
- Pull requests on GitHub: open, view, check CI, comment (uses your `gh` login).
- Git panel on each worktree: what is to push, what is new on origin, what is uncommitted.
- Per project: turn features on or off, and choose whether the agent's calls ask first.
- Per project *Git login*: use the Mac's defaults, one specific SSH key, or one `gh` account (for https remotes and pull requests). *Test connection* runs `git ls-remote origin` with it.

## Claude in the sandbox

- Log in once on the Mac; every sandbox starts Claude logged in (also a plain `claude` in any terminal).
- Per project: use the shared login or log in per sandbox.
- Default Claude model for every sandbox (Settings); `/model` still switches in a session.
- The login is never stored in the sandbox.

## Host commands (mounted worktrees)

- The agent can run approved commands on your Mac (builds, simulators, Docker, …) over MCP.
- Commands come from palettes in marketplaces: HostBridge's own (Flutter, Melos, Docker, iOS, Android) is on by default, team ones can be added.
- One *Commands* section per project: add palettes (suggested for the project first, also in monorepos), see updates, turn commands on or off, run one yourself; each palette folds to one line.
- Per command: run automatically, ask first, or deny.
- Long-running commands like `flutter run`: the agent hot-reloads with a key and stops them; they show on the worktree card with live output.
- Melos and npm scripts: only names the project defines; the approval shows what the script runs.
- The agent sees each command as its own tool, with a hint per palette (e.g. "Flutter runs on the Mac").
- Commands find your tools like your terminal does (HostBridge reads your login shell's `PATH` at start).
- The agent can ask for a new command; you run it once, keep it, edit it, or deny it.
- Project settings live in `.hostbridge/project.json` and only apply after you accept them.

## Approvals and audit

- Approvals appear in the web app, as Mac notifications, and in VS Code.
- Audit log of every command and host feature call, with filters.

## Editors

- Open a worktree in VS Code (mounted: its folder; isolated: over SSH into the sandbox).
- HostBridge checks that the SSH connection forwards nothing into the sandbox, and that VS Code won't hand your git credentials to it.
- VS Code extension: open Claude, switch worktree, create worktrees, approvals view, sandbox status.

## Finding things

- Search, filter (state, sandbox, mode) and sort worktrees; fold them into one row each.
- Search projects; `⌘K` jumps to any project or worktree.
- Deep links to a worktree; optional browser notifications; tab title shows waiting approvals.

## Planned

- Shared sandboxes: several worktrees in one sandbox, set up once by hand, chosen when creating a worktree; the project page becomes tabs (Worktrees, Sandboxes, Commands, Audit log, Settings); stopping a shared sandbox warns about the other worktrees it stops (phase 9).
- Dev tools in sandboxes: project toolchains installed automatically, templates for fast new sandboxes (phase 10).
- Docker as a second sandbox provider (phase 11).
