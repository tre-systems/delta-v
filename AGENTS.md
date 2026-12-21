# Delta-V Coding Agent Guide

This file is for coding agents working in this repository. External game-agent
and MCP integration lives in [docs/AGENTS.md](./docs/AGENTS.md).

Use this as the entry point, then follow the owner docs below. Do not duplicate
long explanations when a canonical doc owns the topic.

## First Steps

- Run `git status --short --branch` before making changes and preserve any user
  edits you did not create.
- Use `rg` / `rg --files` for codebase search.
- Read the smallest relevant owner doc before editing. If prose and code
  disagree, treat code as authoritative and update the doc in the same change.
- Keep edits scoped to the request. Avoid drive-by refactors and unrelated
  formatting churn.
- Do not commit, push, deploy, run destructive Cloudflare operations, or delete
  data unless the user explicitly asks.

## Where To Look

| Task | Read first |
| --- | --- |
| Setup, hooks, verification, releases | [docs/CONTRIBUTING.md](./docs/CONTRIBUTING.md) |
| System shape, Durable Objects, persistence | [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) |
| Game rules, scenarios, victory conditions | [docs/SPEC.md](./docs/SPEC.md) |
| HTTP, WebSocket, state contracts, hex math | [docs/PROTOCOL.md](./docs/PROTOCOL.md) |
| Built-in AI, simulation scorecards, load tests | [docs/AI.md](./docs/AI.md) |
| Release checks and exploratory QA probes | [docs/TESTING.md](./docs/TESTING.md) |
| Security, rate limits, D1/R2 telemetry, triage | [docs/OPERATIONS.md](./docs/OPERATIONS.md) |
| External game agents and hosted MCP | [docs/AGENTS.md](./docs/AGENTS.md) |
| Playing via MCP as a test agent | [.claude/skills/play/SKILL.md](./.claude/skills/play/SKILL.md) |

## Project Shape

- `src/shared/` — side-effect-free rules engine, built-in AI, shared types, and
  agent observation/candidate helpers. No DOM, network, storage, logging, or
  non-injected randomness.
- `src/server/` — Cloudflare Worker, two Durable Objects (`GameDO`,
  `MatchmakerDO`), leaderboard, telemetry, R2 archive, and hosted Stateless MCP
  (`src/server/mcp/`).
- `src/client/` — Canvas renderer, DOM UI, reactive state (`reactive.ts`),
  audio, input, tutorial, local AI wiring, and secondary page bundles
  (`matches-page.ts`, `leaderboard-page.ts`).

## Commands

Install with `npm install` after `nvm use` (Node 25). Common checks:

```bash
npm run check:doc-links
npm run check:csp
npm run lint
npm run typecheck:all
npm test
npm run build
npm run test:e2e:smoke
npm run test:e2e:a11y
npm run simulate -- all 60 --ci
npm run verify:quick
npm run verify
```

Use the narrowest check that proves the change:

- Documentation-only: `npm run check:doc-links`.
- Shared rules or AI: targeted Vitest, then relevant `npm run simulate -- ...`
  scorecards.
- UI / static assets: targeted Vitest, `npm run check:csp`, `npm run build`,
  then Playwright verification at desktop and mobile breakpoints.
- Protocol, archive, leaderboard, or Cloudflare data paths: unit tests plus the
  relevant probes from [docs/TESTING.md](./docs/TESTING.md).
- Release-level confidence: `npm run verify` and `npx wrangler deploy --dry-run`.

If port 8787 is already in use for Playwright, set `E2E_PORT=8788`.

## Coding Rules

- **Shared layer purity:** keep `src/shared/` deterministic and side-effect-free.
  Turn-resolution entry points `structuredClone` input state and require an
  injected `rng` parameter. Never call `console.log/warn/error` or `Math.random`
  directly in `src/shared/` (enforced in `src/shared/import-boundary.test.ts`
  and Husky hooks).
- **No `cloudflare:workers` in non-DO server modules:** Worker routes and MCP
  handlers run directly in Node Vitest without mocking `cloudflare:workers`;
  keep shared helpers and constants out of `*-do.ts` files.
- **Factories over classes:** prefer plain functions and `createXxx()` factories
  unless the platform requires a class (`GameDO` and `MatchmakerDO` extend
  `DurableObject`). Avoid single-use pass-through wrapper files or one-line
  setter bags.
- **DOM & XSS boundary:** use `el()`, `text()`, `visible()`, `listen()`,
  `clearHTML()`, and `setTrustedHTML()` from [src/client/dom.ts](./src/client/dom.ts).
  Never assign `.innerHTML` outside `dom.ts`. Own explicit listener teardown via
  `createDisposalScope()` / `dispose()`.
- **Testing:** co-locate `*.test.ts` and `*.property.test.ts` next to source.
  Prefer behavior and rule assertions over mock-wiring tests. Keep Playwright
  focused on browser-only contracts (boot, multiplayer WS, storage, a11y).
- **Protocol compatibility:** keep public protocol changes additive unless
  doing a coordinated release per
  [docs/CONTRIBUTING.md#coordinated-releases](./docs/CONTRIBUTING.md#coordinated-releases).
- **Formatting & lint:** Biome (`npm run lint`) is authoritative; do not add
  parallel style rules by hand.

## Data And Operations

- Treat production Cloudflare data as sensitive. `wrangler tail` includes real
  IPs, geolocation, and TLS metadata; summarize or sanitize output.
- Never run D1/R2 cleanup, migrations, destructive SQL, or deploy commands
  without explicit user instruction.
- For data audits, use the query recipes in [docs/OPERATIONS.md](./docs/OPERATIONS.md)
  and [docs/TESTING.md](./docs/TESTING.md). Preserve Reyes, Kepler, and other
  named player history unless the user gives an explicit cleanup rule.

## Documentation Maintenance

- One owner doc per topic. Link instead of duplicating.
- If you add, rename, or remove Markdown docs, update [README.md](./README.md),
  this file if relevant, and `scripts/check-doc-links.mjs`.
