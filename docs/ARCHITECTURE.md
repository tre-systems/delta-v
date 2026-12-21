# Delta-V Architecture & Design

System topology, Durable Object design, persistence model, and module inventory. Game rules live in [SPEC.md](./SPEC.md); wire contracts live in [PROTOCOL.md](./PROTOCOL.md); AI & simulation live in [AI.md](./AI.md); operations & security live in [OPERATIONS.md](./OPERATIONS.md); contributor workflow lives in [CONTRIBUTING.md](./CONTRIBUTING.md).

**Deployment assumption:** Client and Worker ship as a single version line (`npm run build` + `wrangler deploy`). Prefer additive JSON changes; when bumping `GameState.schemaVersion`, follow [CONTRIBUTING.md#coordinated-releases](./CONTRIBUTING.md#coordinated-releases).

## 1. High-Level Topology

```text
src/shared/   Side-effect-free rules engine, built-in AI, shared types, agent observation builders
src/server/   Cloudflare Worker, 2 Durable Objects (GameDO, MatchmakerDO), hosted MCP, D1/R2 archive
src/client/   Canvas 2D renderer, reactive DOM UI, input/session orchestration, secondary page bundles
```

```mermaid
flowchart LR
  Browser["Browser SPA (/ + /matches + /leaderboard)"]
  Agent["External MCP Client (POST /mcp)"]
  Worker["Cloudflare Worker (src/server/index.ts)"]
  GameDO["GameDO (1 per active room)"]
  MatchmakerDO["MatchmakerDO (singleton: queue + live registry)"]
  Engine["Shared Engine (src/shared/)"]
  D1["D1 (events, match_archive, player, match_rating)"]
  R2["R2 (MATCH_ARCHIVE replays)"]

  Browser <-->|HTTP + WebSocket| Worker
  Agent <-->|Stateless MCP HTTP| Worker
  Worker --> GameDO
  Worker --> MatchmakerDO
  Worker --> D1
  GameDO --> Engine
  GameDO --> D1
  GameDO --> R2
  MatchmakerDO -->|room init| GameDO
```

### Cloudflare Bindings (`wrangler.toml`)

| Binding | Type | Purpose |
| --- | --- | --- |
| `GAME` | Durable Object (`GameDO`) | One room per active match — live `currentState`, chunked event log, WebSockets, alarms, MCP wait/action endpoints |
| `MATCHMAKER` | Durable Object (`MatchmakerDO`) | Singleton (`global`) — quick-match queue, seat pairing, Official Bot fallback, and "Live now" match registry |
| `DB` | D1 (`delta-v-telemetry`) | Telemetry `events`, `match_archive` metadata, `player`, `player_recovery`, `agent_credential`, `match_rating` |
| `MATCH_ARCHIVE` | R2 (`delta-v-match-archive`) | Completed match JSON archives (`matches/{gameId}.json`) |
| `ASSETS` | Static Assets (`dist/`) | Bundled JS/CSS, fonts, HTML entrypoints |
| `*_RATE_LIMITER` | Rate Limit (`CREATE`, `TELEMETRY`, `ERROR`, `MCP`) | Edge rate-limiting layers (see [OPERATIONS.md#2-rate-limits](./OPERATIONS.md#2-rate-limits)) |

### Architectural Stance

- **Side-effect-free shared engine.** `src/shared/` performs zero I/O; turn-resolution entry points clone state and require injected `rng`.
- **Direct live state + replay event stream.** `GameDO` persists `currentState` directly in DO storage for fast, zero-reprojection live turns and reconnects, while appending chunked `EngineEvent` envelopes + checkpoints so completed matches archive cleanly to R2. `src/shared/engine/event-projector/` remains intact for projecting historical R2 replays.
- **Scenario-driven rules.** `ScenarioRules` flags and `aiConfigOverrides` vary scenario behavior without branching core engine code.
- **Factory-first, framework-free.** Only `GameDO` and `MatchmakerDO` extend `DurableObject`. Client rendering uses HTML5 Canvas 2D and a small local signals runtime (`src/client/reactive.ts`).

---

## 2. Layer Design

### A. Shared Engine & AI (`src/shared/`)

| Module | Responsibility |
| --- | --- |
| `hex.ts`, `util.ts`, `assert.ts`, `ids.ts`, `constants.ts` | Axial hex math, collection utilities, branded IDs, ship & combat constants |
| `types/{domain,protocol,scenario}.ts` | Authoritative types for `GameState`, `C2S`/`S2C`, and `ScenarioDefinition` |
| `protocol.ts`, `player.ts`, `replay.ts` | Runtime C2S validation, player keys/usernames, replay timeline types |
| `map-data.ts`, `scenario-definitions.ts`, `scenario-capabilities.ts` | Solar system bodies, gravity rings, bases, scenario definitions and derived capability flags |
| `movement.ts`, `combat.ts` | Vector physics, deferred gravity, line-of-sight, odds & damage tables |
| `engine/` | Phase processors (`astrogation`, `ordnance`, `logistics`, `combat`, `fleet-building`, `victory`, `post-movement`, `turn-advance`), `engine-events.ts`, `viewer-filter.ts`, and `event-projector/` (for R2 replay projection) |
| `ai/` | Config-weighted scoring (`config.ts`, `scoring.ts`, `doctrine.ts`), phase planners (`astrogation.ts`, `ordnance.ts`, `logistics.ts`, `combat.ts`, `fleet.ts`), and intent-first `plans/{index,tactical,passenger}.ts` |
| `agent/` | Observation, candidate generation, candidate labeling, readiness metadata, and action-effect previews shared by hosted MCP |
| `rating/glicko2.ts`, `rating/provisional.ts` | Glicko-2 calculation and provisional thresholds |

### B. Server (`src/server/`)

| Module | Responsibility |
| --- | --- |
| `index.ts`, `room-routes.ts`, `reporting.ts`, `response-headers.ts` | Worker router, static asset rewrite/CSP/CORS headers, `/create`, `/join`, `/replay`, `/ws`, `/telemetry`, `/error`, `/healthz`, daily retention cron |
| `protocol.ts`, `crypto.ts`, `env.ts`, `sentry.ts` | Room code & token helpers, seat assignment, SHA-256/base64url helpers, bindings, Sentry wrapper |
| `matchmaker-do.ts`, `matches-list.ts` | Singleton `MatchmakerDO` (quick-match queue + live match registry `/live/*`) and `GET /api/matches` |
| `auth/` | HMAC-signed 24h `agentToken` and 4h `matchToken` signing + `POST /api/agent-token` (`agent-token-route.ts`, `agent-credential-store.ts`, `tokens.ts`) |
| `mcp/` | Hosted Stateless MCP (`POST /mcp`, protocol `2026-07-28` + `2025-11-25` compat), tool/resource handlers, `game://` rules/match resources |
| `leaderboard/` | Callsign claiming, human recovery codes (`player-recovery`), Glicko-2 match writer, `GET /api/leaderboard` and `/me` |
| `game-do/game-do.ts` | `GameDO` class composing HTTP, WebSocket, alarm, and MCP handlers |
| `game-do/{http,ws,alarm}.ts` | Room init/join/replay/upgrade, hibernatable WebSocket message/close + per-socket rate limit, single-alarm scheduler (disconnect grace, turn timeout, inactivity cleanup) |
| `game-do/{actions,publication,message-builders,action-guards,bot}.ts` | Action execution choke point (`runGameStateAction`), publication pipeline (`publishStateChange`: persist `currentState`, append events, archive, timer, viewer-filtered broadcast), bot/autoplay actions |
| `game-do/{archive,match-archive,projection,match,session,storage-keys,telemetry}.ts` | Chunked event storage, R2 + D1 archival, replay projection, rematch, disconnect grace, DO lifecycle logging |
| `game-do/{mcp-handlers,mcp-session-state,state-waiters}.ts` | Hosted MCP observation/validation/action/wait/event-buffer endpoints inside `GameDO` |

### C. Client (`src/client/`)

| Area | Responsibility |
| --- | --- |
| `main.ts`, `game/client-kernel.ts` | Browser bootstrap and composition root (`createGameClient()`) |
| `dom.ts`, `reactive.ts`, `messages.ts`, `audio.ts`, `input.ts`, `tutorial.ts`, `telemetry.ts`, `viewport.ts` | Trusted DOM helpers, signals/effects/scopes, message catalog, Web Audio, pointer/touch/minimap input, guided tutorial, opt-in telemetry |
| `game/` | Reactive `ClientSession` (`session-model.ts`, `session-signals.ts`), `PlanningStore` (`planning.ts`), `phase.ts` (`ClientState`, `InteractionMode`, entry/transition pipeline), `connection.ts`, `transport.ts`, `session-api.ts`, `session-controller.ts`, `command-router.ts`, phase actions (`astrogation-actions.ts`, `combat-actions.ts`, `ordnance-actions.ts`), `hud-controller.ts`, `hud-view-model.ts`, `replay-controller.ts`, `navigation.ts`, `presentation.ts` |
| `renderer/` | Canvas 2D shell (`renderer.ts`), `camera.ts`, cached static layer (`static-scene.ts`, `scene.ts`, `map.ts`), entities/ships/trails (`entities.ts`, `ships.ts`), course previews & vectors (`course.ts`, `vectors.ts`), combat/ordnance overlays & FX (`combat.ts`, `overlay.ts`, `effects.ts`, `toast.ts`), `minimap.ts`, `animation.ts`, `draw.ts` |
| `ui/` | `ui.ts` coordinator, `screens.ts`, `hud.ts`, `hud-chrome-view.ts`, `lobby-view.ts`, `overlay-view.ts`, `ship-list-view.ts`, `fleet-building-view.ts`, `game-log-view.ts`, `scenario-briefing-view.ts`, `layout.ts`, `events.ts`, `formatters.ts` |
| `matches-page.ts`, `leaderboard-page.ts` | Standalone bundled ES modules for `/matches` and `/leaderboard` (using `dom.ts` `el()` builders, zero inline scripts) |

---

## 3. Data Flow & Phase Lifecycle

### Sequential I-Go-You-Go Turn Flow

Delta-V uses **I-Go-You-Go** turns (only `fleetBuilding` is simultaneous): the active player completes `astrogation` → `ordnance` → `combat` → `logistics`, then turn control passes to the opponent.

```mermaid
stateDiagram-v2
  [*] --> fleetBuilding : scenarios with credits
  [*] --> astrogation : fixed-fleet scenarios
  fleetBuilding --> astrogation : both seats send fleetReady
  astrogation --> ordnance : active player submits burns & movement resolves
  astrogation --> combat : no launchable ordnance
  astrogation --> logistics : no ordnance or combat
  astrogation --> astrogation : next player's turn (no follow-up phases)
  ordnance --> combat : launches / skipOrdnance
  ordnance --> logistics : no combat
  combat --> logistics : combat / endCombat / skipCombat (if transfers eligible)
  combat --> astrogation : no logistics (active player flips)
  logistics --> astrogation : transfers / skipLogistics (active player flips)
  astrogation --> gameOver : victory condition met
  combat --> gameOver : victory condition met
```

### Authoritative Action Pipeline

```mermaid
sequenceDiagram
  participant Client as Browser / MCP Client
  participant DO as GameDO
  participant Engine as Shared Engine
  participant Store as DO Storage / R2 / D1

  Client->>DO: C2S action (WS or POST /mcp)
  DO->>DO: validateClientMessage() + seat/phase guards
  DO->>Engine: process*(currentState, action, map, rng)
  Engine-->>DO: nextState + movements/results + EngineEvent[]
  DO->>Store: save currentState + append chunked events
  DO-->>Client: viewer-filtered S2C state-bearing frame (+ gameOver if terminal)
  opt Match ended
    DO->>Store: archive full JSON to R2 + metadata/ratings to D1
  end
```

### Build & Caching Pipeline

- `esbuild.client.mjs` bundles `dist/client.js`, `dist/matches.js`, and `dist/leaderboard.js` in one ESM pass (`npm run build` minifies; `--watch` enables live rebuilds).
- `scripts/bundle-style-css.mjs` inlines `static/styles/*.css` into `dist/style.css`, copies `static/pages.css` and assets into `dist/`, hashes the built JS/CSS/SW bytes, stamps `?v=<hash>` onto HTML asset links, injects `__BUILD_HASH__` into `dist/sw.js`, and writes `dist/version.json`.
- `static/_headers` pairs `?v=<hash>` bundles and fonts with `Cache-Control: public, max-age=31536000, immutable`, while HTML routes return `no-store`.
