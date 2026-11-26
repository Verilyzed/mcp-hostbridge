# HostBridge

HostBridge runs AI coding agents inside isolated VMs next to your project folders, and will let them run only the host commands you approve over MCP. The full design is in [docs/design.md](docs/design.md).

**Status: phase 0 (foundation).** Add a project folder; HostBridge creates an isolated OrbStack machine that mounts only that folder at `/workspace`, and proves it with an isolation probe. MCP, palettes and approvals come in phase 1.

## Requirements

- macOS with [OrbStack](https://orbstack.dev) running (the daemon calls `orbctl` on the host)
- Node.js ≥ 22.13 and pnpm 10 (`corepack enable` or `npm i -g pnpm@10`)

## Getting started

```sh
pnpm install
pnpm build        # builds the web UI into apps/web/dist
pnpm dev          # daemon on http://127.0.0.1:7420, restarts on change
```

Open http://127.0.0.1:7420, choose a folder and add the project. The worktree goes `creating → ready` once the sandbox `hb-<name>` is up and the probe has passed. Open a shell in it with `orb -m hb-<name> -w /workspace`.

For UI work, run `pnpm dev:web` as well and open the Vite URL. It proxies `/api` to the daemon using the token from `~/.hostbridge/daemon.json`.

Without OrbStack (for example inside a Linux VM), start the daemon with an in-memory fake provider: `HB_PROVIDER=fake pnpm dev`.

## Phase 0 "done when" check

On the Mac:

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
| `apps/daemon` | Composition root, Fastify REST + SSE, SQLite (Drizzle + `node:sqlite`), process runner |
| `apps/web` | React UI (Vite, TanStack Query) |
| `scripts/phase0-check.ts` | End-to-end check against real OrbStack |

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
| `HB_LOG` | file | `stdout` logs to the terminal instead of `~/.hostbridge/logs/daemon.log` |

## Security notes

- The daemon listens only on 127.0.0.1. It rejects foreign `Host` headers (DNS rebinding) and foreign `Origin` headers. `/api` needs the session token from `daemon.json` (mode 0600) or the `SameSite=Strict` cookie the UI page sets.
- Projects cannot be `/`, your home folder or anything containing it, system folders, `~/Library`, or hidden folders in your home.
- A sandbox that fails the isolation probe is stopped and its worktree marked `failed`. HostBridge never takes over an existing machine it has no record of.
- OrbStack isolated machines share one Linux kernel; this is not a boundary against kernel exploits.
