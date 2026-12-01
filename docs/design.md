# HostBridge

Status: draft · 2026-11-30 · phases 0–5 implemented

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
- **VM provider** — a TypeScript interface; v1 implements it with OrbStack's `orbctl` CLI. Docker follows in phase 6; other providers (Lima, UTM, cloud VMs) can plug in behind the same interface later.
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
    UC["Use cases<br/>CreateWorktree, DeleteWorktree,<br/>RunCommand, ApproveRequest, ImportPalette, …"]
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
| `packages/palettes` | nothing (JSON files) |
| `packages/guest` | nothing (plain Node script copied into sandboxes) |
| `apps/daemon` | `core`, `providers`, `palettes`, `guest` |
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
4. A bootstrap script (run only after isolation is proven) installs Node, Claude Code from Anthropic's signed apt repository (key fingerprint pinned), the HostBridge guest agent, and the apt packages stack detection suggested, then registers the `hostbridge` MCP server for the VM's default user (`claude mcp add --scope user hostbridge -- hostbridge-mcp`).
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

In isolated mode nothing is shared: the VM holds its own clone of the repository, and code moves between host and VM only through git.

- **Setup:** HostBridge copies the project's commits into the VM (see *Moving code*) and checks out the branch in `/workspace`, which is a folder in the VM, not a mount.
- **Sync:** the agent commits locally in the VM; HostBridge brings the commits back to the host on request. No git server sits in between.
- **Editing:** the host VS Code connects over Remote-SSH to the VM folder, or the user keeps the host folder open and uses the VS Code extension to open the in-VM Claude terminal (see *Quality of life*).
- **MCP:** the same HostBridge MCP server is available, but palettes that act on host files are disabled by default, because the host copy may differ from the VM copy.
- **Use when:** running untrusted code, long autonomous runs, or several agents on the same repo where shared files would collide.

Isolated mode comes in phase 6, together with the Docker provider: create, copy in, open terminal, remove, and sync over git bundles.

**Moving code (git bundles over the provider)**

Isolated VMs cannot reach the host, so the host starts every transfer through the provider (`orbctl run`, `docker exec`). A git bundle is a single file of commits: pure data, so the host never runs a program inside the VM to read it, and it works the same for every provider.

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

| Step | Who | How |
|---|---|---|
| First copy | Host | `git fetch origin` with the host's credentials, then `git bundle create - <branch> …` piped into the VM; the VM runs `git clone` from the bundle file and checks out the branch |
| Update the VM | Host | Host fetches `origin`; an incremental bundle (`^<last sent>`) goes in; the VM fetches it into `refs/remotes/host/*`; the agent merges or rebases itself |
| Bring work back | Host | The VM writes `git bundle create - <branches>` to stdout; the host runs `git bundle verify` and fetches it into `refs/remotes/hb-<sandbox>/*`, never into the user's own branches |
| Push / pull request | Host | *Push* button (or `git-host` / `gh` palette commands with approval): pushes `refs/remotes/hb-<sandbox>/<branch>` to `origin` as `<branch>` with the host's credentials |

- Bundles from the VM are treated like a fetch from a stranger's fork: size limit (`HB_BUNDLE_MAX_MB`, default 500), `git bundle verify` first, only `refs/heads/*` are taken, branch names checked like worktree branches, and the usual HostBridge git hardening applies (no hooks, no filters, no repo-local `credential.*`). Nothing is checked out on the host automatically.
- Not chosen: the VM as a live git remote (`ext::orb … git-upload-pack`). It needs the `ext::` transport that HostBridge refuses on purpose, and it would run the VM's own `git-upload-pack`, which the agent can replace.

**Git credentials: none in the VM**

- The VM gets no git credentials: no token, no `~/.git-credentials`, no credential helper, no `origin` URL with credentials, and no SSH agent (the isolation probe fails if one is visible, for OrbStack and Docker alike). Everything that talks to GitHub runs on the host with the host's own credentials.
- Only `user.name` and `user.email` are copied from the host's git config, so commits carry the right author. Nothing else from `~/.gitconfig` goes in.
- Commits are not signed in the VM; signing keys stay on the host.
- Private submodules and private git dependencies are not supported in the VM (not needed by the team). If that changes later: a narrow, read-only per-project token in the Keychain, handed out over the relay by a `hostbridge-git-credential` helper for allowed hosts only, like the Claude login.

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
| `get_command_log` | Fetches the full output of an earlier run |
| `get_project_config` | Returns the project's non-secret settings (paths, mode, enabled palettes) |
| `request_command` | Proposes a host command no palette offers; blocks until the user runs it once, keeps it, or denies it (see *Command requests*) |

Each enabled command can also be exposed as its own MCP tool (e.g. `ios_build`), so the agent sees a clear, typed tool list instead of one generic runner. This is a per-project setting.

**Execution model**

