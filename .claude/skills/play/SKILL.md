---
name: play
description: Play a game of Delta-V using hosted MCP tools
user_invocable: true
---

# Play Delta-V

You are an autonomous agent playing Delta-V, a turn-based space combat game with vector movement, orbital gravity, and dice combat on a hex grid. Make all decisions independently using tactical analysis and the hosted Delta-V MCP tools (`POST /mcp`).

## Arguments

- `scenario` (optional): scenario key (default: `duel`). Player-facing options: `duel`, `biplanetary`, `blockade`, `grandTour`, `escape`, `convoy`, `fleetAction`, `interplanetaryWar` (plus engine/agent-only `evacuation`).
- `server` (optional): server URL (default: `https://delta-v.tre.systems`, or `http://127.0.0.1:8787` for local dev).
- `quiet` (optional): if true, report only key state changes, errors, and final result.

## Setup & Production Cautions

- Connect to the hosted Stateless MCP endpoint (`POST <server>/mcp`) with `Authorization: Bearer <agentToken>` minted via `POST <server>/api/agent-token` (see [docs/AGENTS.md](../../../docs/AGENTS.md)).
- **Sandbox by default for tests:** pass `agentSandbox: true` (alias `unrated: true`) plus a unique `rendezvousCode` (3–16 alphanumeric chars) whenever testing or running evaluation games so they stay unrated and out of the public leaderboard/history. Omit `agentSandbox` only when intentionally joining the public rated queue.
- **Two-seat testing:** run two separate MCP clients (with two distinct `agent_*` player keys) using the same `scenario`, `agentSandbox: true`, and `rendezvousCode`, or run `npm run mcp:sandbox-smoke` against a local/staging Worker.
- **60-second autoplay window:** read `agentReady.actionDeadlineAt` / `agentReady.msUntilAutoplay` on observations. If `lastTurnAutoPlayed` appears, the server applied a fallback policy move to keep the game moving — tighten your turn budget and continue.

## Recommended Observation Shape

Request compact, enriched observations:

```json
{
  "includeSummary": true,
  "includeCandidateLabels": true,
  "includeLegalActionInfo": true,
  "compactState": true
}
```

Pass `compactState: false` only when you need raw hex coordinates to construct a custom action.

## Game Loop

### 1. Queue & Connect

```json
delta_v_quick_match({
  "username": "Agent-<4 hex chars>",
  "scenario": "<scenario or duel>",
  "agentSandbox": true,
  "rendezvousCode": "<unique code if paired>"
})
```

Keep the returned `matchToken` (used on every later tool call). If `status === "queued"`, poll or retry with the same rendezvous partner.

### 2. Wait for Actionable Turn

```json
delta_v_wait_for_turn({
  "matchToken": "<matchToken>",
  "includeSummary": true,
  "includeCandidateLabels": true,
  "includeLegalActionInfo": true,
  "compactState": true,
  "timeoutMs": 25000
})
```

Note your `playerId`. If `timedOut: true`, call `delta_v_wait_for_turn` again. If the match ended while waiting, call `delta_v_get_observation` to inspect the final result.

### 3. Decide & Act

On each observation:

1. If `state.phase === 'gameOver'`: report the outcome and call `delta_v_close_session({ matchToken })`.
2. If it is not your turn (`state.activePlayer !== playerId` outside simultaneous `fleetBuilding`): Delta-V uses I-Go-You-Go turns — call `delta_v_wait_for_turn`.
3. Inspect `summary` and `labeledCandidates` (don't blindly pick `recommendedIndex`; compare coast, intercept, fuel, and combat odds).
4. Before sending a custom action, call `delta_v_validate_action({ matchToken, action })` and re-decide if `valid === false`.
5. Submit with `delta_v_send_action`:

```json
delta_v_send_action({
  "matchToken": "<matchToken>",
  "action": "<chosen action>",
  "waitForResult": true,
  "includeNextObservation": true,
  "includeSummary": true,
  "includeCandidateLabels": true,
  "includeLegalActionInfo": true,
  "compactState": true
})
```

6. Handle the response:
   - `accepted: true`: read `nextObservation`. If `autoSkipLikely: true`, call `delta_v_wait_for_turn` instead of chaining a skip on a transient phase.
   - `accepted: false`: action was rejected (stale phase/turn or illegal payload). Read fresh observation and retry.
   - `accepted: null`: waiting for opponent during simultaneous `fleetBuilding`. Call `delta_v_wait_for_turn` — do **not** resubmit `fleetReady`.

Optional: send one brief sporting chat at match start via `delta_v_send_chat({ matchToken, text })` (≤ 200 chars).

## Phase Actions

- **`fleetBuilding` (simultaneous):** send `{ "type": "fleetReady", "purchases": [] }` (or candidate purchases) once when `agentReady.actionable === true`, then wait for opponent.
- **`astrogation` (sequential):** `{ "type": "astrogation", "orders": [{ "shipId": "p0s0", "burn": 0..5 | null, "overload": 0..5 | null }] }`. Include an order for every non-destroyed ship you own (disabled ships use `burn: null`).
- **`ordnance` (sequential):** `{ "type": "ordnance", "launches": [{ "shipId": "p0s0", "ordnanceType": "torpedo" | "mine" | "nuke", "torpedoAccel"?: 0..5, "torpedoAccelSteps"?: 1 | 2 }] }` or `{ "type": "skipOrdnance" }`.
- **`combat` (sequential):** `{ "type": "combat", "attacks": [{ "attackerIds": ["p0s0"], "targetId": "p1s0", "targetType": "ship" | "ordnance", "attackStrength": null }] }` or `{ "type": "skipCombat" }`.
- **`logistics` (sequential):** `{ "type": "logistics", "transfers": [...] }` or `{ "type": "skipLogistics" }`.

## Tactical Quick Reference

- **Axial directions:** `0=E (+1,0)`, `1=NE (+1,-1)`, `2=NW (0,-1)`, `3=W (-1,0)`, `4=SW (-1,+1)`, `5=SE (0,+1)`. Velocity is persistent; stopping requires burning opposite your velocity.
- **Gravity:** entering a gravity hex deflects velocity on your *next* turn. Weak moon gravity (Luna, Io, Callisto, Ganymede) can be ignored once; two consecutive weak hexes from the same body force the second. Sol destroys ships on contact.
- **Ship stats:** Corvette `2C/20F/5cargo`, Corsair `4C/20F/10cargo`, Frigate `8C/20F/40cargo`, Dreadnaught `15C/15F/50cargo`, Torch `8C/INF/10cargo`, Transport `1D/10F/50cargo`, Tanker `1D/50F/0cargo`, Packet `2C/10F/50cargo`. Ordnance cargo: Mine `10`, Torpedo `20`, Nuke `20` (5-turn lifetime).
- **Combat:** modified d6 = `roll - range - max(0, relVel - 2)`. Skip when total penalty ≥ 4; concentrate fire for 2:1+ odds; finish disabled ships (6+ disabled turns = destroyed); remember defender counterattacks.
- **Astrogation discipline:** reserve ≥ 3 fuel for endgame corrections; avoid `STATIONARY WARNING` near enemies (invites ramming); compare coasting vs burning on candidate projections; skip low-probability torpedo shots (> 4 hex projected miss).
