# HostBridge

Status: draft · 2026-12-02 · phases 0–8 implemented

## Overview

HostBridge is a TypeScript web app that runs AI coding agents (Claude) inside VMs, next to your project folders, and lets them run only the host commands you approve over a custom MCP server.

The problem: running an agent directly on the host gives it access to everything (SSH keys, other repos, cloud credentials, the local network). Running it in a fully separate VM is safe, but cuts it off from the host tooling a project needs (simulators, Docker, signing, hardware). HostBridge sits in between: the agent lives in a VM, and a narrow, auditable bridge exposes selected host commands.

**Goals**

- Add a project, link its folder, and get a working, auto-configured agent VM in one step.
- Mounted mode first: project folder shared between host and VM, agent confined to the VM.
- A HostBridge MCP server that exposes an allowlist of host commands per project.
- Command palettes that can be exported, imported and installed from a marketplace.
- Worktree lifecycle per ticket: one click creates a git worktree + its VM from a branch name; one click removes both when the ticket is done.
- OrbStack as the first VM provider, behind a provider interface so others can follow.
- Quality of life: open in VS Code, and a VS Code extension that opens the in-VM Claude terminal.

**Non-goals (for v1)**

- Providers other than OrbStack.
- A hosted or multi-user service; HostBridge runs locally on the developer's machine.
- Agent-initiated command requests (planned for phase 4).

## Core concepts

Six nouns make up the whole system; everything else is a relationship between them.

| Concept | What it is | Example |
| --- | --- | --- |
| Project | A host folder registered in HostBridge, plus its settings, VM binding and installed palettes | `~/dev/shop-app` |
| Worktree | A git worktree of a project; each gets its own VM so agents work in parallel without clashing. The project's main folder is modeled as its default worktree, so there is one code path | `shop-app@feature/login` |
| VM | A Linux machine where the agent (Claude Code) runs; created and managed by a provider | `hb-shop-app-login` |
| Provider | A backend that creates, starts, stops and mounts VMs | OrbStack (v1) |
| Mode | How the project files reach the VM: **mounted** (shared folder) or **isolated** (separate copy) | mounted |
| Command palette | A named, versioned set of host commands the agent may run via MCP | `ios-dev`, `docker-compose` |

A project has one or more worktrees; each worktree binds to at most one VM; each VM runs in exactly one mode; a project enables zero or more palettes.

## Architecture

One local daemon on the host does everything: it serves the web UI and API, runs the MCP server, executes approved host commands and drives the VM provider.

```mermaid
flowchart LR
  subgraph Host["Host (macOS)"]
    UI["Web UI<br/>React, in the browser"]
    VSC["VS Code<br/>HostBridge extension"]
    subgraph Daemon["HostBridge daemon (Node)"]
      API["API + SSE"]
      MCP["MCP server"]
      RUN["Command runner"]
      DB[("SQLite store")]
      PROV["VM provider"]
    end
    FOLDER["Project folder"]
    TOOLS["Host tools<br/>xcodebuild, docker, git, …"]
  end
  subgraph VM["OrbStack VM"]
    CLAUDE["Claude Code<br/>agent, treated as untrusted"]
    WS["/workspace"]
  end

  UI --> API
  VSC -- finds VM --> API
  VSC -- opens terminal --> CLAUDE
  CLAUDE -- "MCP + token" --> MCP
  MCP --> RUN
  RUN -- "argv, no shell" --> TOOLS
  API --- DB
  PROV -- orbctl --> VM
  CLAUDE -- edits files --> WS
  FOLDER <-. "only this folder is shared (mounted mode)" .-> WS
```

The VM sees the project folder and one network endpoint (the MCP server); all host access goes through the MCP server and the command runner, which checks the project's palettes first.

- **Web UI** — manage projects, VMs, palettes, approvals and the audit log.
- **Daemon** — Fastify API with live updates (SSE), MCP server, command runner, SQLite store.
- **VM provider** — a TypeScript interface; v1 implements it with OrbStack's `orbctl` CLI. Docker follows in phase 11; other providers (Lima, UTM, cloud VMs) can plug in behind the same interface later.
- **VS Code extension** — asks the daemon which VM belongs to the open folder and opens a terminal into it.

## Internal architecture

The daemon follows ports and adapters: business rules live in a pure TypeScript core, and everything that touches the outside world (HTTP, MCP, git, processes, VMs, SQLite) is an adapter behind an interface.

```mermaid
flowchart TB
  subgraph Inbound["Inbound adapters (apps/daemon)"]
    HTTP["REST API + SSE"]
    MCPA["MCP server"]
  end
  subgraph Core["packages/core — no Node imports"]
    UC["Use cases<br/>CreateWorktree, DeleteWorktree,<br/>RunCommand, ApproveRequest, InstallPalette, …"]
    POL["CommandPolicy"]
    DOM["Domain model + Zod schemas"]
    BUS["Domain events"]
  end
  subgraph Outbound["Outbound adapters"]
    PROV["SandboxProvider<br/>(OrbStack)"]
    GIT["GitPort"]
    PROC["ProcessRunner"]
    REPO["Repositories<br/>(SQLite / Drizzle)"]
    CFG["ProjectConfigStore<br/>(.hostbridge/project.json)"]
  end
  HTTP --> UC
  MCPA --> UC
  UC --> POL
  UC --> DOM
  UC --> BUS
  UC --> PROV
  UC --> GIT
  UC --> PROC
  UC --> REPO
  UC --> CFG
```

**Rules**

1. **Use cases are the only entry point.** The REST API and the MCP server are thin adapters: parse input, call a use case, map the result. No business logic in route or tool handlers. Both surfaces therefore behave identically.
2. **One policy service.** `CommandPolicy` is the single place that decides `allow`, `ask` or `deny` for a command in a project. `run_command`, per-command MCP tools and `request_command` all go through it.
3. **Everything external is a port.** `SandboxProvider`, `GitPort` (worktree add / remove / status / branch delete), `ProcessRunner` (argv execution with timeout, env allowlist, cwd lock), repositories and `ProjectConfigStore`. Tests use in-memory fakes for all of them.
4. **Domain events decouple side effects.** Use cases emit events (`CommandRunStarted`, `CommandRunFinished`, `ApprovalRequested`, `WorktreeStateChanged`, …) on an in-process bus. The audit log, SSE stream, desktop notifications and the VS Code approvals panel subscribe; the command runner knows none of them.
5. **Composition root.** `apps/daemon/src/main.ts` is the only place that wires concrete adapters to ports. Swapping OrbStack for another provider, or SQLite for a fake, is a one-line change there.

**Long-running operations are state machines**

Creating and deleting a worktree takes several steps that can fail halfway (git worktree created, VM fails to boot). Each worktree has an explicit state:

```mermaid
stateDiagram-v2
  [*] --> creating
  creating --> ready: all steps done
  creating --> failed: a step fails
  failed --> creating: retry
  failed --> deleting: clean up
  ready --> deleting: user deletes
  deleting --> failed: a step fails
  deleting --> [*]: all steps done
```

- `ready → failed` is also allowed (not drawn): a later isolation check that fails stops the sandbox and takes it out of service.
- Every step is idempotent (safe to re-run), so *retry* simply runs the sequence again.
- The completed steps are recorded, so *clean up* undoes only what exists.
- **Reconciliation on daemon start:** compare the database with reality (provider VMs named `hb-*`, `git worktree list`) and flag orphans in either direction in the UI instead of silently fixing them.

**Package boundaries (enforced in CI with dependency-cruiser)**

| Package | May depend on |
| --- | --- |
| `packages/core` | nothing (only `zod`) |
| `packages/providers` | `core` |
| `packages/guest` | nothing (plain Node script copied into sandboxes) |
| `apps/daemon` | `core`, `providers`, `guest` (and reads `marketplace/` at run time) |
| `apps/web` | `core` (types and schemas only) |
| `apps/vscode` | `core` (types and schemas only) |

`web` and `vscode` never import from `daemon`; they talk to it over HTTP using the shared schemas.

**Errors**

Use cases return typed domain errors (`CommandNotAllowed`, `ApprovalRequired`, `SandboxNotRunning`, `WorktreeDirty`, `InvalidArguments`, …), not raw exceptions. Each inbound adapter has one mapping function: REST to HTTP status + problem JSON, MCP to a tool error result with a readable message for the agent. Unexpected exceptions are logged with a correlation id and returned as a generic error.

## Mounted mode (primary focus)

In mounted mode only the project folder is shared between host and VM; the agent runs inside the VM and reaches the host solely through the HostBridge MCP server.

**How it works**

1. The user adds a project and picks its folder in the web app.
2. HostBridge detects the stack (package.json, pyproject, Gradle, Xcode project, devcontainer.json) and proposes a VM image, setup script and matching palettes.
3. The OrbStack provider creates the VM and mounts *only* that folder at a fixed path, e.g. `/workspace`.
4. A bootstrap script (run only after isolation is proven) installs Node, Claude Code from Anthropic's signed apt repository (key fingerprint pinned), the HostBridge guest agent, and the apt packages stack detection suggested (phase 10 adds the project's own toolchains, see *Dev tools in sandboxes*), then registers the `hostbridge` MCP server for the VM's default user (`claude mcp add --scope user hostbridge -- hostbridge-mcp`).
5. The user (or the VS Code button) opens a terminal in the VM with `claude` running in `/workspace`.
6. Edits made by the agent appear on the host instantly; the host IDE, git and tooling see the same files.
7. When the agent needs a host capability (build an iOS app, run `docker compose`, query a local DB), it calls an MCP tool; HostBridge checks the project's palettes and runs the command on the host.

**What the agent can and cannot do**

| | Inside the VM | On the host |
| --- | --- | --- |
| Read and write project files | Yes, via the mount | Only through allowed commands |
| Read other host folders, keys, credentials | No | No |
| Run arbitrary programs | Yes, within the VM | No; only palette commands |
| Network | Outbound internet as configured | Only the HostBridge MCP endpoint |

**Caveat — OrbStack default mounts.** OrbStack Linux machines share the whole macOS user folder by default (`/Users`, `/mnt/mac`), and can reach the host network via `host.orb.internal`. Mounted mode must remove both, or it isn't isolated at all.

