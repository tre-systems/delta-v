# Delta-V Protocol & Data Contracts

HTTP routes, WebSocket messages, hex math, and error codes. Game rules live in [SPEC.md](./SPEC.md); system architecture lives in [ARCHITECTURE.md](./ARCHITECTURE.md); hosted MCP tools live in [AGENTS.md](./AGENTS.md); rate limits & auth live in [OPERATIONS.md](./OPERATIONS.md).

Authoritative TypeScript definitions always win over prose:

- `src/shared/types/protocol.ts` — `C2S` / `S2C` message unions
- `src/shared/types/domain.ts` — `GameState`, `Ship`, `Phase`, `ErrorCode`
- `src/shared/types/scenario.ts` — `ScenarioDefinition`, `ScenarioRules`
- `src/shared/protocol.ts` — runtime `C2S` / `S2C` validators

## HTTP Endpoints

| Route | Method | Purpose |
| --- | --- | --- |
| `/` | GET | Serve the game SPA (`index.html`) |
| `/matches`, `/leaderboard`, `/agents` | GET | Public match-history, leaderboard, and agent quick-start pages |
| `/create` | POST | Allocate a 5-char room code + creator `playerToken`; initialize `GameDO` |
| `/quick-match` | POST | Enqueue a matchmaking ticket (supports `agentSandbox: true` / `rendezvousCode`; `rendezvousCode` implies sandboxed; unverified `agent_*` keys return `403`) |
| `/quick-match/:ticket` | GET, DELETE | Poll ticket status (`waiting`, `matched`, `expired`) or cancel an active ticket (IP rate-limited) |
| `/join/:code` | GET | Preflight join/reconnect check (`{ ok, scenario, seatStatus }`) |
| `/replay/:code` | GET | Replay timeline (`?viewer=spectator&gameId=...` or `?playerToken=...`) |
| `/ws/:code` | GET (upgrade) | WebSocket upgrade to the room's `GameDO` |
| `/api/agent-token` | POST | Register an `agent_*` identity and mint a 24h HMAC `agentToken` (first call also returns once-disclosed `agentSecret`) |
| `/mcp` | POST | Hosted Stateless MCP endpoint (Bearer `agentToken`, JSON-RPC; see [AGENTS.md](./AGENTS.md)) |
| `/api/claim-name` | POST | Claim/rename a human leaderboard callsign for a `playerKey` |
| `/api/player-recovery/{issue,restore,revoke}` | POST | One-time human callsign recovery code lifecycle (D1 stores SHA-256 hash only) |
| `/api/leaderboard`, `/api/leaderboard/me` | GET | Public Glicko-2 leaderboard and per-player rank lookup |
| `/api/matches` | GET | `?status=live` (from `MatchmakerDO`) or archived history (`limit`, `before`, `scenario`, `winner`, `status=archived`) |
| `/version.json` | GET | Build-time `{ packageVersion, assetsHash }` |
| `/healthz` (aliases `/health`, `/status`) | GET | Liveness probe `{ ok, sha, bootedAt }` |
| `/telemetry`, `/error` | POST | Opt-in client reporting (JSON, ≤ 4 KB) |

