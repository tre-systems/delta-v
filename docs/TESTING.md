# Delta-V Testing & QA Guide

Release-gate manual checks and exploratory QA probes. Automated unit, simulation, and Playwright suites are documented in [CONTRIBUTING.md](./CONTRIBUTING.md) and [AI.md](./AI.md); game rules live in [SPEC.md](./SPEC.md); D1 triage queries live in [OPERATIONS.md](./OPERATIONS.md).

## Release Gate (Blockers)

Any of the following blocks a release:

- A new player cannot launch **Training Flight** / **Bi-Planetary** and finish turn 1 using only in-game guidance.
- Selected ship, active player, objective, or next required action is unclear at any phase.
- Multiplayer create, join, reconnect, chat, rematch, or disconnect forfeit is flaky.
- Mobile / touch (375 × 812 and 320 px narrow viewports) has overlapping HUD, blocked actions, or horizontal overflow.
- PWA offline single-player fails after initial visit.
- Any asymmetric scenario (`convoy`, `evacuation`, `escape`, `blockade`) hides which side the player commands — per-seat copy lives in [scenario-briefing-view.ts](../src/client/ui/scenario-briefing-view.ts).
- Fleet-building scenarios lack a visible exit/back affordance before launch.

## Automated Pre-Release Baseline

```bash
npm run verify                   # lint, CSP, typecheck, coverage, build, e2e smoke, a11y, simulate all 60
npx wrangler deploy --dry-run    # verify wrangler.toml bindings & migrations
npm run mcp:sandbox-smoke        # run against local/staging Worker when touching MCP or matchmaking
```

## Core Manual Checks

### 1. First-Time UX & Training Flight (fresh profile)

1. Open **Play vs AI** and confirm **Training Flight** appears above the mission groups (and is absent under **Create Private Match**).
2. Launch Training Flight: confirm Easy Bi-Planetary starts, tutorial replays, unchanged takeoff shows **STAY LANDED** → **CONFIRM COURSE** after plotting a burn, and one safe direction shows the gold **TRY** marker.
3. Plot a burn (`1–6` or click), undo it (`0`), re-plot, and confirm (`Enter`). Verify movement animation, momentum feedback in the log, and AI reply.
4. At game over, verify the training summary and **Next: Duel** handoff.

### 2. Core Mechanics

- **Vector movement & gravity (Bi-Planetary / Grand Tour):** velocity persists across coasting turns; planetary gravity arrows deflect one turn later (edge-of-hex passes do not deflect); weak moon gravity is optional for a single hex and mandatory on two consecutive hexes; warships overload once between base resupplies (2 fuel).
- **Landing & takeoff:** free takeoff with 1-fuel initial burn; landing requires orbit first; base landing restores fuel/cargo/damage.
- **Combat (Duel vs AI Hard):** target selection shows odds + range/velocity penalty badge; ATTACK resolves sequentially with counterattack; ≥ 6 cumulative disabled turns eliminates a ship; planets/Sol block LOS while ships/asteroids do not.
- **Ordnance (Duel / Convoy / Escape):** mines inherit velocity and require a course change; torpedoes boost 1–2 hexes; nukes clear asteroids/bases and can be intercepted at 2:1.

### 3. Scenario Smoke Checks

Verify scenario-specific rules from [SPEC.md#scenarios](./SPEC.md#scenarios):

- **Bi-Planetary:** race to land on enemy home planet; planetary defense fires 2:1 at enemies in base gravity hexes.
- **Duel:** 1v1 frigate battle across Mercury; no planetary defense.
- **Blockade Runner:** packet starts with head-start velocity heading for Mars vs corvette interceptor.
- **Grand Tour:** checkpoint race around listed bodies; combat disabled.
- **Escape:** hidden fugitive ship (★ only visible to fugitive seat); nukes only; escape north map edge or moral victory.
- **Convoy:** liner + tanker + frigate vs pirates; logistics transfers enabled; colonists must land on Venus.
- **Fleet Action / Interplanetary War:** simultaneous credit-based fleet building before turn 1.
- **Lunar Evacuation (hidden from public picker):** verify via simulation (`npm run simulate -- evacuation 60 --ci`) before re-enabling.

### 4. Multiplayer, Reconnect, Spectator & Secondary Pages

- **Two-tab private match:** create room → copy link → join in tab 2 → verify live turns, chat, disconnect banner (30s grace), mid-game reload reconnect via stored token, and rematch.
- **Quick match & Official Bot:** enqueue in two tabs or accept Official Bot fallback after wait timeout.
- **Secondary pages:** verify `/matches` (live cards + archived history + scenario names + replay playback + copy link), `/leaderboard` (provisional toggle + callsign claim + recovery code issue/restore/revoke), and `/agents` (narrow 320px layout, zero horizontal scroll).
- **Mobile & a11y:** spot-check translucent panels (`#helpOverlay`, HUD pills) for ≥ 4.5:1 contrast, keyboard-only turn completion, and `prefers-reduced-motion`.

## Exploratory QA Probes

Use these focused probes after cross-cutting refactors or deploys:

### API Surface & Validation

```bash
for p in / /agents /leaderboard /matches /healthz /version.json \
         /api/leaderboard /api/matches /api/matches?status=live; do
  printf "%s %s\n" "$(curl -s -o /dev/null -w '%{http_code}' https://delta-v.tre.systems$p)" "$p"
done
```

Verify invalid filter parameters return `400`:

- `GET /api/matches?status=bogus` → `400`
- `GET /api/matches?winner=9` → `400`
- `POST /api/agent-token` with invalid `playerKey` → `400`
- `POST /mcp` without Bearer on a protected tool → `401`

### Callsign Recovery Flow

1. Claim a callsign in the lobby, issue a recovery code, and verify the raw code appears once and is not stored in `localStorage`.
2. In a fresh profile/incognito tab, restore the callsign with the recovery code and verify the original `playerKey` and username load.
3. Click **Forget my callsign** (or revoke), confirm the old recovery code is rejected, and verify local storage + tokens clear.

### Persistence & Archive Cross-Check

After a completed online match, verify all three surfaces agree:

1. `GET /api/matches` lists the match with the expected `gameId`, scenario label, winner, and turns.
2. `GET /replay/{code}?viewer=spectator&gameId={gameId}` returns a valid replay timeline and plays back cleanly in the browser.
3. D1 `match_archive` row matches R2 object `matches/{gameId}.json` (`wrangler r2 object get delta-v-match-archive/matches/{gameId}.json --remote`), and `agentSandbox: true` matches never appear in public `/api/matches` or `match_rating`.

### Live Log Triage

Monitor live deploy health with `wrangler tail delta-v --format json` (never paste raw output with client IPs or geo headers into shared docs/chats). Filter for `Engine error`, `game_do_code_update_evicted`, `matchmaker_pairing_split`, and `mcp_observation_timeout`.
