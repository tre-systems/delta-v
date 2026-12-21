# Contributing

Contributor setup, git hooks, verification, and release procedure. See [README.md](../README.md) for project overview, [ARCHITECTURE.md](./ARCHITECTURE.md) for system design, and [AGENTS.md](../AGENTS.md) for coding conventions.

## Local Setup

```bash
nvm use                  # Node 25 (.nvmrc)
npm install
npx playwright install chromium
cp .dev.vars.example .dev.vars   # Enables DEV_MODE=1 placeholders locally
npx wrangler d1 migrations apply delta-v-telemetry --local
npm run dev
```

## Git Hooks (Husky)

Shared hook helpers live in [`.husky/_common.sh`](../.husky/_common.sh).

- **Pre-commit (`.husky/pre-commit`):**
  - Docs-only staged changes (`README.md`, `AGENTS.md`, `docs/*`, `.claude/skills/*`, `.agents/skills/*`) run only `npm run check:doc-links`.
  - Code changes run `npm run lint`, boundary grep checks (`innerHTML` outside `dom.ts`, direct `Math.random` in `shared/engine/`, `console.*` in `shared/`), and `npm run typecheck:all`.
- **Pre-push (`.husky/pre-push`):**
  - Docs-only pushes run only `npm run check:doc-links`.
  - Default fast gate runs `lint`, boundary checks, `typecheck:all`, `build`, plus `npm run simulate:smoke` when AI/engine/scenario files changed.
  - Set `DELTAV_FULL_PRE_PUSH=1 git push` to run the full local CI mirror (local D1 migrations, coverage, Playwright smoke + a11y on a free port, and `simulate all 60 -- --ci`).

Boundary invariants are also enforced in Vitest (`src/shared/import-boundary.test.ts`), so CI always checks them even if hooks are bypassed.

## Testing & Verification

```bash
npm run verify:quick   # lint + CSP hashes + typecheck:all + build
npm run verify         # full release gate (adds coverage, Playwright smoke + a11y, simulate all 60)
```

### Coverage

`npm run test:coverage` runs two sequential Vitest passes (`coverage/client` and `coverage/server-shared`) with thresholds defined in `vitest.coverage.shared.ts`. Both `npm test` and `test:coverage` pass `NODE_OPTIONS=--localstorage-file=/tmp/deltav-vitest-localstorage` for Node 25 compatibility.

### Playwright Ports

Default Playwright port is `8787` (`playwright.config.ts`). If `npm run dev` already holds `8787`, pass a free port:

```bash
E2E_PORT=8788 npm run test:e2e:smoke
E2E_PORT=8788 npm run test:e2e:a11y
```

## Coordinated Releases

Worker and static assets deploy as a single version line. Use this checklist when changing `GameState.schemaVersion`, `C2S`/`S2C` protocol shapes, replay projection semantics, or live D1 tables:

1. **Engine & protocol:** update `src/shared/types/domain.ts` (`schemaVersion`) and validators in `src/shared/protocol.ts`; run `npm run typecheck:all` and `npm run test:coverage`.
2. **Replay compatibility:** ensure `src/shared/engine/event-projector/` and archive tests still decode existing R2 replay payloads.
3. **MCP & docs:** update [docs/AGENTS.md](./AGENTS.md), [docs/PROTOCOL.md](./PROTOCOL.md), and `static/agents.html` if actions or tools changed; run `npm run mcp:sandbox-smoke` against local or staging Worker.
4. **Forward-only D1 migrations:** add `migrations/000N_description.sql` and test locally (`npx wrangler d1 migrations apply delta-v-telemetry --local`). CI applies remote migrations before deploying the Worker.
5. **Bundle & dry-run:** run `npm run build` (verifying `dist/version.json` `assetsHash` and `npm run check:csp`) and `npx wrangler deploy --dry-run`.
6. **Deploy:** `npm run deploy` runs `scripts/check-deploy-secrets.mjs` before `wrangler deploy`. Verify `GET /healthz` and `GET /version.json` after rollout.