**Resolved (phase 0):** HostBridge creates [isolated machines](https://docs.orbstack.dev/machines/isolated): `orbctl create --isolated --isolate-network --mount <project>:/workspace ubuntu hb-<slug>`. An isolated machine has no `/mnt/mac`, cannot run `mac` commands, cannot reach the macOS host over the network and gets no SSH agent; `--mount` shares only the project folder. After creating, the provider reads the machine's config back and deletes it again if isolation was not applied. Then an isolation probe runs inside the machine and the worktree only becomes `ready` if the probe proves that `/workspace` is the only host folder it can see. OrbStack's own caveat applies: all machines share one Linux kernel, so this is not a boundary against kernel exploits.

## Worktree lifecycle

Each ticket gets its own git worktree and its own VM, created from a branch name in one click and removed completely in one click when the ticket is done.

**Create (from a branch name)**

This section describes mounted worktrees; isolated ones skip the host folder and seed a clone in the sandbox instead (see *Isolated mode*).

1. The user enters a branch name (new or existing) on the project page, or in the VS Code extension.
2. HostBridge runs `git worktree add` on the host at `<project>/../<project>.worktrees/<branch>` (a `/` in the branch becomes `-`; a per-project location is not configurable yet). A new branch starts from `develop` when the repository has one (local, else `origin/develop`), otherwise from the default branch.
   The worktree's `.git` file points into the main repository's `.git` folder, so that folder is mounted into the worktree's sandbox at the same path. The isolation probe allows exactly these two mounts. The agent in a branch sandbox can therefore write the shared git metadata, which is why every host git call is hardened (see *Security model*).
3. It creates a VM for that worktree with the project's settings, mounts the worktree folder at `/workspace`, runs the bootstrap script and installs the project's palettes.
4. The worktree shows up in the web UI with *Open in VS Code* and *Open Claude* buttons.

**Delete (after finishing the ticket)**

1. HostBridge checks the worktree first and shows what would be lost: uncommitted changes, untracked files, commits not pushed to any remote, and whether the branch is merged.
2. After the user confirms, it stops and removes the VM, revokes its MCP token, runs `git worktree remove` and `git worktree prune`, and deletes the worktree folder.
3. Optional: delete the local branch (ticked by default when none of its commits exist only on it) and the remote branch (ticked by default only when the branch is merged). The local branch is deleted with `git branch -D` after checking again that no commits exist only on it; git's own `-d` asks whether the branch is merged into the main folder's checkout, which a fresh branch often is not.
4. Command logs and the audit trail for that worktree are kept, marked as archived.

Deleting is blocked while a command from that worktree is still running or waiting for approval. "Commits not pushed" means commits that exist only on this branch (on no other branch and no remote), so deleting the branch would lose them; deleting anyway needs an explicit "discard" tick. A project with branch worktrees can only be removed after they are deleted.

On daemon start and every minute, the web UI shows a reconciliation of records against reality (sandboxes named `hb-*` without a record, records whose sandbox is gone, git worktrees under `<project>.worktrees` without a record). Nothing is fixed automatically.

Both flows run as the worktree state machine described under *Internal architecture*: a failed step leaves the worktree in `failed` with the option to retry or clean up, never in a half-created state the UI doesn't know about.

## Isolated mode (phase 6)

In isolated mode nothing is shared: the sandbox holds its own clone of the repository in `/workspace`, runs and tests the code itself, and reaches the host for exactly one thing: git, run by the host with the host's credentials.

**Mode is chosen per worktree.** The new-worktree field has a *Mounted | Isolated* switch, preset from the project's default mode (project settings). The main folder is always mounted: it *is* the host folder. A worktree keeps its mode for life; to change it, delete it and create it again (the branch survives).

|  | Mounted | Isolated |
| --- | --- | --- |
| `/workspace` in the sandbox | the host folder, mounted | a git clone inside the sandbox |
| Host folder | `<project>.worktrees/<branch>` (git worktree) | none |
| Branch may also be checked out on the host | no (git forbids it) | yes |
| Host commands (palettes, `request_command`) | yes, per palette policy | **off**: the sandbox runs its own code |
| Git with the host's credentials | `git-host` palette commands (phase 7: the Git feature, like isolated) | `git_fetch` / `git_push` MCP tools and *Fetch* / *Push* buttons |
| Isolation probe | only `/workspace` (+ the main `.git`) is a host mount | **no** host mount at all |
| Editing | host VS Code on the host folder | the Claude terminal; *Open in VS Code* is not offered (see below) |
| Delete checks | git status of the host folder | git status inside the sandbox (start it if stopped) |

Why host commands are off: a host command would need the agent's code on the host and would then run it there (builds, scripts, compose files), which is exactly what isolated mode avoids. A worktree that needs host tools uses mounted mode.

**One code path, two workspace strategies**

Both modes are the same worktree state machine, sandbox, relay, Claude login and UI. What differs lives in one place, `packages/core/src/sandbox/workspace.ts`:

- `sandboxMounts(worktree)`: mounted → the worktree folder at `/workspace` plus the main `.git`; isolated → none.
- `probeExpectation(worktree)`: which host mounts the isolation probe must find. Mounted: exactly those mounts; isolated: none, and `/workspace` must not come from the host.
- Provisioning steps: mounted runs `git.worktree` first; isolated runs `workspace.seed` last (after the bootstrap).
- `hostCommandsAllowed(worktree)`: mounted only. `list_commands`, `run_command`, `request_command` and per-command tools all check it.
- Inspection for the delete dialog: the host's git (mounted) or the sandbox's git (isolated); both return the same `WorktreeInspection`.

`Worktree` gains `mode`; `hostPath` is `null` for isolated worktrees, and every caller handles that (lookup by folder, search, reconcile, *Open in VS Code*).

**Moving code: git bundles over the provider**

The sandbox cannot reach the host, so the host starts every transfer through the provider (`orbctl run` with stdin/stdout streamed to a file). A git bundle is pure data: the host never runs a program from the sandbox to read it.

```mermaid
flowchart LR
  subgraph Host
    O["origin<br/>(GitHub, host credentials)"] <-- "fetch / push" --> R["Host repo"]
  end
  subgraph VM["Sandbox (isolated)"]
    W["/workspace<br/>own clone"]
  end
  R -- "bundle in (stdin)" --> W
  W -- "bundle out (stdout)" --> R
```

| Action | Who starts it | What happens |
| --- | --- | --- |
| Seed (provisioning) | HostBridge | Host runs `git fetch origin` (if it fails, it uses what it has), bundles `refs/remotes/*` plus the branch's start, streams it in; the sandbox runs `git init`, fetches the bundle (`refs/remotes/*` keep their names, so `origin/develop` exists in the sandbox) and checks out the branch with the same rules as mounted mode: an existing branch as it is, a remote-only branch tracking `origin/<branch>`, a new branch from `develop` (else the default branch) |
| Fetch | Agent (`git_fetch`, runs without asking) or the *Fetch* button | Host runs `git fetch origin --prune`, then sends only what the sandbox lacks (a bundle that excludes the commits the sandbox already has) and sets the sandbox's `refs/remotes/*` to the host's. The agent merges or rebases itself |
| Push | Agent (`git_push`, asks the user first) or the *Push* button | The sandbox writes a bundle of its branch to stdout; the host verifies it, fetches it into `refs/hostbridge/<worktree>/head` (hidden: not a branch, not a remote; removed with the worktree) and pushes that to `origin` **as the worktree's branch only**, never forced. The head the sandbox reports is only a claim: it is pushed directly only when it is reachable from refs the sandbox was given (`refs/remotes/*`, tags, its own `refs/hostbridge/<worktree>/*`); otherwise the commits must come as a bundle, and every prerequisite of that bundle must be reachable from those refs, so a sandbox cannot make the host push (or later sync back) a host-only commit such as another local branch. Then the sandbox's `origin/<branch>` is updated; if only that follow-up fails, the push is still reported as done, with a warning to fetch. A rejected push (someone else pushed) tells the agent to fetch and rebase |
| Status | Every Fetch/Push, *Refresh*, and when the card opens | The sandbox reports branch, head, commits ahead of / behind `origin/<branch>`, commits on no remote, changed and untracked files, plus commits on its other branches (or a detached HEAD) on no remote and stashes. Untrusted, shown for information only, and never used to pre-tick deleting the remote branch |

- Delete checks count everything only the sandbox has: uncommitted and untracked files, the branch's commits on no remote, commits on other branches or a detached HEAD, and stashes. If any of it cannot be counted, nothing is promised and deleting needs the discard tick.
- Git calls that write refs (fetch, push, bundle fetch, hidden-ref cleanup, worktree add/remove, branch delete) run one at a time per host repository (`withRepoLocks`, a decorator on the git port), because every worktree of a project shares that repository and git locks refs. Reads stay parallel.
- The sandbox record's fields are updated one at a time (isolation report, git state, guest user), so a git refresh and an isolation check never undo each other.
- In the sandbox, `origin`'s URL is `hostbridge://origin`, served by a tiny remote helper that only prints "use the git_fetch / git_push tools or the HostBridge buttons". So a plain `git push` fails with an explanation instead of a confusing error.
- Bundles from the sandbox are treated like a fetch from a stranger: size limit (`HB_BUNDLE_MAX_MB`, default 500), `git bundle verify`, only `refs/heads/<the worktree's branch>` is taken, `transfer.fsckObjects` on, plus the usual hardening (no hooks, no filters, no repo-local `credential.*`/`url.*`/`core.sshCommand`/signing settings for the push). Nothing is checked out on the host. Known limit: a hand-made bundle could name a host commit as a parent without listing it as a prerequisite; that needs the full id of a commit the sandbox was never shown.
- Pushes are recorded in the audit log like host commands (`git_push`, palette `hostbridge`), and the agent's pushes wait in the normal approvals list. Auto-approved pushes are not offered yet.
- Not chosen: the sandbox as a live git remote (`ext::orb … git-upload-pack`). It needs the `ext::` transport that HostBridge refuses on purpose, and it would run the sandbox's own `git-upload-pack`, which the agent can replace.

**Git credentials: none in the sandbox**

- No token, no `~/.git-credentials`, no credential helper, no `origin` URL with credentials and no SSH agent (the isolation probe fails if one is visible).
- Only `user.name` and `user.email` are copied from the host's global git config, so commits carry the right author. Commits are not signed in the sandbox; signing keys stay on the host.
- Private submodules and private git dependencies are not supported in the sandbox. If that changes later: a narrow, read-only per-project token handed out over the relay by a credential helper for allowed hosts only, like the Claude login.

**Editing an isolated worktree**

The way in is the Claude terminal (web *Open Claude*, VS Code *Switch Worktree…*, which opens the terminal in the current window). *Open in VS Code* over SSH comes in phase 7 (see *Isolated mode follow-ups*): VS Code can bridge git credentials and the SSH agent into remote windows, so it needs host-side checks first.

**UI**

- Every worktree row has a mode badge: *Mounted* (folder icon, neutral) or *Isolated* (padlock icon, in its own violet, which no state colour uses); isolated cards also carry a violet edge. The list filter gets *Mounted* / *Isolated* chips once a project has an isolated worktree.
- The new-worktree field gets the *Mounted | Isolated* switch (preset from the project's default) with a one-line explanation of the chosen mode and a *Make … the default* link. In isolated mode, branches checked out on the host stay selectable; a mounted pick of such a branch offers *Use an isolated sandbox* instead.
- An isolated card shows a *Git* panel instead of the folder: `3 commits to push · 2 new on origin · 4 uncommitted`, with *Fetch*, *Push <branch>* and *Refresh*; the folded row shows the short form (`↑3 ↓2 ±4`). It has no *Open in VS Code*, and its facts say *Host commands: off*.
- The delete dialog for an isolated worktree counts what lives only in the sandbox (changes, commits on no remote) and offers to push first. A stopped sandbox cannot be checked: start it from the dialog, or tick discard.

**Not in phase 6:** VS Code over SSH, host features as a general concept, auto-approved pushes (all phase 7); the Docker provider (phase 11: its containers can reach services on the Mac's localhost, so it needs its own network design); an isolated main folder.

## Isolated mode follow-ups (phase 7)

Phase 6 made isolated mode work end to end with the Claude terminal as the only way in. Phase 7 collects what using it shows is missing. Status: host features (Git in both modes, Pull requests), the *Host features* panel, the `git-host` retirement, tags in bundles and the refresh on start are built; *Open in VS Code (SSH)* is built too (spike done); `pnpm phase7:check` and the manual window check are pending.

**1. Open in VS Code over SSH (built; manual check pending)**

A terminal is not enough for reviewing diffs, navigating and editing by hand, so isolated cards get a *VS Code* button again: `vscode://vscode-remote/ssh-remote+<machine>@orb/workspace` (OrbStack's ssh config, which it includes in `~/.ssh/config`, answers `<machine>@orb` for isolated machines too; VS Code needs the *Remote - SSH* extension). The VS Code extension offers the same from *Switch Worktree…* and *New Worktree…*.

While such a window is connected, VS Code is a channel between the sandbox and the Mac. What can leak, and the counter-measure:

| Risk while the window is open | Counter-measure |
| --- | --- |
| VS Code's git credential bridge (`GIT_ASKPASS` via an IPC socket in the sandbox) answers git's credential questions from the Mac, silently if signed into GitHub in VS Code. The agent runs as the same user (and can usually `sudo`), so it can use the socket too | Checked **before** a window opens, on every path: the daemon reads the Mac's VS Code user settings (`HB_VSCODE_USER_DIR`): the default profile and every profile VS Code lists in `globalStorage/storage.json` that has its own settings. Unlisted folders under `profiles/` are skipped; if the list cannot be read, every folder counts and refuses to hand out the connection while `git.terminalAuthentication` or `github.gitAuthentication` is not `false` (VS Code's default is on; an unreadable file counts as on). The extension (Mac side of the window, `extensionKind: ui`) offers to turn both off for all windows before opening, and checks again inside an open sandbox window; if the sandbox's own workspace settings turn one back on, it tells you to close the window |
| SSH agent forwarding (`ForwardAgent yes` in the user's or OrbStack's ssh config), X11, or a `RemoteForward` to a Mac port | Before handing out the connection, the daemon reads the Mac's effective config (`ssh -G <machine>@orb`) and refuses if anything is forwarded into the sandbox. The sandbox cannot change that config. OrbStack's default (checked on a Mac): `ForwardAgent no` |
| Settings in the sandbox (`~/.vscode-server/data/Machine/settings.json`) can override the user's for the git extension running there; the agent can switch the bridge back on | Open: the extension checks the user's settings on the Mac, which the sandbox cannot change, but a machine-level override is not ruled out. Follow-up: no `sudo` for the sandbox user in isolated mode, and root-owned VS Code machine settings in the sandbox. Until then, being signed out of GitHub in VS Code removes the silent path |
| Anything that slipped through stays after the window closes | The isolation probe runs again when the window closes |

Residual risk, said in the UI on first use: while the window is open, a compromised sandbox can use whatever VS Code itself exposes to the remote side. Terminal-only stays the stricter option.

Spike result (OrbStack 2.2.5): `ssh <machine>@orb` reaches isolated machines through OrbStack's proxy, as user `<machine>`, with `ForwardAgent no` and no agent in the session. Still to try by hand: whether the two settings stop credentials reaching the sandbox (`git push` to an https remote from the window's terminal).

**2. Host features instead of host commands (decided)**

Isolated sandboxes keep getting no host commands at all: no palettes, no `request_command`, no argv the agent or a palette author can shape. What they may use on the Mac is a short list of **host features**: capabilities HostBridge itself implements, where the Mac holds the secret and does the work, and the sandbox only gets the result. Their promise is simple to state: *an isolated sandbox runs no program of anyone's choosing on the Mac and never sees a credential.*

| | Host commands (palettes) | Host features |
| --- | --- | --- |
| Written by | Palette authors, the agent (`request_command`) | HostBridge |
| What runs on the Mac | Any argv template | Fixed code paths in HostBridge (argv built by HostBridge, typed inputs) |
| Secrets | The command uses whatever the host has | Held by the feature on the Mac; the sandbox never gets them |
| Mounted worktrees | Yes | Where the feature says so |
| Isolated worktrees | Never | Yes |

Considered and dropped: two command lists per mode, a mode toggle per palette, a `projectFiles` flag per command. All three would let configurable host programs into isolated sandboxes again, and each needs care that a command really does not touch project files.

Shape in the code (as built):

- `packages/core/src/features/`: `host-feature.ts` (the `HostFeature` / `FeatureTool` interfaces; a tool's input is a zod schema, from which validation and the agent's JSON schema both come), `registry.ts` (one factory per feature), `git/` (the feature plus the `WorkspaceGit` strategy: `MountedWorkspaceGit` uses host git directly, `IsolatedWorkspaceGit` moves bundles), `pull-requests/` (the feature and the GitHub remote parser).
- `packages/core/src/usecases/host-features.ts`: the runner every call goes through (enabled, mode, input, approval, audit row with palette `feature:<id>`, one git operation per worktree at a time).
- Ports: `PullRequestPort` (adapter `GhPullRequests`, the `gh` CLI in an empty folder, argv built by HostBridge, text on stdin); `GitPort` gained `remoteUrl` and branch-tracking pushes.
- HTTP: `GET/PUT /api/projects/:id/features`, `POST /api/worktrees/:id/tools/:tool` (the user's buttons; audited, no approval), `POST /api/worktrees/:id/git/refresh`, `GET /api/worktrees/:id/pull-request`.

Design as decided:

- `HostFeature` in core: id, name, description, the modes it serves, its MCP tools (name, input schema, handler), each tool's default approval (`auto` / `ask`), and whether it is on by default.
- A project setting per feature: on/off and an approval override per tool (stored locally like the shared Claude login, not in `project.json`, which the agent can edit). Every call goes into the audit log, and `ask` tools use the normal approvals list.
- The MCP tool list of a sandbox is: host commands (mounted only) + the tools of the features enabled for its mode + `get_project_config`.
- The web UI gets a *Host features* panel on the project page (next to *Host commands*, which says it applies to mounted worktrees only), with the mode each feature serves.

Features:

| Feature | Tools | Modes | Status |
| --- | --- | --- | --- |
| **Git** | `git_fetch` (auto), `git_push` (ask; only the worktree's branch, never forced) | both | phase 6 built it for isolated worktrees, hard-coded; phase 7 moves it into the `HostFeature` shape (auto-approved pushes possible) and adds mounted worktrees, replacing the `git-host` palette |
| **Claude login** | (delivered over the relay at start, not an MCP tool) | both | phase 3; listed here so the panel shows everything the host provides |
| **Pull requests** (GitHub) | `pr_create`, `pr_view`, `pr_checks`, `pr_comment` for the worktree's branch (see below) | both | phase 7 |
| Package registries (idea) | a host-side proxy that adds the registry token to requests for private npm/pub/Maven packages | both | later |
| Open in browser (idea) | `open_url` for http(s) URLs, after asking | both | later |

**Pull requests feature (GitHub, decided)**

After `git_push` the agent can open and follow the pull request of its own branch, with the user's GitHub login on the Mac. The loop commit → `git_push` → `pr_create` → `pr_checks` → fix → push runs without any credential in the sandbox; merging stays a human action.

| Tool | Does | Agent input | Default approval |
| --- | --- | --- | --- |
| `pr_create` | Opens a pull request from the worktree's branch | title, body, draft (bool); base defaults to the branch the worktree started from (`baseBranch`, e.g. `develop`), else the default branch | ask |
| `pr_view` | The branch's pull request: number, URL, state, draft, review decision, reviews and review comments (text) | none | auto |
| `pr_checks` | CI checks of that pull request: name, state, conclusion, link to the log | none | auto |
| `pr_comment` | Adds a comment to that pull request | body | ask |

- **Scope is fixed by the channel:** the repository is the project's `origin` (parsed from its URL; GitHub only, `github.com` or a configured GitHub Enterprise host), the head is the worktree's branch. The agent cannot name another repository, branch or PR number. No merge, close, label, reviewer or settings tools.
- **On the Mac:** `gh` with the user's existing `gh auth` login, argv built by HostBridge (`gh pr create --repo <owner/repo> --head <branch> --base <base> --title <title> --body-file - [--draft]`, `gh pr view <number> --repo … --json …`, `gh pr checks …`), title and body as data (body on stdin), no shell. `gh` runs with a minimal environment and its config dir only; nothing from the repository is read. The worktree's pull request is found with `gh pr list --head <branch>`, which also matches same-named branches in forks, so only a pull request whose head is in the repository itself (`isCrossRepository` false, same owner) counts; the agent can never view, comment on or report a stranger's pull request. If `gh` is missing or not logged in, the tools say so and the *Host features* panel shows how to fix it (`gh auth login`).
- **Back to the sandbox:** text and URLs only; sizes capped (bodies and comments shortened, at most 50 checks). Never a token.
- **Before `pr_create`:** the branch must exist on `origin` (pushed); otherwise the tool says to run `git_push` first. A second `pr_create` for a branch that already has an open pull request returns that one.
- **Mounted worktrees** get the same tools (the scope is still their branch and `origin`).
- **UI:** the worktree card shows the pull request (number, state, checks summary, link) once one exists; the audit log records every call; `ask` tools appear in the approvals list with title and body.
- Other platforms (GitLab, Azure DevOps) can follow behind the same tools later.

**3. Git for mounted worktrees too (decided)**

The Git feature serves both modes, so fetching and pushing look and behave the same everywhere, and no sandbox needs a palette to reach the remote.

| | Mounted | Isolated |
| --- | --- | --- |
| `git_fetch` | `git fetch origin --prune` in the host repository; the worktree shares its `.git`, so `origin/*` is up to date in `/workspace` at once (no bundle) | as in phase 6: host fetch, then a bundle of what the sandbox lacks |
| `git_push` | pushes `refs/heads/<branch>` of the host repository to `origin` as the same branch, never forced | as in phase 6: bundle out, hidden ref, push |
| Git panel on the card | ahead / behind / uncommitted, read with host git from the worktree folder | as in phase 6, reported by the sandbox |

- Same rules in both modes: only the worktree's own branch, never forced, `ask` by default (overridable per project), audit log, rejected pushes tell the agent to fetch and rebase. The main folder's sandbox has no branch of its own: it gets `git_fetch` only.
- Mounted pushes run the hardened host git, including the remote checks (no repo-local credential helper, `core.sshCommand`, `url.*` or non-https/ssh remotes). That is stricter than the `git-host` palette, which tolerated a repo-set credential helper.
- **Git login per project.** A repository can need a different login than the Mac's default (a work key, a second GitHub account). The project page has a *Git login* setting, stored locally in SQLite (`projects.git_auth`, not in `project.json`), with three kinds: `default` (nothing changes), `ssh` (a private key inside the user's home folder) and `gh` (a `gh auth` account). It is applied by the daemon only to host remote calls (fetch, push, remote branch delete, the *Test connection* `ls-remote`):
  - `ssh`: `GIT_SSH_COMMAND='ssh -i <key> -o IdentitiesOnly=yes -o BatchMode=yes'`. The key path must be absolute or `~/…`, match a conservative character set, resolve (symlinks included) to an existing file inside the home folder, and contains no quote; it is checked again on every call. Only that key is offered, so a key loaded in `ssh-agent` works and passphrase prompts never happen (`GIT_TERMINAL_PROMPT=0`). https remotes ignore it.
  - `gh`: for https remotes, a one-shot `credential.https://<host>.helper` (an empty entry first drops other helpers) that answers with the token from `gh auth token --user <account> --hostname <host>`, passed in the environment of that one git process, never in argv or a file. Pull requests run `gh` with the same token (`GH_TOKEN` / `GH_ENTERPRISE_TOKEN`), so `gh`'s active account never changes. ssh remotes ignore it.
  - The repository's own `core.sshCommand` and `credential.*` stay refused (above): the setting only counts when the user made it in HostBridge. A missing key or `gh` login fails the call with a message saying what to fix, before git starts.
- **`git-host` is retired:** its only commands are `git_push` and `git_fetch`, which the feature replaces. Stack detection stops suggesting it; it leaves the built-in palettes; projects that have it installed see a notice with an *Uninstall* button, and its commands are no longer exposed as MCP tools (feature tool names are reserved, like `list_commands`, so no palette can shadow them).

**4. Smaller findings**

- Bundles carry tags too (`refs/tags/*`, same checks), so `git describe` works in the sandbox. *Built.*
- The sandbox's default user can `sudo`; anything inside the sandbox (settings, files, the guest agent) is the agent's to change. Every check stays on the host side.
- The git state refreshes when a card opens, after every fetch or push, and when a sandbox starts (*built*). Refreshing when the agent commits (the relay could tell) is left for later.
- Known limit: the sandbox's status lists every remote-tracking ref and tag, and sandbox output is capped at 4 MB. A repository with roughly 60,000+ refs would cut the list off, and every isolated git operation would then fail with "git status could not be read" (it fails closed, nothing is lost). Fix when it matters: write the ref list to a file (`stdoutFile`) like bundles.

## Command palettes, reworked (phase 8)

Decided and built 2026-12-02 (the Flutter keys check on the Mac is pending). Host commands are the reason mounted mode exists, and today they don't carry the daily Flutter work: no `flutter test`, no Melos, no `flutter attach`, and the agent often doesn't find what is there. The model also has one layer too many (built-ins seeded into a library, the library, marketplaces) and the UI is spread over two pages. Phase 8 fixes content, model and UI together. Nothing is released yet, so formats change freely and old data is not migrated.

**What changes, in short**

| | Today | Phase 8 |
| --- | --- | --- |
| Where palettes come from | Built-ins seeded into a global library at start; marketplaces import into the same library | **Marketplaces only.** HostBridge ships its own marketplace in this repo (`marketplace/`), on by default; more can be added (git, folder). No library page |
| Installing | Library version → project | Marketplace version → project, pinned by content hash. A single file can still be installed directly |
| Long-running tools | Impossible: every run ends at its timeout | **Background commands**: start, read output while running, send declared keys, stop (`flutter run`/`attach` with hot reload, watchers, dev servers) |
| Allowed values | Fixed `enum` or `pattern` | Also **values read from the project**, e.g. Melos scripts |
| Agent discovery | `list_commands` + `run_command`; per-command tools off | Per-command tools **on by default**; each palette adds a one-line hint to the MCP instructions |
| UI | *Palettes* page (library, import, marketplaces) + project sections | One **Commands** section per project (everything the agent can run, where it comes from, settings, updates, *Add palette*), *Marketplaces* in settings, running commands on the worktree card |

**1. Marketplaces only (no library)**

- The HostBridge marketplace is a folder in this repo, `marketplace/` (`index.json` + `palettes/<id>-<version>.json`), read from disk; it updates with HostBridge. It is listed like any source, can be turned off but not removed. Other sources stay as built (git repository or folder, `index.json`).
- **Installing** writes a reference into `.hostbridge/project.json` and keeps the palette's content in a local store keyed by its SHA-256 (the old library table, now internal, never shown as a list):

  ```json
  { "schemaVersion": 2,
    "palettes": [{ "id": "flutter", "version": "2.0.0", "source": "hostbridge", "sha256": "9f2c…" }],
    "commands": [], "overrides": {}, "mcp": { "commandTools": true } }
  ```

  The hash pins the content: if a source later serves different content under the same version, it is refused. A teammate opening the project gets the palette from the same source (the HostBridge marketplace is always there; for others, HostBridge says which source to add).
- **Install from file** (or URL, clipboard) stays, for palettes outside any marketplace: same preview, stored the same way, `source: "file"`.
- **Updates**: a newer version in a source shows on the project's Commands section with the diff; a change to `exec`, `params`, `env`, `kind`, `input` or the approval needs the user's OK, as today. Never applied automatically.
- Retired: `seedBuiltins`, `packages/palettes`, the *Palettes* page, *Export as palette* of single library palettes (exporting a project's whole command set stays).

**2. Background commands**

A command with `"kind": "background"` keeps running after `run_command` returns:

```json
{ "id": "flutter_run", "kind": "background",
  "description": "Start the app on a device with hot reload; keep it running",
  "exec": ["flutter", "run", "-d", "{{device}}"],
  "params": { "device": { "type": "string", "pattern": "[A-Za-z0-9._:-]{1,100}" } },
  "ready": "Flutter run key commands",
  "input": { "r": "hot reload", "R": "hot restart", "q": "quit" },
  "maxDurationSec": 28800, "approval": "ask" }
```

- **Start** (`run_command`): approved like any command. Returns when `ready` (a regex on the output) matches, the process ends, or after `timeoutSec`, with `runId`, `status: running | finished` and the output so far.
- **While running**: `get_command_log(runId, offset)` (exists) reads new output; **`send_command_input(runId, key)`** writes one of the declared `input` keys and nothing else (no approval: the keys were approved with the command); **`stop_command(runId)`** ends it (TERM, then KILL). `list_running_commands` shows what runs in this worktree.
- **Limits**: `maxDurationSec` (default 8 h, max 24 h); at most 3 running per worktree; stopped when the worktree is deleted, its sandbox stops, or the daemon exits (runs left over from a crash are marked interrupted on start). Output kept as a capped ring buffer (oldest dropped, offsets stay valid).
- **UI**: running commands show on the worktree card with live output, the declared keys as buttons (*Hot reload*), and *Stop*. The audit log records start, each key sent and the end.
- **Spike first** (on the Mac): does `flutter run`/`attach` take keys from a pipe (no TTY)? If not, run it under a pseudo-terminal (`script`, as the Claude sign-in does) or use `--machine` (JSON over stdin: `app.restart`); the palette format stays the same either way.

**3. Values read from the project**

A string param may take its allowed values from the project: `"valuesFrom": "melos-scripts"`. Providers are a fixed list in HostBridge (strategy registry, not a format a palette can extend), each reading one file in the worktree:

| Provider | Reads | Values |
| --- | --- | --- |
| `melos-scripts` | `melos.yaml` `scripts:`, or `pubspec.yaml` `melos: scripts:` (Melos 7) | script names, with their command for the approval dialog |
| `npm-scripts` | `package.json` `scripts` | script names, with their command |

- Read when the agent lists commands (the tool schema gets the `enum`) and again when it runs; a value not in the list is refused.
- These files are agent-writable in mounted mode, so the script *body* is the agent's too: commands with `valuesFrom` default to `ask`, and the approval shows the script's current body (*melos run test → `flutter test --coverage`*). Approving trusts that body, like any build that runs project code. Documented in the palette description.

**4. Agent discovery**

- `mcp.commandTools` defaults to **true**: every enabled command is its own MCP tool (`flutter_test`, `melos_run`) with its schema, so the agent sees them like any other tool. `list_commands`/`run_command` stay.
- A palette may set `agentHint` (one sentence, e.g. *"Flutter and Dart are not installed in this sandbox: use flutter_test, flutter_analyze and melos_run, which run on the Mac."*). Hints of installed palettes go into the MCP server instructions, so the agent reads them at the start of every session.

**5. Content (HostBridge marketplace, first version)**

- `flutter` 2.0.0: `flutter_doctor`, `flutter_devices`, `flutter_emulators`, `flutter_emulator_launch`, `flutter_pub_get`, `flutter_analyze`, **`flutter_test`** (unit and widget tests; optional test path, `--name` filter, coverage flag), `flutter_integration_test`, `flutter_build`, **`flutter_run`** and **`flutter_attach`** (background, `r`/`R`/`q`), `build_runner` (`dart run build_runner build --delete-conflicting-outputs`), `flutter_clean`. The description no longer sends tests to the sandbox (it has no Flutter until phase 10).
- **`melos`** 1.0.0: `melos_bootstrap`, `melos_list`, `melos_run` (script from `melos-scripts`, `ask`), `melos_clean`.
- `android-dev`, `ios-dev`, `docker-compose`, `browser-open`, `diagnostics`: moved over, reviewed; `docker compose logs -f` as a background command.
- Stack detection suggests palettes from the marketplaces: `melos.yaml` or `melos:` in `pubspec.yaml` → `melos`; `pubspec.yaml` → `flutter`; and so on. Suggestions show in the Commands section with *Install*.

**6. UI**

- **Project → Commands** (mounted worktrees only, as today): one list of everything the agent can run, grouped by palette and then *Project commands*. Per command: on/off, approval (*auto / ask / deny*), defaults, a *Run* button for the user, and where it comes from (`flutter 2.0.0 · HostBridge`). Per palette: update chip with diff, *Remove*. Pending command requests at the top of the section. **Add palette** opens a browser over all marketplaces (search, suggested for this project first, preview with warnings and diff, *Install*).
- **Settings → Marketplaces**: the HostBridge marketplace (on/off) and added sources (add, refresh, remove).
- **Worktree card**: running background commands (see 2).
- `.hostbridge/project.json` changes from the agent still wait for review; the review shows the same Commands view, before and after.

**No migration**

Nothing is in production yet, so there is no migration: `project.json` v1 files are refused with a clear message (*remove the palettes and install them again*), and the old library table is dropped. Dev setups start fresh.

**Code shape (as built)**

- Core:
  - `PaletteStore` port (content by SHA-256) and a `ContentHasher` port.
  - `palette-sources.ts`: reading indexes and palettes, and loading what a project pinned, also from its source on a teammate's first open.
  - `palettes.ts`: preview, install, uninstall, updates. `marketplace.ts`: sources, including `ensureBuiltinSource` and on/off, and the catalog. The project.json writer is shared (`configWriter`).
  - `ProjectValueReader` port: the daemon's `FileProjectValues` reads `melos.yaml`, `pubspec.yaml` (`melos:`) and `package.json` through the folder inspector, so it cannot follow a symlink out of the worktree, and size-capped. It uses a small reader for Melos script maps, since there is no YAML dependency.
  - `background-runs.ts`: a registry of running entries with an `OutputBuffer` (1 MB ring, absolute offsets), on a `ProcessSupervisor` port. The daemon's `NodeProcessSupervisor` runs one process group per command, merges stdout and stderr, and stops with TERM then KILL after 5 s.
  - `commands.ts` has one run path for the agent and the user, and branches once on `kind`.
- MCP: `send_command_input`, `stop_command`, `list_running_commands` (mounted only, reserved names); instructions built from palette hints.
- Web:
  - `CommandsSection` (`Commands.tsx`) replaces the *Host commands*, *Palettes* and *Command requests* sections. Per command it has a *Run…* form for the user: no approval, audited as `user`.
  - `PaletteBrowser`: marketplaces or a file/URL, with a review before install.
  - `MarketplacesPanel` in Settings.
  - `RunningCommands` on the worktree card: live output, the declared keys as buttons, *Stop*.
  - The *Palettes* page and `packages/palettes` are gone.

**Decided while building**

- **Background start without `ready`:** returns after about 1.5 s, so a failed start still shows. With `ready`, it returns when the pattern shows, the process ends, or after `timeoutSec`, while the command keeps running.
- **Keys:** each key sent is also written into the run's output (`[HostBridge] sent r: hot reload`), so the log shows when a reload happened.
- **Stack detection and monorepos:**
  - Flutter (`pubspec.yaml`) and Melos (`melos.yaml`) are found up to three levels deep, so `apps/shop/pubspec.yaml` counts. Every other rule looks at the top folder only, so a Flutter app's `android/` and `ios/` folders don't make it a Gradle or Xcode project.
  - Build, dependency and hidden folders, and symlinks, are skipped.
  - Melos 7 (scripts in `pubspec.yaml`) is found through the `melos-scripts` value provider.
  - Detection runs again when the palette browser opens, so projects added earlier get current suggestions.
- **Palettes fold** to one line in the Commands section (count, how many ask first, version, source, update), remembered per project.
- **Who may stop a run:** the agent may stop any background command of its own worktree, including one the user started. Both see the same runs.
- **Starting does not change git:** it only writes to the audit log and starts a process.
- **The Flutter keys check is still open** (`pnpm spike:flutter-keys` on the Mac). If `flutter run` ignores keys on a pipe, the supervisor runs it under a pseudo-terminal; the palette format stays the same.

**Open**

- Whether `flutter_run` should pick the device itself when there is exactly one.

## Shared sandboxes (phase 9)

Until now a sandbox *is* a worktree's machine: created with it, deleted with it (`sandboxes.worktree_id` is unique). That is the safest default, but it makes every ticket pay for a fresh machine, and it leaves no place for a one-time setup that the user does by hand (a toolchain, a license, a simulator image, a warm cache). Phase 9 makes the sandbox a thing of its own that belongs to the **project**; worktrees live *in* a sandbox. One worktree per fresh sandbox stays the default.

**Model**

- `Sandbox` gets `projectId`, `name`, `mode` (`mounted | isolated`, fixed for life, like a worktree's today), `keep` (survives its last worktree) and its own `state`; it loses `worktreeId` and `git`.
- `Worktree` gets `sandboxId` and `guestPath` (where it is inside the sandbox) and takes over `git` (the last known git state is per worktree, as the comment on `Sandbox.git` already admits).
- A worktree may only join a sandbox of its own mode: the isolation probe expects something different for each (a mounted sandbox must find exactly its mounts, an isolated one none).
- Provisioning splits in two. **Sandbox steps**, once per sandbox: `sandbox.create`, `sandbox.start`, `sandbox.verify`, `sandbox.bootstrap`. **Worktree steps**, per worktree: `git.worktree` (mounted) or `workspace.seed` (isolated), plus `workspace.link` (below). A worktree joining a ready sandbox runs only its own steps.
- Migration: one SQL step turns each existing sandbox row into `project_id = worktree's project`, `mode = worktree's mode`, `keep = false`, and sets `worktrees.sandbox_id` from `worktree_id`. Nothing is lost; 1:1 is just the case with one worktree.

**Where a worktree lives inside a shared sandbox**

- **Isolated (first):** the sandbox keeps one clone at `/workspace/.repo` (seeded once by a bundle, like today). Each worktree is `git worktree add /workspace/<slug> <branch>` of that clone: objects are shared, so the second worktree seeds in seconds and is small. The bundle, `refs/hostbridge/<worktree>/` and push logic of *Isolated mode* keep working per branch; only the working directory changes from `/workspace` to the worktree's `guestPath`. Agents and terminals start in `/workspace/<slug>`.
- **Mounted (second):** OrbStack mounts are fixed when the machine is created, and today each worktree has its own host folder mounted at `/workspace`. A shared mounted sandbox mounts one **per-sandbox parent folder** instead, `<project>.worktrees/<sandbox-slug>/`, at `/workspace`; worktrees of that sandbox are git worktrees below it (`<sandbox-slug>/<branch>`) and appear in the sandbox as they are created on the host. Sandboxes never share a parent folder, so one sandbox cannot see another's worktrees. Existing 1:1 mounted worktrees keep their layout (a one-worktree sandbox keeps mounting its folder at `/workspace` directly). Whether a parent-folder mount still passes the probe, and the main `.git` mount, are to be checked on the Mac.
- `sandboxMounts`, `probeExpectation`, `hostCommandsAllowed` and the delete inspection in `packages/core/src/sandbox/workspace.ts` take the sandbox as well as the worktree; the 21 callers of `getByWorktree` move to `worktree.sandboxId`.

**What sharing costs, said plainly (shown in the dialog and on the sandbox)**

- **Worktrees of one sandbox are one trust domain.** The agent in one can read and change another's files, its git config and the shared clone. That is the point of sharing, and it is the only boundary that goes away: the sandbox still reaches the host through nothing but the relay, and still holds no credentials. Per-ticket isolation therefore means a *new sandbox*.
- **MCP channels stay worktree-bound, but not as a security boundary between worktrees.** The relay still opens one socket per sandbox; the shim picks the worktree from its working directory, and the daemon checks that the folder belongs to a worktree of this sandbox. An agent in one worktree can pretend to be another, which gets it nothing it could not already do with the files, but the approval and the audit entry then name the wrong branch. Feature tools stay scoped to a worktree's own branch (`git_push` pushes the branch of the worktree the channel names); a sandbox-wide setting can later say "ask for every push in this sandbox".
- **Shared machine, shared ports and memory.** Two dev servers on the same port collide; builds compete. The Sandboxes section shows how many worktrees run Claude now; CPU and memory are set when the sandbox is created.
- **Rebuilding drift.** A hand-set-up sandbox is no longer reproducible from the project files. It is marked *customized* once the user opens the setup shell, and its tools are not in `project.json`. Phase 10's template sandboxes are the reproducible answer; a *Duplicate sandbox* action (clone without worktrees) is the bridge between the two.

**One-time manual setup**

- *Sandboxes → New sandbox* creates an empty, bootstrapped sandbox (isolation proven, Claude installed, no worktree). *Setup shell* opens a terminal as **root** in it (the sandbox user has no `sudo` in isolated sandboxes, so setup is the one place root exists); the agent never gets that shell, and its channel runs as the sandbox user as before. Network egress stays on, so `apt`, `mise` and downloads work.
- The isolation probe runs again when the setup shell closes and whenever a sandbox starts, because the user may have installed things that change what is visible (a mount, a host-reaching service). A failing probe stops the sandbox, as today.

**Lifecycle**

- Default: *New sandbox* with `keep = false`: created with the first worktree, deleted with the last, so 1:1 users notice nothing. A sandbox created by hand, or *Keep sandbox* ticked, survives its worktrees.
- Stopping a sandbox stops every worktree in it; the dialog lists them and says which have a running Claude or background command.
- **Deleting a worktree** removes its `git worktree` (isolated: inside the sandbox) and, when `keep` is false and it was the last, the sandbox. Delete checks stay per worktree (everything only the sandbox has: uncommitted and untracked files, commits on no remote, stashes).
- **Deleting a sandbox** runs the delete checks for *all* its worktrees and lists them in one dialog; unpushed work needs the same discard tick as today. Mounted worktrees only lose their link; their host folders stay.
- Reconciliation, retry and recovery of interrupted work work per step as before: sandbox steps are idempotent and resumable (`completedSteps` moves to the sandbox for its own steps).

**New worktree dialog (reworked)**

The field with a *Mounted | Isolated* switch becomes a dialog, because there are now several choices that belong together. Defaults make the common case one field:

1. **Branch**: name with suggestions, and what to start from (as in phases 2 and 5).
2. **Mode**: *Mounted | Isolated*, preset from the project's default mode.
3. **Sandbox**: *New sandbox* (default) or *Existing: `<name>` · isolated · 2 worktrees · running*, listing only sandboxes of the chosen mode (changing the mode refreshes the list; if none fit, only *New* is offered). A project can set *Default sandbox* (`new` or one sandbox id) under project settings; the dialog presets from it.
4. **Advanced** (folded; opens by itself when you choose an existing sandbox that is stopped or customized): for a new sandbox its name, CPU and memory, and *Keep sandbox when its last worktree is deleted*; *Start Claude when ready*.

Joining a stopped sandbox starts it. The dialog shows the cost line from above next to the *Existing* choice.

*Elsewhere in the UI* (see *Pages* below): a **Sandboxes** tab and a page per sandbox; a sandbox chip on every worktree card and a *Sandbox* filter in the worktree list; ⌘K finds sandboxes; the VS Code extension's *New Worktree…* asks the same *Sandbox* question as a quick pick, defaulting to *New*.

**Pages (new project layout)**

The project page is one long scroll of nine folded sections today (worktrees, host features, commands, git login, Claude login, audit log, config review, ...). With sandboxes as a second main object it becomes a project with **tabs**, each its own route, so the worktree list is no longer pushed around by settings:

```
Projects › shop                                            [⌘K]
shop  ~/dev/shop   flutter · node
[ Worktrees 7 ] [ Sandboxes 3 ] [ Commands ⚑2 ] [ Audit log ] [ Settings ⚠ ]
─────────────────────────────────────────────────────────────────────────
```

| Tab | Route | Holds |
| --- | --- | --- |
| **Worktrees** (default) | `#/project/:id` (`?worktree=` deep links keep working) | new-worktree field, filters, the list and cards: Claude, Git panel, running commands, **Start / Stop**, sandbox chip |
| **Sandboxes** | `#/project/:id/sandboxes`, `…/sandboxes/:sandboxId` | list of the project's sandboxes; a page per sandbox |
| **Commands** | `#/project/:id/commands` | palettes, commands, the pending *command requests* (the tab shows the count and turns hot) |
| **Audit log** | `#/project/:id/audit` | the log with its filters |
| **Settings** | `#/project/:id/settings` (`…/settings/git` etc.) | **General** (name, default mode, default sandbox, *Remove project* in a danger zone) · **Git login** · **Claude login** · **Host features** · **Project file** (`project.json` review) |

- A **config drift banner** stays above the tabs on every page (it blocks commands, so it must not hide on one tab); *Review* goes to Settings → Project file. The Settings tab carries the warning mark while a drift or an unhealthy host feature needs attention.
- Tabs show a count or a state, never a spinner: worktrees (waiting approvals mark it), sandboxes (a failed probe or missing machine marks it), commands (pending requests). The same data feeds ⌘K, which finds projects, worktrees, **sandboxes** and pages (*shop › Settings › Git login*).
- Breadcrumbs: *Projects › shop › Sandboxes › work*. The page title and the browser tab title keep the waiting-approvals count.
- Folding stays inside a page where a list is long (worktrees, audit); the tab replaces folding as the way to split topics. Filters and fold state are remembered per project and tab, as today.
- Old links keep working: `#/project/:id` is the Worktrees tab, `#/settings` stays the global settings (Claude login, models, marketplaces).

**Worktrees tab**

- **Start / Stop stay on every worktree card.** They act on the worktree's *sandbox*, so with a shared sandbox the card says so: a *Stop* on a card whose sandbox hosts other worktrees opens the confirmation below instead of the short inline question. A sandbox with only this worktree keeps today's inline *"Stop the sandbox? Claude sessions in it end."*.
- **Stop means the sandbox, always.** There is no "stop only this worktree" action: to end one worktree's Claude session, close its Claude terminal or window; background commands have their own *Stop* on the card.
- Each card shows its sandbox as a chip linking to the sandbox page; the list can be filtered by sandbox and grouped by it (a toggle, remembered), which is how a project with three sandboxes and fifteen worktrees stays readable.
- **Creating:** the existing single *branch* field with *Create* keeps working with the defaults (project default mode, default sandbox). *Options…* next to it opens the full dialog described above. The common case stays one field; the choices are one click away.

**Sandboxes tab and the sandbox page**

- *List:* one row per sandbox: name, mode badge, state (running, stopped, starting, failed, missing), number of worktrees and how many run Claude, *customized* badge, CPU/memory, *Keep* mark. *New sandbox…* on top; an empty project shows what a sandbox is and offers it.
- *Sandbox page:*
  - Header: name and state, with **Start / Stop**, **Open shell** (sandbox user), **Setup shell (root)**, **Verify isolation**, **Duplicate**, and **Delete** in a danger zone.
  - **Worktrees in this sandbox:** branch, Claude and command state, link to the card; *Move*-style actions are not offered (a worktree stays in its sandbox for life, like its mode).
  - **Isolation:** the last probe result with each check, when it ran, and *Verify now*.
  - **Resources and settings:** CPU, memory (applied on next start), name, *Keep sandbox when its last worktree is deleted*.
  - **History:** created, last started, setup shell sessions (when and by which action), so a *customized* sandbox can be explained.

**Confirming actions that reach other worktrees**

Stop, delete and *Verify isolation* (which stops the sandbox when the probe fails) all affect every worktree in the sandbox. One confirmation, used by the card's *Stop*, the sandbox page and the list:

```
Stop sandbox "work"?
This also stops 2 other worktrees:
  feature/login    Claude running · npm run dev running
  fix/crash        idle
Sessions and background commands in them end. Code and git state stay.
                                         [Cancel]  [Stop sandbox and 2 worktrees]
```

- The dialog reads the **current** impact when it opens (`GET /api/projects/:id/sandboxes/:sbxId/impact?action=stop|delete|verify`), not what the page showed a minute ago: worktrees with a Claude session (relay channel state), background commands, a pending approval, and for *delete* the delete checks of each worktree (unpushed work needs the same discard tick as today).
- Worktrees that are idle are listed too, but quietly; ones with activity are listed first with what ends. A sandbox whose only worktree is the one being acted on skips the list (the short question is enough).
- The impact is computed again when the button is pressed; if it grew meanwhile (someone started Claude in another worktree), the dialog updates and asks again instead of acting on the old list.
- *Start* never asks. *Restart* (the sandbox page) asks like *Stop*.

**Build order for phase 9** (three slices):

0. **Layout first, no model change.** Split `ProjectPage.tsx` into the tabs above with their routes, move Git login, Claude login, Host features and the project file into Settings, keep everything else working. The Sandboxes tab shows today's one-sandbox-per-worktree rows read-only. This ships on its own and makes the later work reviewable.
1. **Isolated sandboxes shared:** model and migration, split provisioning, `git worktree` in the sandbox, worktree-bound channels, the new-worktree dialog, the sandbox page with actions and the impact confirmation, setup shell, deletion rules.
   - *Status:* step 1a is built: the model (`Sandbox` with `projectId`/`mode`/`keep`; `Worktree` with `sandboxId`/`guestPath`/`git`), migration `0010_shared_sandboxes` (with a data-carrying test), repositories (`sandboxes.get/listByProject`, `worktrees.update/listBySandbox`; `worktrees.save` never overwrites `git`) and `releaseSandbox` (a sandbox goes with its last worktree unless `keep`).
   - *Status:* step 1b is built (API level, no UI yet):
     - `createWorktree(projectId, branch, base, mode, sandboxId)` joins an existing isolated sandbox of the project. A joiner skips create, start and bootstrap; the sandbox is still verified.
     - Every isolated worktree is a `git worktree` of the sandbox's one clone: clone at `/workspace/.repo`, worktree at `/workspace/<branch slug>`. Older isolated worktrees keep the clone in `/workspace` itself (`hasOwnClone`). Agent cwd, terminal, VS Code folder and `get_project_config` use the worktree's `guestPath`.
     - Deleting a worktree of a shared sandbox removes its folder (`git worktree remove`) and keeps the sandbox, its branch and the other worktrees. Other branches and stashes are then not counted as lost.
     - One relay per sandbox, not per worktree. The guest announces its cwd on connect, and the host picks the worktree whose `guestPath` holds it. The claim comes from inside the sandbox, which is one trust domain. A connection whose cwd is in no worktree of a multi-worktree sandbox is refused.
     - The VS Code extension passes the window's folder, so two windows on one sandbox find their own worktree.
   - *Status:* step 1c is built (sandbox endpoints, no UI yet):
     - Sandboxes have a `state` (`creating`, `ready`, `failed` with `lastError`) and a `customized` flag (migration `0011_sandbox_state`). The sandbox steps (create machine, start, verify, bootstrap) are one function, `runSandboxSteps`, used by worktree provisioning and by *New sandbox*. A sandbox still `creating` after a restart becomes `failed`.
     - Endpoints: `POST/GET /api/projects/:id/sandboxes`, `GET/DELETE …/:sandboxId`, `POST …/start|stop|verify|setup-shell`, `GET …/impact?action=stop|delete|verify` (the daemon adds each worktree's Claude sessions from the relay). `POST …/worktrees` takes `sandbox: { kind: 'new', keep? } | { kind: 'existing', id }`; joining needs a `ready` sandbox.
     - *Stop*, *Verify* and a failed probe act on the whole sandbox: commands of every worktree in it end, and a failed probe takes every worktree in it out of service.
     - *Delete* removes a sandbox only when it has no worktrees; each worktree is deleted on its own, with its own check for unpushed work. The impact lists them and says so (`blockedBy`).
     - *Setup shell* returns the root shell command and sets `customized`. HostBridge cannot see when the user's terminal closes, so isolation is proven again on the next *Start* or *Verify* (not on close).
     - An empty sandbox is `keep` by default (it exists to be used); a sandbox made with its first worktree is not, unless *Keep sandbox* is ticked.
   - *Left out of the API for now:*
     - `duplicate` (the provider cannot clone yet), and `name`, `cpu`, `memory` (the provider port has no such settings).
   - *Status:* step 1d is built (web UI; not looked at in a browser yet): the Sandboxes tab (list, *New isolated sandbox*, a page per sandbox at `#/project/:id/sandboxes/:sandboxId` with Start, Stop, Verify, Setup shell and Delete), the impact confirmation (read on open and again on press; if the picture changed it shows the new one and waits for another press), *Options…* in the new-worktree form (join a ready sandbox, *Keep sandbox*), a worktree card's *Stop* going through the impact dialog when its sandbox is shared, and sandboxes in ⌘K. Event `WorktreeJoinedSandbox` is published when a worktree joins.
   - *Status:* the worktree list groups the worktrees of a shared sandbox under a heading that links to it, and has a sandbox filter (shown once a sandbox holds more than one worktree).
   - *Still open in slice 1:* a look at all of the UI in a browser, and the Mac checks.
2. **Mounted sandboxes shared:** parent-folder mounts, after the Mac checks.

**API**

- `POST /api/projects/:id/sandboxes` `{ mode, name?, cpu?, memory?, keep? }`; `GET`, `DELETE`, `POST …/start`, `…/stop`, `…/verify`, `…/duplicate`; `POST …/setup-shell` returns the terminal attach command (as *Open in terminal* does); `GET …/impact?action=stop|delete|verify` lists the worktrees an action would reach and what is running in each.
- `POST /api/projects/:id/worktrees` gains `sandbox: { kind: 'new', name?, keep? } | { kind: 'existing', id }` (omitted = `new`).
- Events: `SandboxCreated`, `SandboxStateChanged`, `WorktreeJoinedSandbox`; audit entries carry both ids.

**To check on the Mac:** an OrbStack machine can be given a mount of a folder that gets new subfolders later, and sees them (and still passes the probe); `git worktree` inside the sandbox plus the bundle/push path of *Isolated mode* behaves with several worktrees of one clone; `orbctl run` as root for the setup shell does not change what the agent's user can do; how long joining takes compared with creating a sandbox (measure, to put a number on the speed win).

**Not chosen:** several sandboxes per worktree (one workspace has one runtime); letting a sandbox host both modes (the probe expectations differ, and a mounted worktree would put a host folder next to isolated code); sharing a sandbox *across projects* (different repositories and credentials per project; maybe later with an explicit user choice); a root shell for the agent (setup is the user's action).

**Relation to phase 10 (dev tools):** a manually prepared sandbox solves setup by hand; phase 10 solves it from the repository's files and can build template sandboxes. They compose: *Duplicate sandbox* turns a sandbox someone prepared by hand into a starting point, and a template is just a kept sandbox without worktrees that HostBridge builds itself.

## Dev tools in sandboxes (phase 10)

The agent builds and tests inside the sandbox in both modes (in isolated mode it is the only place code runs), so the sandbox needs the project's toolchains in the versions the project uses. Today the bootstrap installs only Node (for the guest agent), Claude Code and a few apt packages from stack detection. Phase 10 adds three layers; all of it runs inside the sandbox, never on the Mac.

**1. Versions from the repository: mise**

- The repository already says which versions it needs: `.tool-versions`, `mise.toml`, `.nvmrc` / `.node-version`, `.python-version`, `.java-version`, `rust-toolchain.toml`, `go.mod`, `package.json` (`engines`, `packageManager`), `.fvmrc` and the Flutter constraint in `pubspec.yaml`.
- HostBridge installs them with [mise](https://mise.jdx.dev), one version manager that reads most of these files itself. mise is pinned like Node (version and checksum in the bootstrap). Flutter (and the Android command-line tools a Flutter project needs) gets a HostBridge recipe where mise falls short: official archives, checksums checked.
- New provisioning step **`tools.install`**, after the code is in `/workspace` (after `workspace.seed` in isolated mode, after `sandbox.bootstrap` in mounted mode), because the version files are part of the code. Tools go into the sandbox user's home; `PATH` is set for `hostbridge-claude` and login shells.
- Nothing detected: the step installs nothing and succeeds.

**2. The project's own setup script**

- For what version files cannot say (system packages, `flutter pub get`, code generation, local services): HostBridge runs `.hostbridge/setup.sh`, or else `postCreateCommand` from `.devcontainer/devcontainer.json`, as the sandbox user in `/workspace`, after `tools.install` (step **`tools.setup`**).
- No review step: unlike `.hostbridge/project.json`, which changes what runs on the Mac, this script only runs inside the sandbox, which runs untrusted code anyway. It gets a timeout (`HB_SETUP_TIMEOUT_SEC`, default 1800) and its output is kept as the provisioning log; a failure marks the worktree `failed` with the end of the log, and *Retry* runs it again (scripts should be idempotent).
- `devcontainer.json` `features` are not supported (they are OCI-packaged install scripts with their own runtime); its `postCreateCommand` is.

**3. Speed: a template per project**

- Toolchains are large (Flutter with Android tools is several GB). Downloading them for every ticket would make new worktrees slow.
- HostBridge builds one **template sandbox per project**: base image, bootstrap and `tools.install` for the main branch's version files, but before any project code ran in it (the version files are read on the host and copied in; the setup script does not run in the template). New worktree sandboxes are clones of it; `tools.install` then only adds what the branch declares differently, and `tools.setup` runs in the clone.
- Because no agent and no project code ever ran in the template, a compromised sandbox cannot poison the next one.
- The template is keyed by a hash of the version files (and the bootstrap version); a change rebuilds it in the background, and templates no project uses any more are deleted.
- Needs a provider that can clone a sandbox (`SandboxCapabilities.snapshots`, today `false`; OrbStack's machine cloning to be checked on the Mac). Without it, the fallback is a **download cache on the Mac**: HostBridge downloads the archives once (checksums checked) into `~/.hostbridge/cache` and copies them into each sandbox through the provider, like git bundles. No mount, so isolated mode keeps "no host folder".

**Not chosen:** a shared tool folder mounted into sandboxes (a host mount in isolated mode, and writable by one sandbox for the next), installing tools on the Mac (they are Linux binaries, and it would move project-chosen downloads onto the host).

**UI:** a *Tools* panel on the project page (detected tools and versions, template state, *Rebuild template*), the new steps in the provisioning list, and the setup log on the worktree card.

**Research notes (ideas, not decided or scheduled yet)**

*Cloning: what to clone.*

| Option | Assessment |
| --- | --- |
| Clone a sandbox that is already in use (it has the tools) | Rejected as the default: the agent ran in it and may have changed shell profiles, `~/.local` tools, global packages, Claude/MCP config or git templates; a clone would carry a compromise into every later ticket, along with old state (previous `/workspace`, Claude history). At most later as an explicit *Fork this sandbox* action with a warning |
| **A template HostBridge builds itself** (recommended) | Bootstrap and tools only; no agent and no project code ever ran in it (only the version files are copied in). As fast as cloning a used sandbox, as clean as a new one |

- **Key templates by content, not by project:** image + bootstrap version + hash of the declared tool versions. Projects with the same toolchain share one template.
- **Per branch:** the clone tops up what its branch declares differently (`tools.install`, mise installs only the difference), then runs the setup script; neither runs in the template.
- **Rebuild** in the background when version files or the bootstrap change, and periodically (e.g. weekly) for system updates; delete templates nobody uses.
- **Checks stay:** every clone runs the isolation probe (fails closed), so cloning never skips the proof.
- **Warming dependency caches** (pub, Gradle, npm) in the template from the main branch's lockfiles would make the first `pub get` fast, but some tools run project code while fetching (npm install scripts, Gradle build scripts). Only possible where that can be switched off (`npm ci --ignore-scripts`, `dart pub get`); left out for now.
- **To check on the Mac** (`orbctl clone` exists in OrbStack 2.2.5): does a clone of an `--isolated` machine stay isolated; can a clone get *different* mounts (mounted worktrees each need their own `/workspace`; if not, templates serve isolated sandboxes only and mounted ones use the download cache); is a clone copy-on-write; how long does it take compared with bootstrap + tool install.

*Detection: how HostBridge knows which tools a project needs.* Three sources, later ones win:

1. **Declared versions:** `.tool-versions` / `mise.toml`, `.fvmrc` / `.flutter-version`, `.nvmrc` / `.node-version` / `package.json` `engines.node`, `package.json` `packageManager` (e.g. `pnpm@9.12.0`), `.java-version` / `.sdkmanrc`, `.python-version` / `pyproject.toml` `requires-python`, `rust-toolchain.toml`, `go.mod`.
2. **Stack detection** (today's, extended): `pubspec.yaml` with the Flutter SDK → Flutter (newest stable matching its `environment` constraint), without → Dart; `package.json` → Node (newest LTS matching `engines`, else current LTS) plus the package manager its lockfile implies; `android/` or `build.gradle(.kts)` → Java 17 (Android command-line tools only when asked for: large, and only needed to build Android in the sandbox); `pyproject.toml` / `requirements.txt` → Python (+ uv); `Cargo.toml`, `go.mod` → Rust, Go; `devcontainer.json` `features` as hints. Searched two to three folder levels deep (skipping `node_modules`, `build`, …) so monorepos (`app/`, `frontend/`) are found; ranges resolve to one version and show as *not pinned*.
3. **The user:** a *Tools* panel lists each tool with its source and version (*pinned* / *assumed*); the user adds, removes or pins, saved in `.hostbridge/project.json` (shared with the team, reviewed like the rest of the file; harmless for the Mac, as the tools only run in sandboxes). Anything else goes into `.hostbridge/setup.sh`.

Example (a Flutter app in `app/`): *Flutter 3.24.5 (from .fvmrc) · Java 17 (assumed: app/android) · Node 22 (assumed, not pinned)*.

*Later idea:* a `request_tool` MCP call (like `request_command`): the agent asks for a missing tool, the user approves, it joins the project's tool list and the template.

*Related (from phase 7):* no `sudo` for the sandbox user in isolated sandboxes (tools are installed as root by HostBridge, so the agent does not need it), which would also let HostBridge lock VS Code's machine settings in the sandbox.

## HostBridge MCP server

The MCP server runs on the host inside the HostBridge daemon and is the only door from a VM to the host; every call is tied to one project and checked against that project's palettes.

**Transport and identity (as built in phase 1)**

Isolated OrbStack machines cannot open connections to the Mac, so the connection runs the other way:

```mermaid
flowchart LR
  subgraph VM["Sandbox (isolated)"]
    CC["Claude Code"] -- "stdio" --> SHIM["hostbridge-mcp<br/>(guest.js mcp)"]
    SHIM -- "Unix socket<br/>~/.hostbridge/mcp.sock" --> RELAY["guest.js relay"]
  end
  subgraph Host["Host"]
    SUP["Relay supervisor"] --> MCPS["MCP server<br/>one session per connection"]
    MCPS --> UC["Use cases"]
  end
  SUP -- "orbctl run …relay<br/>stdin/stdout" --- RELAY
```

- The daemon starts `guest.js relay` inside each ready sandbox through `orbctl run` and keeps its stdin/stdout. The relay listens on a Unix socket (mode 0600) in the default user's home and multiplexes every connection over stdio as JSON lines `{c, t: open|msg|close, m}`.
- Claude Code starts `hostbridge-mcp` as a stdio MCP server; it only pipes stdio to the socket.
- **No bearer tokens.** The project and worktree are bound to the channel: everything that arrives on a sandbox's relay acts for that sandbox's project, and the agent cannot claim another. Nothing usable leaks if the VM is copied, and recreating the VM needs no rotation. This replaces the token design and the `McpToken` model.
- The supervisor restarts a relay that exits, with backoff (0.5 s up to 30 s), and shows the link state in the UI (`/api/channels`).
- The daemon still listens only on 127.0.0.1; nothing in the sandbox can reach it over the network.

**Tools exposed to the agent**

| Tool | Purpose |
| --- | --- |
| `list_commands` | Lists the host commands enabled for this project, with descriptions and parameter schemas |
| `run_command` | Runs one enabled command by id with typed arguments; returns exit code, stdout, stderr (truncated, with a log id) |
| `get_command_log` | Fetches the full output of a run in pages; for a background command that still runs, its live output from an offset |
| `send_command_input` | Mounted only: sends one declared key (e.g. `r` for hot reload) to a running background command (phase 8) |
| `stop_command` | Mounted only: stops a background command of this sandbox (phase 8) |
| `list_running_commands` | Mounted only: the background commands running for this sandbox, with their keys (phase 8) |
| *one tool per command* | Each enabled command is also its own tool (`flutter_test`, `melos_run`), on by default since phase 8; installed palettes' `agentHint`s are added to the server instructions |
| `get_project_config` | Returns the project's non-secret settings (paths, mode, enabled palettes) |
| `request_command` | Proposes a host command no palette offers; blocks until the user runs it once, keeps it, or denies it (see *Command requests*) |
| `git_fetch` | Isolated worktrees only: the host fetches `origin` and sends what the sandbox lacks into its `origin/*` (see *Isolated mode*) |
| `git_push` | Isolated worktrees only: pushes the worktree's branch to `origin` with the host's credentials, after the user approves; never forced |

An isolated sandbox's tool list is `git_fetch`, `git_push` and `get_project_config`: no host commands. `list_commands`, `run_command` and `request_command` refuse with a reason if called anyway.

Each enabled command can also be exposed as its own MCP tool (e.g. `ios_build`), so the agent sees a clear, typed tool list instead of one generic runner. This is a per-project setting.

**Execution model**

- Commands are templates, not shell strings: `xcodebuild -scheme {{scheme}} -destination {{destination}}`. Arguments are validated against a JSON schema and passed as argv, never through a shell.
- Working directory defaults to the project root on the host; a command may only set a `cwd` inside it.
- Per command: timeout, environment allowlist, and an approval policy — `auto`, `ask` (prompt in the web app, with a macOS notification) or `deny`. Host commands get only `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TMPDIR` plus the names the command lists in `env`. The `PATH` is your login shell's, read once when the daemon starts (`$SHELL -ilc`, 10 s limit), with Homebrew and system paths appended; `HB_COMMAND_PATH` replaces it. A program that is not found fails with a message naming the PATH searched, so the fix is on the host, never a shell wrapper in the command.
- `ask` blocks the MCP call until the user decides, up to `HB_APPROVAL_TIMEOUT_SEC` (default 600 s); then the request expires and the agent gets a tool error. A denial's optional reason is passed to the agent. Approvals left open by a daemon restart are expired on start.
- `path` params accept a project-relative path or one under `/workspace`; they are resolved with symlinks followed and refused if they end up outside the project. The host path is what the command receives.
- Every run is written to an audit log with project, command, arguments, user decision, exit code and duration.

**Configuration through MCP**

The agent may read the project configuration (`get_project_config`) and propose changes by editing `.hostbridge/project.json` in `/workspace`. Changes only take effect after the user accepts them in the web app (see *Source of truth for configuration*).

## Command palettes and marketplace

A palette is a versioned JSON file of command templates; projects install palettes from a marketplace (or a single file), pinned by content hash, and can override individual commands. As built in phase 8 (see *Command palettes, reworked*).

**Palette format (`schemaVersion` 2)**

```json
{
  "schemaVersion": 2,
  "id": "ios-dev",
  "name": "iOS development",
  "version": "1.2.0",
  "description": "Build and test Xcode projects on the host",
  "requires": { "os": ["darwin"], "binaries": ["xcodebuild", "xcrun"] },
  "commands": [
    {
      "id": "ios_build",
      "description": "Build the app for a simulator",
      "exec": ["xcodebuild", "-scheme", "{{scheme}}", "-destination", "{{destination}}", "build"],
      "params": {
        "scheme": { "type": "string" },
        "destination": { "type": "string", "default": "platform=iOS Simulator,name=iPhone 16" }
      },
      "timeoutSec": 900,
      "approval": "auto"
    }
  ]
}
```

**Format rules**

- `schemaVersion` versions the file format; `version` (semver) versions the palette's content. Until the first release, other `schemaVersion`s are refused with a clear message (no migration of dev data).
- **Substitution:** `{{name}}` is replaced inside a single argv element only; one placeholder never expands into several arguments. Partial use is allowed (`"--scheme={{scheme}}"`).
- Values are inserted literally (no shell, so no escaping), but each param's schema must constrain them: `enum`, `pattern`, or `type: "path"`, which is resolved and must stay inside the project root.
- A param without a constraint is rejected at import unless explicitly marked `"unconstrained": true`, which the import diff highlights.
- Unknown placeholders or unused params fail validation at import, not at run time.
- **Phase 8 additions:**
  - `optional: true` on a param: every exec element using it is left out when no value is given (`"--plain-name={{name}}"`); an optional param has no default.
  - `flag` on a boolean param, alone in its element: true puts the flag there (`--coverage`), false leaves the element out.
  - `valuesFrom` on a string param (`melos-scripts`, `npm-scripts`): allowed values read from the worktree; counts as a constraint; not combined with `enum`.
  - `kind: "background"` with `ready` (regex on the output), `input` (one letter, digit or `?` per key, with what it does) and `maxDurationSec`; these fields only apply to background commands.
  - `agentHint` on the palette: one sentence for the MCP instructions.
  - Re-approval is needed for changes to `exec`, `params`, `env`, `approval`, `kind` or `input`.

**Operations**

- **Export:** a project's full command set exports to a `.hbpalette.json` file.
- **Install to project:** from a marketplace source, or a single file (file, URL or clipboard). The preview shows every command, its approval and warnings (auto runs, background, project-defined values, host variables), and for an update what changed. `project.json` records `{id, version, source, sha256}`; the content is kept in a local store by hash. Command ids must not clash with another installed palette.
- **Overrides** (approval, defaults, disabled) are stored per project, apart from the palette, so updates stay clean.
- **Update:** newer versions in the same source are offered, never auto-applied.

**Marketplace**

- HostBridge's own marketplace is the `marketplace/` folder of this repository (source id `hostbridge`): always listed, on by default, can be turned off, not removed.
- More sources: a git repository (or a folder) containing palettes plus an `index.json`, e.g. a team-internal one; each can be turned off. Git sources (https or ssh URLs) are shallow-cloned into `~/.hostbridge/marketplaces/<id>` and fast-forwarded on *Update*.

```json
{
  "schemaVersion": 1,
  "name": "Team palettes",
  "palettes": [
    { "id": "ios-dev", "version": "1.3.0", "path": "palettes/ios-dev-1.3.0.json", "description": "…" }
  ]
}
```

  Paths must stay inside the source; the palette file's own `id` and `version` must match its index entry. Installing from a marketplace goes through the same checks and preview as a file. Newer versions of installed palettes are shown in the project's *Commands* section, never applied.
- Later (not scheduled): ratings, verified publishers and signed palettes.
- In the HostBridge marketplace: `flutter` 2.0, `melos`, `docker-compose`, `ios-dev`, `android-dev`, `browser-open`, `diagnostics`. A `pubspec.yaml` suggests `flutter` and `android-dev`, a `melos.yaml` suggests `melos`.

## Command requests (phase 4)

When the agent needs a host command that no palette provides, it can propose one; nothing runs until the user approves it.

```mermaid
flowchart LR
  A["Agent requests<br/>via request_command"] --> B["HostBridge checks<br/>validates, notifies"]
  B --> D{"User approves?"}
  D -- once --> O["Run once<br/>output goes back to agent"]
  D -- always --> S["Add to project<br/>saved as palette override"]
  D -- no --> X["Deny<br/>agent gets the reason"]
```

Approving "always" (*Run and keep*) saves the command as a **project command**: a `commands` array in `.hostbridge/project.json`, in the palette command format. It is checked by the same rules as palette commands, listed with `paletteId: "project"`, takes overrides like any other command, can be removed on the project page, and is part of *Export as palette*.

- **Request payload (as built):** `id`, `description`, `reason`, `exec` (argv template), `params`, optional `cwd` and `timeoutSec`, and `args` for this run. The agent cannot set `approval` or `env`; a request is always `ask`.
- **Checks before anyone is asked:** the proposal must pass the palette rules (`parseCommandSpec`: placeholders only in arguments, every string param constrained, `path` params inside the project), its id must not exist in the project, and `args` must bind. Problems go back to the agent as a tool error.
- **Review UI:** the request sits at the top of every page with the approvals (and a macOS notification): Claude's reason, the command with this run's arguments, and **risk hints** (`assessRisks`): privilege changes, shells and inline code, deletes, network, `git push`/`publish`, paths outside the project, unconstrained params, long timeouts. Hints, not a boundary. The user may edit the template (JSON) before approving; edits are checked again, and if Claude's arguments no longer fit it gets an error with the approved command.
- **Decisions:** *Run once* (runs, recorded with `paletteId: "request"`, not kept) · *Run and keep* with `ask` or `auto` (`auto` is not offered when a hint is high) · *Deny* with an optional reason passed to the agent. *Run and keep* is refused while `project.json` has unreviewed changes on disk.
- **Guardrails:** one waiting request per sandbox, at most 10 per sandbox per hour, requests expire after `HB_APPROVAL_TIMEOUT_SEC` like approvals, requests left open by a daemon restart expire on start. Every request and decision is kept in `command_requests` (SQLite) and shown under *Command requests* on the project page; runs go to the audit log.
- **API:** `GET /api/requests` (pending), `GET /api/projects/:id/requests`, `POST /api/requests/:id` with `{decision: "once" | "always" | "deny", spec?, approval?, reason?}`, `DELETE /api/projects/:id/commands/:commandId`.
- **Later:** approvals in the VS Code extension panel.

## Claude login (phase 3)

The user signs in to Claude once on the host; every sandbox then starts `claude` already logged in, without a browser login per VM.

**How it works**

```mermaid
flowchart LR
  U["User"] -- "claude setup-token<br/>or API key" --> UI["Web UI · Settings"]
  UI --> KC["macOS Keychain<br/>(daemon only)"]
  subgraph VM["Sandbox"]
    W["hostbridge-claude<br/>(guest wrapper)"] -- "hostbridge/claudeCredential" --> RELAY["guest.js relay"]
    W -- "exec with env" --> CC["claude"]
  end
  KC --> SUP["Relay supervisor"]
  SUP -- "token over the relay channel" --- RELAY
```

- **One credential, two kinds.** Pro/Max/Team users run `claude setup-token` on the host once and paste the long-lived OAuth token (about one year) into *Settings → Claude login*; Console users paste an API key instead. The daemon stores it in the macOS Keychain, never in SQLite or `~/.hostbridge`.
- **Delivery over the relay, not the disk.** `hostbridge-claude` is a small wrapper around `guest.js claude`. It connects to the relay socket and sends one JSON-RPC request, `hostbridge/claudeCredential`; the daemon answers it on that sandbox's channel instead of opening an MCP session, and logs a `ClaudeCredentialIssued` event. The wrapper sets `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in its own environment and `exec`s `claude`. The token never lands in a file in the VM, in the image, or in the host's terminal command line.
- **No first-start prompts.** When a login is handed over, the wrapper sets `hasCompletedOnboarding: true` in the guest user's `~/.claude.json` (and, for an API key, pre-approves it under `customApiKeyResponses`), so `claude` skips the login and theme screens. Other settings in the file are kept.
- **Terminal command.** `attachArgv` starts `/usr/local/bin/hostbridge-claude` instead of `claude`; the VS Code extension needs no change. Before every relay start the daemon reinstalls `guest.js` and the wrappers as root, so sandboxes made by older versions get the launcher too.
- **Plain `claude` too (phase 7).** The same launcher is also installed as `/usr/local/bin/claude`, ahead of the packaged `/usr/bin/claude` in `PATH`, so `claude` typed in any terminal (an SSH window, `orb`) or started by an editor extension gets the login as well. It runs the real Claude by its full path: the first `claude` on `PATH` without the `# hostbridge wrapper` line every wrapper carries, so it never starts itself. Right after a sandbox starts the relay may not be up yet: the launcher retries for up to 5 s before starting without the login. HostBridge's own provisioning calls the packaged binary directly. This exposes nothing new: any process of the sandbox user could already ask the relay for the login. A `claude` installed by hand earlier in `PATH` (e.g. `~/.local/bin`) bypasses the launcher and simply asks for a login.
- **Storage.** `KeychainSecretStore` writes through `security -i` on stdin (base64 value, service `HostBridge`), so the secret never shows in a process list. On Linux dev machines a `0600` file `~/.hostbridge/secrets.json` stands in.
- **API.** `GET`/`PUT`/`DELETE /api/settings/claude-login`; `GET` returns kind, date and the last four characters, never the secret.
- **Rotation.** Replacing the credential in the UI applies to every sandbox on the next `claude` start; *Sign out* deletes it from the Keychain. Each project has a switch (*Claude login* on the project page, `PUT /api/projects/:id/claude-login`, stored locally in SQLite, not in `project.json`) to keep per-VM login for its sandboxes.
- **Sign in from the UI (phase 4).** *Settings → Sign in with Claude subscription* runs `claude setup-token` on the Mac inside `script` (it expects a terminal). The browser opens for the sign-in; the page shows the sign-in link in case it did not, and a field for the code if `setup-token` asks for one. The printed token is picked out of the terminal output and saved to the Keychain; it is never logged or sent to the UI. Needs `claude` on the daemon's host command `PATH`; pasting a token stays as the fallback. API: `GET`/`POST`/`DELETE /api/settings/claude-login/sign-in`, `POST …/sign-in/code`.
- **Fallback.** Without a stored credential (or with the shared login turned off for the project), the launcher runs plain `claude`, which prompts for a login as in phases 1–2.

**Not chosen**

- *Copying the host's `~/.claude/.credentials.json`:* its refresh token rotates, so several VMs refreshing in parallel log each other out, and it would hand over the host's full session.
- *An auth proxy on the host* (`ANTHROPIC_BASE_URL` pointing at a guest port forwarded over the relay; the daemon adds the credential): the token never enters the VM at all, but every API call then goes through HostBridge. This is a candidate for later if leaking the token turns out to be the bigger risk.

**Accepted risk:** the agent runs as the same user as `claude` and can read the credential from its environment or ask the relay for it. A per-VM login has the same exposure; the difference is that one leaked token now works for all sandboxes. The UI says so, and *Sign out* plus a new `setup-token` revokes it.

**Default model (after phase 8).** *Settings → Claude model* sets the model `claude` starts with in every sandbox: an alias (`opus`, `sonnet`, `haiku`, `opusplan`) or a full model id; empty means Claude Code's own default.
- Stored in SQLite (`app_settings`), not a secret.
- Handed to the launcher together with the login (`claudeLaunchFor` → `{ credential, model }`). The launcher sets `ANTHROPIC_MODEL` unless the shell already has it. `--model` and `/model` still win.
- Checked on both sides (letters, digits, `. _ : - [ ]`) because it ends up in an environment variable.
- It applies to the next start; it does not depend on the project's shared-login choice.

## Quality of life

Two VS Code integrations remove most of the friction: a button in the web app that opens the project, and an extension that opens Claude inside the VM from the host window.

**Open in VS Code (web app)**

- Mounted mode: opens the host folder locally (`vscode://file/<path>`), per worktree.
- Isolated mode: phase 7, over SSH into the sandbox's `/workspace`, with host-side checks against credential and agent forwarding (see *Isolated mode follow-ups*).

**HostBridge VS Code extension**

- A status-bar button and command *HostBridge: Open Claude in VM* while the host folder is open.
- The extension asks the daemon which worktree contains the open folder (`GET /api/lookup?path=`, deepest match by path), and the daemon returns the provider's terminal command (`orb -m <vm> -u <user> -w <path in VM> claude`), so the extension stays provider-agnostic. A stopped sandbox is started and its isolation proven again before the terminal opens.
- Works for both modes: the agent always works in `/workspace` (the mount, or the sandbox's own clone). Isolated worktrees have no host folder, so *Switch Worktree…* opens their Claude terminal in the current window.
- Extras: VM status (running / stopped) in the status bar, start VM on demand, a *HostBridge Approvals* view in the Explorer with Run/Deny, a notification for each new approval, and *New Worktree for Branch…* which opens the new worktree in a new window when ready.
- Packaging: `pnpm --filter hostbridge-vscode package` builds `apps/vscode/hostbridge.vsix` for `code --install-extension`.

**Other ideas**

- Snapshot / reset VM to its post-bootstrap state (phase 10 builds per-project templates, see *Dev tools in sandboxes*).

## Quality of life improvements (phase 5)

Phases 0–4 made HostBridge work; phase 5 makes it pleasant with many tickets in flight. The project page today is one long page: every worktree is shown in full, followed by commands, palettes, login, requests and the audit log. With ten or more worktrees, finding the one you want means scrolling.

Phase 5 changes only the web UI, the VS Code extension and read-only daemon endpoints. It adds no new way to run anything: every button calls an API that already exists, with the same checks and approvals.

**Worktree list**

- **Search:** a filter box above the worktrees that matches branch name and folder as you type. Press `/` to focus it and `Esc` to clear it. Matching text is highlighted, and "No worktree matches" offers *Create worktree for "<text>"*.
- **Filters:** chips for state (*ready*, *failed*, *creating/deleting*) and sandbox (*running*, *stopped*). Combined with the search.
- **Foldable worktrees:** each worktree is one row when folded: branch, state, sandbox status, and the quick actions below. Unfold to see sandbox details, logs and *Delete*.
  - Folded by default once a project has more than 3 branch worktrees; the default worktree (main folder) stays pinned on top.
  - *Fold all* / *Unfold all*.
  - A failed worktree, or one waiting for approval, unfolds by itself.
- **Sort:** most recently used (default), branch name, or state.
- **Quick actions on the folded row:** *Open in VS Code*, *Open Claude* (copies the terminal command), copy branch name, copy folder path, start/stop sandbox.
  - *Stop* is new (`POST /api/worktrees/:id/stop`). It publishes `SandboxStopped`, and the relay supervisor releases the agent link instead of retrying; *Start* proves isolation again and brings the link back.
  - "Running" means the agent link is up.
- **Badges:** pending approvals or command requests per worktree, so you see which one is waiting without unfolding.

**Project page**

- **Foldable sections:** *Host commands*, *Palettes*, *Claude login*, *Command requests* and *Audit log* fold like worktrees. Only *Worktrees* is open by default.
- **Section bar:** a sticky bar with links to each section and counts (for example *Commands 24*, *Requests 1 pending*).
- **Audit log filters:** by worktree, command, status (finished, failed, denied) and free text over command id and arguments.

**Creating worktrees**

- **One field with completion:** typing in the branch field lists matching branches right under it (local and remote, not ones already checked out; names that start with the text first). Arrow keys and Enter or a click pick one. A picked branch is used as it is; a name that matches no branch becomes a new branch. A hint under the field says which: "Uses the existing branch …", "Uses origin/… and tracks it", or "New branch …, based on develop". The list comes from `GET /api/projects/:id/branches` (read-only), which also reports that base (`newBranchBase`).
- **New branches start from `develop`:** local `develop`, else `origin/develop`, else the default branch. The daemon decides this, so the VS Code extension and *Create worktree for "…"* behave the same. The base is stored on the worktree (`baseBranch`) so *Retry* uses it too, and git runs `worktree add --no-track -b <new> <path> refs/…/develop`: the new branch has no upstream, so it never pushes to or is compared with `develop`. The API still takes an explicit `base`, for clients that want another one.
- A branch that exists only on a remote is checked out tracking it (`git worktree add --track -b <branch> … refs/remotes/<remote>/<branch>`, origin first) instead of becoming a new branch from the default branch.
- Clear feedback when the branch already has a worktree: a link to it instead of an error.
- After create, the new worktree is unfolded and scrolled into view; *Open in VS Code* is enabled as soon as it is ready.

**Projects list and navigation**

- Search over projects, plus per project: worktree count, running sandboxes, pending approvals.
- **Jump to (⌘K):** a quick switcher over projects and worktrees. Enter opens the project with that worktree unfolded; ⌘Enter opens it in VS Code.
- Deep links: `#/project/<id>?worktree=<id>` opens the page with that worktree unfolded, so the VS Code extension and notifications can link straight to it.

**Notifications**

- Browser notifications (opt-in on the Settings page; `CommandRunFinished` now carries `worktreeId` and `durationMs` for this) for new approvals and command requests, and for host commands that ran longer than 30 seconds and have finished. Clicking one opens the deep link.
- The page title shows the number waiting, e.g. `(2) HostBridge`.

**VS Code extension**

- *HostBridge: Switch Worktree…*: a quick pick with the same search as the web UI that opens the worktree in a new window.
- The status bar shows the branch of the open worktree next to the sandbox status.

**Where the state lives**

Fold state, filters, sort order and the notification opt-in are per-viewer conveniences, stored in the browser's `localStorage` (wrapped so the UI still works when storage is unavailable). Nothing of it goes into the database or `project.json`, and the daemon's behaviour does not depend on it.

**Candidates, not committed for phase 5**

- Stop sandboxes that were idle for a configurable time (opt-in per project), and *Stop all sandboxes*.
- Bulk delete of merged worktrees with one combined preview.
- Rename a worktree's branch from the UI.

## Tech stack and repo layout

Everything is TypeScript in one pnpm monorepo: a Node daemon (API + MCP + provider calls), a React web UI it serves, a shared types package and the VS Code extension.

| Layer | Choice | Why |
| --- | --- | --- |
| Runtime | Node.js 22 LTS | Stable, first-class TS tooling, `child_process` for host commands |
| Daemon / API | Fastify + Zod | Typed routes; Zod schemas shared with UI and palette validation |
| MCP | `@modelcontextprotocol/sdk` (Streamable HTTP) | Official SDK, mounted on the same Fastify server |
| Web UI | React + Vite + TanStack Query, shadcn/ui | Fast local dev; served as static files by the daemon |
| Realtime | Server-sent events (SSE) | Updates only flow daemon → client; simpler than WebSocket, works through plain HTTP |
| Storage | SQLite via Drizzle ORM, versioned migrations | Single file under `~/.hostbridge`, no server to run; migrations run on daemon start. Uses Node's built-in `node:sqlite` through Drizzle's proxy driver, so there is no native module to rebuild when the repo is used from both macOS and a Linux VM |
| Boundaries | dependency-cruiser in CI | Enforces the package rules under *Internal architecture*. Pins TypeScript to 6.x, because dependency-cruiser does not support TypeScript 7.0 yet |
| VS Code extension | VS Code Extension API (TS), talks to daemon over localhost | Same types package as the daemon |
| Tests | Vitest, Playwright for UI | One test runner across packages |

**Repo layout**

```text
hostbridge/
  apps/
    daemon/
      src/
        http/        # REST + SSE adapter (Fastify routes, error mapping)
        mcp/         # MCP adapter (tool definitions, error mapping)
        adapters/    # git, process runner, SQLite repositories, config store
        main.ts      # composition root
    web/             # React UI
    vscode/          # VS Code extension
  packages/
    core/
      src/
        domain/      # entities, value objects, Zod schemas, palette format
        policy/      # CommandPolicy
        usecases/    # one file per use case
        ports/       # SandboxProvider, GitPort, ProcessRunner, repositories, ...
        events/      # domain events + in-process bus
    providers/
      orbstack/      # SandboxProvider implementation
      contract/      # shared contract test suite every provider must pass
  marketplace/       # HostBridge's own palette marketplace (index.json + palettes/)
  docs/
```

**Provider interface (sketch)**

The interface is called `SandboxProvider` rather than `VmProvider`, because the OrbStack open question may end with a container instead of a full VM. Prose in this doc still says "VM".

```ts
interface SandboxProvider {
  id: string;                                   // "orbstack"
  detect(): Promise<boolean>;
  capabilities(): SandboxCapabilities;          // see below
  create(spec: SandboxSpec): Promise<SandboxRef>; // image, cpu, memory, mounts, network
  start(ref: SandboxRef): Promise<void>;
  stop(ref: SandboxRef): Promise<void>;
  remove(ref: SandboxRef): Promise<void>;       // idempotent: removing a missing sandbox succeeds
  exec(ref: SandboxRef, argv: string[], opts?: ExecOpts): Promise<ExecResult>;
  status(ref: SandboxRef): Promise<SandboxStatus>;
  list(): Promise<SandboxRef[]>;                // for reconciliation
}

interface SandboxCapabilities {
  exclusiveMounts: boolean;   // can mount ONLY the given folders (required for mounted mode)
  networkPolicy: boolean;     // can restrict egress
  snapshots: boolean;
}

// Separate, optional interface: how a human attaches a terminal. Not a lifecycle concern.
interface TerminalAccess {
  attachArgv(ref: SandboxRef, cwd: string, command: string[]): string[];
}
```

The core refuses to create a mounted-mode sandbox on a provider whose `capabilities().exclusiveMounts` is false, so a new provider can never silently weaken isolation.

**Main data model:** `Project` (with `defaultMode`), `Worktree` (with `mode` and `state`), `Sandbox`, `Palette`, `ProjectPalette` (install + overrides), `CommandRun` (audit log), `ApprovalRequest`, `CommandRequest`.

**Source of truth for configuration**

| What | Where | Why |
| --- | --- | --- |
| Installed palettes, per-project overrides, project commands, default image and setup script | `.hostbridge/project.json` in the repo | Shared with the team via git, reviewable in PRs |
| Sandboxes, tokens, command runs, approvals, worktree state | SQLite under `~/.hostbridge` | Local, machine-specific state |

The project folder is writable by the agent, so the daemon never trusts the file on disk directly:

- It stores the **accepted** config and the file's hash in SQLite and uses only that. Any other content on disk (a teammate's change from git, or an agent edit) is shown as a proposal with a diff; the user accepts it (bound to the hash they reviewed) or restores the accepted version. An existing `project.json` in a newly added project starts out as a proposal too.
- While the file has unreviewed changes, HostBridge refuses its own config writes, so it never silently overwrites someone's edit.
- `.hostbridge` and `project.json` must not be symlinks; reads use `O_NOFOLLOW`, writes go to an `O_EXCL` temp file that is renamed into place.

**Testing strategy**

- **Unit:** use cases and `CommandPolicy` against in-memory fakes of every port; no Node or network needed.
- **Contract:** `packages/providers/contract` is one test suite run against each `SandboxProvider`; a provider is done when it passes.
- **Integration:** real OrbStack + real git, tagged `@integration`, run locally and on a macOS CI runner, not on every push.
- **End to end:** Playwright against the daemon with a fake provider.

**Operations**

- **Daemon start:** installed as a launchd user agent; `hostbridge daemon` for development.
- **Discovery:** the daemon writes its port and a local session token to `~/.hostbridge/daemon.json` (mode 0600); the VS Code extension and CLI read it.
- **API versioning:** every response carries the API version; the VS Code extension checks it on connect and shows an "update HostBridge / update extension" hint on mismatch.
- **Logs:** structured JSON (pino) to `~/.hostbridge/logs`, with a correlation id per request and per command run.

## Security model

HostBridge treats the agent in the VM as untrusted; the security of the whole system rests on the VM boundary and on the allowlist being narrow.

| Threat | Mitigation |
| --- | --- |
| Agent reads host files outside the project | VM mounts only the project folder; OrbStack's default `/Users` share is disabled or avoided |
| Agent reaches other host services or the LAN | VM network restricted to internet egress + the HostBridge endpoint; daemon not bound to LAN interfaces |
| Command injection via arguments | argv templates, no shell; Zod/JSON-schema validation; `cwd` locked to project root |
| Agent exfiltrates the shared Claude credential | Only on the sandbox's own relay channel, never on disk; one-click sign-out and rotation in the UI; auth proxy as a later option (see *Claude login*) |
| Malicious or careless palette from the marketplace | Install preview + explicit approval; pinned by content hash (a source serving other content under the same version is refused); `exec`, `params`, `env`, `approval`, `kind` and `input` changes force re-approval; signed palettes later |
| Agent edits a project-defined script (`melos.yaml`, `package.json`) that a `valuesFrom` command runs | Values are read again on every run; such commands ask by default and the approval shows the script's current body; approving trusts that body, like any build |
| Background command left running | At most 3 per worktree; stopped at `maxDurationSec` (default 8 h), with the worktree or its sandbox, and when the daemon exits; runs left from a crash are marked failed on start; only declared keys reach its input |
| One VM acting for another project | No tokens: identity is the relay channel the daemon opened into that VM |
| Agent edits `.hostbridge/project.json` to grant itself commands | Only the accepted config (hash in SQLite) is used; disk changes need review |
| Agent uses `request_command` to talk the user into a dangerous command | Same palette rules as imports (no shell strings, constrained params); risk hints; edit before approving; `auto` blocked for high-risk kept commands; one pending request per sandbox, 10 per hour; tool description tells the agent not to work around denials |
| Agent plants symlinks (`.hostbridge`, path arguments) to reach host files | No-follow reads, `O_EXCL` writes, path params resolved and confined to the project |
| An allowed command runs code the agent wrote (build scripts, compose files, git hooks) | Approval `ask` by default for such commands; HostBridge's own git (and the Git feature) disables hooks; documented per palette |
| Agent steals git credentials to push or read other repos | Isolated mode: the VM has no git credentials and no SSH agent; fetch and push run on the host. Mounted mode: the same, through `git-host` with approval (phase 7: the Git feature in both modes; pull requests through the host's `gh` login) |
| Malicious bundle from an isolated VM (huge, odd refs, crafted objects) | Size limit, `git bundle verify`, `transfer.fsckObjects`, only the worktree's own branch is taken, fetched into hidden `refs/hostbridge/<worktree>/*`, never checked out; pushed only as that branch, never forced; usual git hardening |
| Agent plants git hooks, `core.fsmonitor`, filter drivers or credential helpers in `.git/config`, which host git would run | Every HostBridge git call sets `core.hooksPath=/dev/null`, `core.fsmonitor=false`, blanks every configured filter driver and refuses `ext::`/`file` transports; remote operations refuse repo-local (including `include.path`d) `credential.*`, `core.sshCommand`, `core.askPass`, `core.gitProxy`, `core.alternateRefsCommand`/`Prefixes`, `gpg.*`, `push.gpgSign`, `url.*`, `http.*` settings and non-https/ssh remotes, and pushes always pass `push.gpgSign=false`. Tested with planted traps |
| Agent writes a malicious file the host later executes (git hooks, `package.json` scripts, `.vscode/tasks.json`) | Warn on changes to these files in the web UI; option to mount `.git/hooks` read-only |
| Web UI hijacked by a website (CSRF / DNS rebinding) | Daemon checks `Origin` and `Host`, requires a local session token for UI calls |

The last two rows matter most in mounted mode: the shared folder is a channel back to the host, so files the host runs automatically need attention.

## Roadmap and open questions

The first usable release is the mounted-mode MVP (phase 1): a Claude agent in an OrbStack VM that can run approved host commands over MCP.

| Phase | Scope | Done when |
| --- | --- | --- |
| 0 · Foundation ✅ built, check pending | Monorepo, daemon, DB · OrbStack provider · Add project + folder · Locked-down mounts | VM sees only `/workspace` (`pnpm phase0:check` on the Mac) |
| **1 · Mounted MVP** ✅ built, check pending | Stack auto-detect · VM bootstrap script · MCP server (channel-bound, no tokens) · Palette import/export · Approvals + audit log | Claude runs a host command (`pnpm phase1:check` on the Mac) |
| 2 · Editor + worktrees ✅ built, check pending | Open in VS Code · VS Code extension · Marketplace sources · Worktree + VM from a branch name · Full worktree delete | Claude opens from the IDE; a ticket's worktree is created and removed in one click (`pnpm phase2:check` on the Mac, then the extension by hand) |
| 3 · Central login + Flutter ✅ built, check pending | Claude login once on the host, delivered to every sandbox over the relay · `flutter` palette and stack detection | A new sandbox starts `claude` logged in without a prompt, and the agent runs `flutter_devices` on the host over MCP (`pnpm phase3:check` on the Mac) |
| 4 · Command requests ✅ built, check pending | `request_command` MCP tool · review UI with risk hints and edit before approve · approve once / always (saved as project override) / deny · rate limit, expiry, audit · *Sign in with Claude subscription* button · per-project opt-out of the shared login | Claude proposes a host command, the user approves it once and then always, and it shows up as a project command (`pnpm phase4:check` on the Mac) |
| 5 · Quality of life ✅ built, check pending | Worktree search, filters, sort and folding, with quick actions on the folded row · foldable project sections with a section bar · audit log filters · branch suggestions when creating a worktree · projects search, ⌘K jump-to and deep links · opt-in browser notifications · *Switch Worktree…* in the VS Code extension | A project with 20 worktrees: typing part of a branch name finds it, worktrees are folded by default, fold state survives a reload, and a notification opens the right worktree (web tests for the filter and fold logic, then by hand) |
| 6 · Isolated mode ✅ built, check pending | Mode per worktree (*Mounted \| Isolated*) · sandbox with its own clone seeded by a git bundle · `git_fetch` / `git_push` over the host with its credentials (push asks first) · host commands off in isolated worktrees · mode badges, filter, sync line, delete checks inside the sandbox · no git credentials or SSH agent in the sandbox | An isolated worktree on OrbStack: Claude commits in the sandbox, pushes with `git_push` after approval, the branch arrives on `origin`, and the sandbox holds no git credentials and no host mount (`pnpm phase6:check --remote <scratch repo>` on the Mac) |
| 7 · Isolated mode follow-ups ✅ built, check pending | *Open in VS Code (SSH)* for isolated worktrees with host-side checks (no credential bridge, no agent forwarding, probe again on close) · **host features**: `HostFeature` in core, per-project on/off and approval overrides, *Host features* panel; Git moved into it (auto-approved pushes possible) and serving mounted worktrees too, `git-host` palette retired · **Pull requests** feature for GitHub (`pr_create`, `pr_view`, `pr_checks`, `pr_comment` for the worktree's branch, via the host's `gh` login) · host commands stay off in isolated sandboxes · tags in bundles · fresher git state | An isolated worktree opens in VS Code over SSH, a `git push` to an https remote from its terminal gets no credentials, the Git feature pushes without asking once the project allows it, and the agent opens a draft pull request and reads its checks without any GitHub credential in the sandbox (`pnpm phase7:check --remote <scratch GitHub repo>` on the Mac, then the VS Code window by hand) |
| 8 · Command palettes, reworked ✅ built, check pending | Marketplaces only (HostBridge's own in the repo, on by default; no library) · install pinned by content hash, project.json v2 · **background commands** (start, read, send declared keys, stop) · param values read from the project (`melos-scripts`, `npm-scripts`) · per-command MCP tools on by default and palette hints in the MCP instructions · new content: `flutter` 2.0 (`flutter_test`, `flutter_analyze`, `flutter_run`/`flutter_attach` with hot reload, `build_runner`), `melos` · one *Commands* section per project, palette browser, *Marketplaces* in settings, running commands on the worktree card · no migration (dev data starts fresh) | In a Melos/Flutter project the agent runs `melos_run test` (value from the project, approval shows the script), `flutter_test`, starts `flutter_run` on a simulator, hot-reloads with `r` after an edit and stops it (`pnpm phase8:check` on the Mac, then hot reload by hand) |
| 9 · Shared sandboxes | **Project tabs** (Worktrees, Sandboxes, Commands, Audit log, Settings) instead of one long page, first and on its own · A sandbox belongs to the project, not to one worktree: many worktrees per sandbox (`worktrees.sandbox_id`), mode fixed per sandbox · isolated first (each worktree a `git worktree` of the sandbox's clone in `/workspace/<slug>`), mounted after (per-sandbox parent folder) · **New worktree dialog** (*Options…* next to the one-field create) with a *Sandbox* choice (new by default, or an existing one of the same mode) and an *Advanced* fold · *Sandboxes* tab and a page per sandbox: create empty, start/stop, setup shell as root for one-time manual setup, verify, delete with checks across all its worktrees · **confirmation listing the other worktrees** a stop, delete or verify reaches · worktree-bound MCP channels inside a shared sandbox · migration of today's 1:1 rows | Two isolated worktrees run in one sandbox that was set up by hand once: both reach the git feature for their own branch only, deleting one leaves the other and the sandbox, and a sandbox with unpushed work refuses deletion until the checks pass (`pnpm phase9:check --remote <scratch repo>` on the Mac) |
| 10 · Dev tools in sandboxes | Toolchains from the repository's version files installed with mise (+ Flutter), new provisioning step *Install tools* · project setup script (`.hostbridge/setup.sh` or `devcontainer.json` `postCreateCommand`) run in the sandbox · *Tools* panel · per-project template sandbox cloned for each worktree, rebuilt when version files change (fallback: checksummed download cache on the Mac) | A Flutter project's second isolated worktree is ready with the declared Flutter and Java versions without downloading them again, and the agent runs `flutter test` in the sandbox (`pnpm phase10:check` on the Mac) |
| 11 · Docker provider | Docker behind the provider interface, with network isolation from the Mac's localhost (internal network + egress proxy) · contract suite green | Both modes run on Docker and the isolation probe proves no host access (`pnpm phase11:check`) |

Not scheduled: signed palettes and verified publishers, more providers (Lima, UTM, cloud VMs), per-project read-only git tokens for private submodules in isolated VMs.

Phases run in order; each closes when its "done when" check passes end to end on a real project.

**Open questions**

- [x] How do we stop OrbStack sharing `/Users`? **Isolated OrbStack machines** (`--isolated --mount <project>:/workspace`), checked by an isolation probe on every create. See *Mounted mode*.
- [x] How does the agent reach the MCP server from an isolated machine? **A relay the daemon starts with `orbctl run`**, with a stdio shim for Claude Code. See *HostBridge MCP server*.
- [x] Git credentials in isolated mode? **None in the VM.** Code moves as git bundles through the provider; fetch and push run on the host with its own credentials. See *Isolated mode*.
- [ ] Network egress in the VM: open internet, an allowlist (Anthropic API, package registries, git host), or configurable per project?
- [x] Claude authentication in the VM? **Phase 3: one host login (`claude setup-token` or an API key) in the Keychain, handed to each sandbox over its relay.** See *Claude login*.
- [ ] Default approval policy for imported commands: `ask` or `auto`? *Phase 1: a command without `approval` gets `ask`; the import preview flags every `auto` command.*
- [ ] Where worktrees live by default: next to the project (`<project>.worktrees/`) or under `~/.hostbridge/worktrees/`? *Phase 2: next to the project, not configurable yet.*
- [ ] Browser UI plus daemon only, or also a desktop wrapper (Tauri / Electron)?
- [ ] Where the first marketplace lives: an internal git repository or a public one?