Public read routes (`/healthz`, `/health`, `/status`, `/api/matches`, `/api/leaderboard`, `/api/leaderboard/me`, unauthenticated `/replay/:code`) return `Access-Control-Allow-Origin: *` plus the shared security headers in `src/server/response-headers.ts`. Authenticated `/replay/:code?playerToken=...` responses suppress wildcard CORS and emit `Cache-Control: private, no-store`. Rate limits: [OPERATIONS.md#2-rate-limits](./OPERATIONS.md#2-rate-limits).

## Room Lifecycle

1. `POST /create` (or `MatchmakerDO` pairing) allocates a 5-char room code (`CODE_CHARS`, 32⁵ combinations) and initializes `GameDO`.
2. Clients optionally preflight `GET /join/{code}?playerToken=X`, then connect via `GET /ws/{code}[?playerToken=X]`.
3. `resolveSeatAssignment()` (`src/server/protocol.ts`) matches tokens first, rejects invalid tokens (`403`), assigns open unclaimed seats to guests, or rejects full rooms (`409`).
4. Once both seats connect, `GameDO` starts the match and broadcasts `gameStart`.
5. Each validated `C2S` action runs through the shared engine, persists `currentState` + chunked events, restarts timers, and broadcasts one viewer-filtered state-bearing `S2C` frame (followed by `gameOver` when terminal).
6. Disconnecting starts a 30s grace alarm; reconnecting with `playerToken` resumes the seat, otherwise the room forfeits on timeout.

## WebSocket Protocol

All WebSocket frames are JSON discriminated unions validated at the boundary (`src/shared/protocol.ts`). Chat strings have ASCII control characters stripped (`sanitizeChatText`), whitespace collapsed/trimmed, and blank post-trim messages rejected.

- **Client → Server (`C2S`):** `fleetReady`, `astrogation`, `surrender`, `ordnance`, `emplaceBase`, `skipOrdnance`, `beginCombat`, `combat`, `combatSingle`, `endCombat`, `skipCombat`, `logistics`, `skipLogistics`, `rematch`, `chat`, `ping`.
- **Server → Client (`S2C`):** `welcome`, `spectatorWelcome`, `matchFound`, `gameStart`, `movementResult`, `combatResult`, `combatSingleResult`, `stateUpdate`, `gameOver`, `rematchPending`, `chat`, `error`, `actionAccepted`, `actionRejected`, `pong`, `opponentStatus`.

Every state-mutating action emits exactly one state-bearing `S2C` message (`gameStart`, `stateUpdate`, `movementResult`, `combatResult`, or `combatSingleResult`). Clients replace local state wholesale rather than delta-patching. Hidden-identity fields (`Ship.identity.hasFugitives`) are stripped per viewer via `filterStateForPlayer()` before send.

## Game State

- **`GameState`** (`src/shared/types/domain.ts`): `schemaVersion`, `gameId`, `scenario`, `scenarioRules`, `turnNumber`, `phase` (`waiting | fleetBuilding | astrogation | ordnance | combat | logistics | gameOver`), `activePlayer`, `ships[]`, `ordnance[]`, `pendingAsteroidHazards[]`, `destroyedAsteroids[]`, `destroyedBases[]`, `combatTargetedThisPhase`, `combatAttackGroupsThisPhase`, `players: [PlayerState, PlayerState]`, `outcome`.
- **`Ship`** (`src/shared/types/domain.ts`): `id`, `type`, `owner`, `originalOwner`, `position`, `velocity`, `fuel`, `cargoUsed`, `lifecycle` (`active | landed | destroyed`), `control` (`own | captured | surrendered`), `detected`, `heroismAvailable`, `overloadUsed`, `baseStatus`, `identity`, `pendingGravityEffects`, `damage.disabledTurns` (≥ 6 = eliminated).

### Scenario Definition

- **`ScenarioDefinition` & `ScenarioRules`** (`src/shared/types/scenario.ts`, populated in `src/shared/scenario-definitions.ts`): permissive defaults — omitted rule flags mean standard mechanics apply; `deriveCapabilities()` (`src/shared/scenario-capabilities.ts`) normalizes feature gates.
- **`SolarSystemMap`** (`src/shared/map-data.ts`): generated in TypeScript from body/ring definitions into `Map<HexKey, MapHex>` (`space | asteroid | planetSurface | sunSurface`, optional `gravity`, `base`, `body`).

## Hex Math

Flat-top axial coordinates (`q`, `r`) in `src/shared/hex.ts`:

| Index | Direction | `(dq, dr)` |
| --- | --- | --- |
| `0` | E | `(+1, 0)` |
| `1` | NE | `(+1, -1)` |
| `2` | NW | `(0, -1)` |
| `3` | W | `(-1, 0)` |
| `4` | SW | `(-1, +1)` |
| `5` | SE | `(0, +1)` |

Key primitives: `hexDistance`, `hexLineDraw`, `hexNeighbors`, `hexToPixel`, `pixelToHex`, `hexAdd`, `hexSubtract`, `hexKey` (branded `"q,r"`).

### Vector Movement Algorithm

`computeCourse(ship, burn, map)` in `src/shared/movement.ts` projects `predicted = position + velocity + burn (+ overload)`, traces `hexLineDraw`, records entered gravity hexes into `pendingGravityEffects` (optional for a single weak moon hex; mandatory on two consecutive weak hexes from the same body), and applies queued gravity deflections on the *next* turn.

## Error Model

`S2C` `error` frames carry an optional `ErrorCode` (`src/shared/types/domain.ts`):

- **Timing:** `INVALID_PHASE`, `NOT_YOUR_TURN`
- **Reference / Input:** `INVALID_SHIP`, `INVALID_TARGET`, `INVALID_SELECTION`, `INVALID_INPUT`
- **Auth / Limits / Consistency:** `NOT_ALLOWED`, `INVALID_PLAYER`, `RESOURCE_LIMIT`, `STATE_CONFLICT`
- **Room / Match:** `ROOM_NOT_FOUND`, `ROOM_FULL`, `GAME_IN_PROGRESS`, `GAME_COMPLETED`

Post-upgrade WebSocket rate-limit violations close the socket with code `1008`.