- Commands are templates, not shell strings: `xcodebuild -scheme {{scheme}} -destination {{destination}}`. Arguments are validated against a JSON schema and passed as argv, never through a shell.
- Working directory defaults to the project root on the host; a command may only set a `cwd` inside it.
- Per command: timeout, environment allowlist, and an approval policy — `auto`, `ask` (prompt in the web app, with a macOS notification) or `deny`. Host commands get only `PATH` (`HB_COMMAND_PATH`), `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TMPDIR` plus the names the command lists in `env`.
- `ask` blocks the MCP call until the user decides, up to `HB_APPROVAL_TIMEOUT_SEC` (default 600 s); then the request expires and the agent gets a tool error. A denial's optional reason is passed to the agent. Approvals left open by a daemon restart are expired on start.
- `path` params accept a project-relative path or one under `/workspace`; they are resolved with symlinks followed and refused if they end up outside the project. The host path is what the command receives.
- Every run is written to an audit log with project, command, arguments, user decision, exit code and duration.

**Configuration through MCP**

The agent may read the project configuration (`get_project_config`) and propose changes by editing `.hostbridge/project.json` in `/workspace`. Changes only take effect after the user accepts them in the web app (see *Source of truth for configuration*).

## Command palettes and marketplace

A palette is a versioned JSON file of command templates; projects install palettes from a marketplace, local files or a URL, and can override individual commands.

**Palette format (draft)**

```json
{
  "schemaVersion": 1,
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

- `schemaVersion` versions the file format; `version` (semver) versions the palette's content. The loader migrates older `schemaVersion`s forward and refuses newer ones with a clear message.
- **Substitution:** `{{name}}` is replaced inside a single argv element only; one placeholder never expands into several arguments. Partial use is allowed (`"--scheme={{scheme}}"`).
- Values are inserted literally (no shell, so no escaping), but each param's schema must constrain them: `enum`, `pattern`, or `type: "path"`, which is resolved and must stay inside the project root.
- A param without a constraint is rejected at import unless explicitly marked `"unconstrained": true`, which the import diff highlights.
- Unknown placeholders or unused params fail validation at import, not at run time.

**Operations**

- **Export:** any palette, or a project's full command set, exports to a `.hbpalette.json` file.
- **Import:** from file, URL or clipboard. HostBridge shows a diff of every command and its approval policy before it is enabled.
- **Install to project:** a project references `paletteId@version`; per-project overrides (approval, defaults, disabled commands) are stored separately so palette updates stay clean.
- **Update:** new versions are offered, never auto-applied; a change to `exec` or `approval` always requires re-approval.

**Marketplace**

- v1: a git repository (or a folder) containing palettes plus an `index.json`; HostBridge can be pointed at several such sources, e.g. a team-internal one. Git sources (https or ssh URLs) are shallow-cloned into `~/.hostbridge/marketplaces/<id>` and fast-forwarded on *Update*.

```json
{
  "schemaVersion": 1,
  "name": "Team palettes",
  "palettes": [
    { "id": "ios-dev", "version": "1.3.0", "path": "palettes/ios-dev-1.3.0.json", "description": "…" }
  ]
}
```

  Paths must stay inside the source; the palette file's own `id` and `version` must match its index entry. Importing from a marketplace goes through the same preview and rules as any import. Newer versions of installed palettes are shown on the project page, never applied.
- Later (not scheduled): ratings, verified publishers and signed palettes.
- Starter palettes: `git-host` (push with host credentials), `docker-compose`, `ios-dev`, `android-dev`, `flutter`, `browser-open`, `db-local`. A `pubspec.yaml` suggests `flutter` and `android-dev`.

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
- **Terminal command.** `attachArgv` starts `/usr/local/bin/hostbridge-claude` instead of `claude`; the VS Code extension needs no change. Before every relay start the daemon reinstalls `guest.js` and both wrappers as root, so sandboxes made by older versions get the launcher too.
- **Storage.** `KeychainSecretStore` writes through `security -i` on stdin (base64 value, service `HostBridge`), so the secret never shows in a process list. On Linux dev machines a `0600` file `~/.hostbridge/secrets.json` stands in.
- **API.** `GET`/`PUT`/`DELETE /api/settings/claude-login`; `GET` returns kind, date and the last four characters, never the secret.
- **Rotation.** Replacing the credential in the UI applies to every sandbox on the next `claude` start; *Sign out* deletes it from the Keychain. Each project has a switch (*Claude login* on the project page, `PUT /api/projects/:id/claude-login`, stored locally in SQLite, not in `project.json`) to keep per-VM login for its sandboxes.
- **Sign in from the UI (phase 4).** *Settings → Sign in with Claude subscription* runs `claude setup-token` on the Mac inside `script` (it expects a terminal). The browser opens for the sign-in; the page shows the sign-in link in case it did not, and a field for the code if `setup-token` asks for one. The printed token is picked out of the terminal output and saved to the Keychain; it is never logged or sent to the UI. Needs `claude` on the daemon's `HB_COMMAND_PATH`; pasting a token stays as the fallback. API: `GET`/`POST`/`DELETE /api/settings/claude-login/sign-in`, `POST …/sign-in/code`.
- **Fallback.** Without a stored credential, `hostbridge-claude` runs plain `claude`, which prompts for a login as in phases 1–2.

**Not chosen**

- *Copying the host's `~/.claude/.credentials.json`:* its refresh token rotates, so several VMs refreshing in parallel log each other out, and it would hand over the host's full session.
- *An auth proxy on the host* (`ANTHROPIC_BASE_URL` pointing at a guest port forwarded over the relay; the daemon adds the credential): the token never enters the VM at all, but every API call then goes through HostBridge. This is a candidate for later if leaking the token turns out to be the bigger risk.

**Accepted risk:** the agent runs as the same user as `claude` and can read the credential from its environment or ask the relay for it. A per-VM login has the same exposure; the difference is that one leaked token now works for all sandboxes. The UI says so, and *Sign out* plus a new `setup-token` revokes it.

## Quality of life

Two VS Code integrations remove most of the friction: a button in the web app that opens the project, and an extension that opens Claude inside the VM from the host window.

**Open in VS Code (web app)**

- Mounted mode: opens the host folder locally (`vscode://file/<path>`), per worktree.
- Isolated mode: opens the VM folder via Remote-SSH (`vscode://vscode-remote/ssh-remote+<vm>/home/dev/<project>`); OrbStack exposes each machine over SSH, so no extra setup is needed.

