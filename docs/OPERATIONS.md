# Delta-V Operations: Security, Rate Limits, Telemetry, and Triage

Authoritative reference for server security controls, rate limits, D1/R2 observability, incident triage queries, data retention, and technical privacy posture. System architecture lives in [ARCHITECTURE.md](./ARCHITECTURE.md); wire routes live in [PROTOCOL.md](./PROTOCOL.md); hosted MCP flow lives in [AGENTS.md](./AGENTS.md).

## 1. Security Posture

### Authoritative Server Invariants

- All WebSocket and MCP actions resolve server-side against `src/shared/engine/` after runtime validation (`src/shared/protocol.ts`).
- Hidden-identity state (`Ship.identity.hasFugitives`) is stripped per viewer via `filterStateForPlayer()` before any WebSocket broadcast, replay, or spectator response.
- Room codes use cryptographic randomness (`32⁵ ≈ 33.6M` combinations, `src/server/protocol.ts`) and collision checks at `/create`. Creator seat 0 is token-protected; guest seat 1 is room-code based for friendly play.
- All client DOM `innerHTML` writes are restricted to `setTrustedHTML()` and `clearHTML()` in `src/client/dom.ts` (enforced by `src/shared/import-boundary.test.ts` and Husky hooks). Secondary pages (`/matches`, `/leaderboard`) use bundled ES modules with `el()` DOM construction and zero inline scripts.
- Shared response security headers (`src/server/response-headers.ts`, mirrored in `static/_headers` and verified by `npm run check:csp` + `response-headers.test.ts`): strict `Content-Security-Policy` (single SHA-256 hash for `index.html`'s boot script, no `'unsafe-inline'` in `script-src`), `Strict-Transport-Security`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy`.

### Remote MCP Token Model

- `agentToken` (24h, HMAC-SHA-256 signed with `AGENT_TOKEN_SECRET`) authenticates `POST /mcp` via `Authorization: Bearer …`.
- `agentSecret` is returned once on first `POST /api/agent-token` registration; D1 `agent_credential` stores only its SHA-256 hash.
- `matchToken` (4h, HMAC-SHA-256 signed with `AGENT_TOKEN_SECRET`) binds `{ code, playerToken }` to a SHA-256 hash of the issuing `agentToken` so raw room credentials stay out of LLM prompts and leaked match tokens cannot be replayed under another Bearer.
- `POST /quick-match` with an `agent_*` `playerKey` requires a verified agent Bearer so leaderboard rows cannot self-tag `is_agent` from the prefix alone.
- **Fail closed:** when `AGENT_TOKEN_SECRET` is unset and `DEV_MODE !== "1"`, `/mcp` and `/api/agent-token` return `500 server_misconfigured`. `npm run deploy` runs `scripts/check-deploy-secrets.mjs` to block production deploys missing `AGENT_TOKEN_SECRET`.

## 2. Rate Limits

Canonical rate-limit table (`src/server/reporting.ts`, `src/server/game-do/ws.ts`, `src/server/mcp/handlers.ts`, `wrangler.toml`):

| Endpoint / scope | Limit | Window | Scope | Layer | On exceed |
| --- | --- | --- | --- | --- | --- |
| `POST /create`, `/api/agent-token`, `/quick-match`, `/api/claim-name`, `/api/player-recovery/*` | 5 | 60 s | salted hashed IP | Worker in-memory + `CREATE_RATE_LIMITER` edge binding | `429` + `Retry-After` |
| `POST /mcp` | 120 (auth) / 20 (anon) | 60 s | Bearer token hash or salted hashed IP | `MCP_RATE_LIMITER` binding + 16 KB body cap + 2,000-element arg cap (bypassed in `DEV_MODE=1`) | JSON `429` + `Retry-After` |
| `GET /ws/:code` (upgrade) | 20 | 60 s | salted hashed IP | Worker in-memory | `429` |
| `GET /join/:code`, `/quick-match/:ticket`, `/api/matches`, `/api/leaderboard`, `/api/leaderboard/me` | 100 | 60 s | salted hashed IP | Worker in-memory (shared probe bucket) | `429` |
| `GET /replay/:code` | 250 | 60 s | salted hashed IP | Worker in-memory (separate replay bucket) | `429` |
| `POST /telemetry` | 120 | 60 s | salted hashed IP | `TELEMETRY_RATE_LIMITER` + in-memory fallback, 4 KB cap | `429` |
| `POST /error` | 40 | 60 s | salted hashed IP | `ERROR_RATE_LIMITER` + in-memory fallback, 4 KB cap | `429` |
| WebSocket messages (post-upgrade) | 10 | 1 s | per socket | `GameDO` in-memory `WeakMap` | close `1008` |
| Chat messages | 1 | 500 ms | per player ID | `GameDO` in-memory | silently dropped |

IP addresses are salted and SHA-256 hashed (`IP_HASH_SALT`, falling back to `AGENT_TOKEN_SECRET`) before rate-limit keys or D1 writes; raw IPs are never written to D1.

## 3. Telemetry & Observability Sources

| Source | Contents | Where to inspect |
| --- | --- | --- |
| **Workers Logs** | `console.log` / `console.error` from Worker, `GameDO`, `MatchmakerDO` | Cloudflare Dashboard → Logs (or sanitized `wrangler tail`) |
| **D1 `events`** | Opt-in client telemetry/errors + server lifecycle/failure rows (30-day TTL) | D1 console / `wrangler d1 execute` |
| **D1 `match_archive`** | One metadata row per completed match (180-day TTL) | Same |
| **D1 `player`, `player_recovery`, `agent_credential`, `match_rating`** | Callsigns, hashed recovery/agent secrets, Glicko-2 match audit snapshots | Same |
| **R2 `MATCH_ARCHIVE`** | Full match JSON archives (`matches/{gameId}.json`, 180-day TTL) | R2 bucket / `wrangler r2 object get` |
| **`GET /healthz`** (`/health`, `/status`) & **`/version.json`** | Deploy SHA, boot timestamp, `assetsHash` | Direct HTTP GET |

### Server Lifecycle & Failure Events (`ip_hash = 'server'`)

- **Lifecycle:** `game_started`, `game_ended`, `agent_autoplay_fired`, `disconnect_grace_started`, `disconnect_grace_resolved`, `disconnect_grace_expired`, `turn_timeout_fired`, `matchmaker_paired`, `matchmaker_official_bot_filled`, `matchmaker_official_bot_declined`, `rating_applied` / `rating_skipped` / `rating_failed`, `mcp_action_*`, `server_create_request`, `game_abandoned`.
- **Failures (investigate any non-zero spike):** `engine_error`, `mcp_observation_timeout`, `live_registry_register_failed`, `live_registry_deregister_failed`, `matchmaker_pairing_split`, `game_do_code_update_evicted`.
- `POST /telemetry` rejects reserved server-only event names at the gateway so clients cannot spoof server lifecycle metrics.

### Orphan Rooms & Inactivity Cleanup

Every `GameDO` activity refreshes `inactivityAt` to `Date.now() + 5 minutes` (`INACTIVITY_TIMEOUT_MS`). On alarm expiry, `GameDO` archives any active match state to R2 + D1, closes sockets, marks the room archived, and clears DO storage residue. Abandoned unseated rooms never appear in `GET /api/matches?status=live`.

## 4. Incident Triage & D1 Queries

Run read-only queries via D1 console or `wrangler d1 execute delta-v-telemetry --remote --command "..."`:

```sql
-- 1. Error spike (last 24h)
SELECT event, COUNT(*) AS n
FROM events
WHERE ts > (strftime('%s','now') - 86400) * 1000
  AND event IN ('client_error', 'engine_error', 'mcp_observation_timeout', 'game_do_code_update_evicted')
GROUP BY event
ORDER BY n DESC;

-- 2. Match completions & pacing by scenario (last 7d)
SELECT scenario,
       COUNT(*) AS matches,
       ROUND(AVG(turns), 1) AS avg_turns,
       ROUND(AVG(completed_at - created_at) / 1000.0, 1) AS avg_duration_s
FROM match_archive
WHERE completed_at > (strftime('%s','now') - 7 * 86400) * 1000
GROUP BY scenario
ORDER BY matches DESC;

-- 3. Duel seat balance segmented by Official Bot (last 30d)
SELECT official_bot_match,
       COUNT(*) AS matches,
       ROUND(AVG(CASE WHEN winner = 0 THEN 1.0 ELSE 0.0 END), 3) AS p0_win_rate
FROM match_archive
WHERE scenario = 'duel'
  AND completed_at > (strftime('%s','now') - 30 * 86400) * 1000
GROUP BY official_bot_match;

-- 4. Disconnect-grace outcomes (last 7d)
SELECT
  SUM(CASE WHEN event = 'disconnect_grace_resolved' THEN 1 ELSE 0 END) AS resolved,
  SUM(CASE WHEN event = 'disconnect_grace_expired'  THEN 1 ELSE 0 END) AS expired
FROM events
WHERE ts > (strftime('%s','now') - 7 * 86400) * 1000
  AND event IN ('disconnect_grace_resolved', 'disconnect_grace_expired');

-- 5. Matchmaker pairing vs split failures (last 7d)
SELECT event, COUNT(*) AS n
FROM events
WHERE ts > (strftime('%s','now') - 7 * 86400) * 1000
  AND event IN ('matchmaker_paired', 'matchmaker_pairing_split', 'matchmaker_official_bot_filled', 'matchmaker_official_bot_declined')
GROUP BY event;

-- 6. Hosted MCP action outcomes (last 24h)
SELECT event,
       json_extract(props, '$.agentSandbox') AS agent_sandbox,
       json_extract(props, '$.actionType') AS action_type,
       COUNT(*) AS n
FROM events
WHERE event LIKE 'mcp_action_%'
  AND ts > (strftime('%s','now') - 86400) * 1000
GROUP BY event, agent_sandbox, action_type
ORDER BY n DESC;

-- 7. Top client errors (last 24h)
SELECT json_extract(props, '$.error') AS error_msg, COUNT(*) AS n
FROM events
WHERE event = 'client_error'
  AND ts > (strftime('%s','now') - 86400) * 1000
GROUP BY error_msg
ORDER BY n DESC
LIMIT 10;
```

**Starter alert baselines:** `engine_error > 0` or `mcp_observation_timeout > 0` in 15 min → investigate immediately; `disconnect_grace_expired > 50%` over 1 h → check WS reconnect path; `matchmaker_pairing_split / matchmaker_paired > 5%` over 1 h → check `MatchmakerDO`.

## 5. Data Retention & Privacy (Technical)

- **Daily cron (`0 4 * * *` in `wrangler.toml`):** deletes D1 `events` older than **30 days** (`purgeOldEvents`) and D1 `match_archive` rows + paired R2 `matches/{gameId}.json` objects older than **180 days** (`purgeExpiredMatchArchives`).
- **Indefinite tables:** `player`, `player_recovery` (SHA-256 recovery-code hash only), `agent_credential` (SHA-256 renewal-secret hash only), and `match_rating` (Glicko-2 audit snapshots).
- **Client storage (`localStorage`):** `deltav_anon_id` (opt-in telemetry UUID, off by default and blocked by DNT/GPC), `delta-v:player-profile` (`playerKey`, `username`), `delta-v:tokens` (room reconnect tokens, max 8 entries / 24h TTL). Lobby **Forget my callsign** clears local profile + tokens and rotates `deltav_anon_id`.
- **Public API redaction:** `/api/leaderboard`, `/api/leaderboard/me`, and `/api/matches` never expose `playerKey`s or raw IPs. Chat is transmitted over WebSocket only and not persisted to D1.