**HostBridge VS Code extension**

- A status-bar button and command *HostBridge: Open Claude in VM* while the host folder is open.
- The extension asks the daemon which worktree contains the open folder (`GET /api/lookup?path=`, deepest match by path), and the daemon returns the provider's terminal command (`orb -m <vm> -u <user> -w <path in VM> claude`), so the extension stays provider-agnostic. A stopped sandbox is started and its isolation proven again before the terminal opens.
- Works for both modes: in mounted mode the path in VM is `/workspace`; in isolated mode it is the clone path, so you keep the host folder open in the editor while the agent works on its own copy.
- Extras: VM status (running / stopped) in the status bar, start VM on demand, a *HostBridge Approvals* view in the Explorer with Run/Deny, a notification for each new approval, and *New Worktree for Branch…* which opens the new worktree in a new window when ready.
- Packaging: `pnpm --filter hostbridge-vscode package` builds `apps/vscode/hostbridge.vsix` for `code --install-extension`.

**Other ideas**

- Snapshot / reset VM to its post-bootstrap state.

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
    palettes/        # built-in starter palettes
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

**Main data model:** `Project`, `Worktree` (with `state`), `Sandbox`, `Palette`, `ProjectPalette` (install + overrides), `CommandRun` (audit log), `ApprovalRequest`, `CommandRequest`.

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
| Malicious or careless palette from the marketplace | Import diff + explicit approval; `exec` and `approval` changes force re-approval; signed palettes later |
| One VM acting for another project | No tokens: identity is the relay channel the daemon opened into that VM |
| Agent edits `.hostbridge/project.json` to grant itself commands | Only the accepted config (hash in SQLite) is used; disk changes need review |
| Agent uses `request_command` to talk the user into a dangerous command | Same palette rules as imports (no shell strings, constrained params); risk hints; edit before approving; `auto` blocked for high-risk kept commands; one pending request per sandbox, 10 per hour; tool description tells the agent not to work around denials |
| Agent plants symlinks (`.hostbridge`, path arguments) to reach host files | No-follow reads, `O_EXCL` writes, path params resolved and confined to the project |
| An allowed command runs code the agent wrote (build scripts, compose files, git hooks) | Approval `ask` by default for such commands; `git-host` disables hooks; documented per palette |
| Agent steals git credentials to push or read other repos | Isolated mode: the VM has no git credentials and no SSH agent; fetch and push run on the host. Mounted mode: the same, through `git-host` with approval |
| Malicious bundle from an isolated VM (huge, odd refs, crafted objects) | Size limit, `git bundle verify`, only `refs/heads/*` with checked names, fetched into `refs/remotes/hb-<sandbox>/*`, never checked out automatically; usual git hardening |
| Agent plants git hooks, `core.fsmonitor`, filter drivers or credential helpers in `.git/config`, which host git would run | Every HostBridge git call sets `core.hooksPath=/dev/null`, `core.fsmonitor=false`, blanks every configured filter driver and refuses `ext::`/`file` transports; remote operations refuse repo-local `credential.*`, `core.sshCommand`, `url.*`, `http.*` settings and non-https/ssh remotes. Tested with planted traps |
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
| 6 · Isolated mode + Docker | Isolated mode: VM with its own clone, open terminal, remove · sync with git bundles over the provider (copy in, update, bring back into `refs/remotes/hb-<sandbox>/*`) · *Push* from the host · no git credentials or SSH agent in the VM · Docker provider behind the existing provider interface | A project runs in isolated mode on Docker; Claude commits in the sandbox, the branch comes back to the host and is pushed with the host's credentials, and the sandbox holds no git credentials (`pnpm phase6:check`) |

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
