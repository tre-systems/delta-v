# AI Architecture, Simulation, and Load Testing

Guide to the built-in Delta-V AI (`src/shared/ai/`), headless simulation scorecards (`scripts/simulate-ai.ts`), and WebSocket load/chaos testing (`scripts/load-test.ts`). For external agents see [AGENTS.md](./AGENTS.md); for system architecture see [ARCHITECTURE.md](./ARCHITECTURE.md).

## 1. Built-In AI Architecture

The built-in AI runs identically across four surfaces:

| Surface | Entry point | Notes |
| --- | --- | --- |
| Local single-player | `src/client/game/ai-flow.ts` (`deriveAIActionPlan`) | Viewer-filtered state → local engine |
| Server bot / Official Bot / autoplay | `src/server/game-do/bot.ts` (`buildBotAction`) | Scheduled by `GameDO` with match-derived RNG (`normal` default) |
| Headless simulation | `scripts/simulate-ai.ts` | Direct phase calls; CI fails on crashes or rejected AI actions |
| External agent candidates | `src/shared/agent/candidates.ts` (`buildCandidates`) | Generates legal candidate set + `recommendedIndex` |

Every AI helper must be **deterministic** for the same `(GameState, map, difficulty, rng)` — never call `Math.random()` directly. The engine remains the sole authority for legality; any rejected built-in AI action is a bug.

### Module Map (`src/shared/ai/`)

| File | Responsibility |
| --- | --- |
| `index.ts` | Public AI exports and `AIDifficulty` type |
| `config.ts` | `BASE_AI_CONFIG`, `AI_CONFIG` presets (`easy` / `normal` / `hard`), and `ScenarioRules.aiConfigOverrides` merging |
| `doctrine.ts` | Shared turn context: ship roles, passenger carrier, active threats, landing windows |
| `common.ts` | Shared movement, refuel, landing, and corrective-intercept helpers |
| `scoring.ts` | Scalar course and combat-position scoring functions |
| `astrogation.ts` | Per-ship burn enumeration and movement orchestration |
| `ordnance.ts` | Mine, torpedo, and nuke launch selection + intercept checks |
| `combat.ts` | Target selection, attack grouping, and anti-ordnance fire |
| `logistics.ts` | Fuel and passenger transfer planning |
| `fleet.ts` | Fleet-building credit purchase search |
| `plans/index.ts` | Shared intent-first vocabulary (`PlanIntent`, `PlanCandidate`, `PlanEvaluation`, `chooseBestPlan`) |
| `plans/tactical.ts` | Combat, ordnance, refuel, and objective-runner tactical plans |
| `plans/passenger.ts` | Passenger carrier, escort, interceptor, tanker, and post-carrier-loss plans |

### Decision Layers: Named Plans vs Scalar Scoring

Decisions flow in order: **rules/capability gates → role & doctrine context → intent-first named plans → scalar course scoring → engine validation**.

- Use a **named plan** (`src/shared/ai/plans/`) when strategic goals compete ("deliver passengers vs fight", "refuel vs chase", "defend against nuke vs shoot ship") and failure captures should record *why* a choice won.
- Use **scalar scoring** (`src/shared/ai/scoring.ts`) for local geometry, range, velocity, and fuel arithmetic once a strategic intent is chosen.

`PlanEvaluation` compares candidates lexicographically/ordered across `feasible`, `objective` (0–100), `survival` (0–100), `landing` (0–50+), `fuel`, `combat`, `formation`, `tempo`, and lower-is-better `risk` and `effort`.

Current named intents include: `deliverPassengers`, `preserveLandingLine`, `escortCarrier`, `interceptPassengerCarrier`, `supportPassengerCarrier`, `transferPassengers`, `postCarrierLossPursuit`, `completeCheckpointRoute`, `refuelAtReachableBase`, `defendAgainstOrdnance`, `launchNuke`, `launchTorpedo`, `deployMine`, `finishAttrition`, `attackThreat`, and `screenObjectiveRunner`.

---

## 2. Headless Simulation & Scorecards

```bash
npm run simulate                             # 100 games of default scenario
npm run simulate -- all 60 --ci              # CI / release gate: all 9 scenarios × 60 games
npm run simulate:smoke                       # Fast 3-game all-scenarios push check
npm run simulate -- duel 30 --randomize-start
npm run simulate:duel-sweep -- --scenario convoy --iterations 30 --json > before.json
npm run simulate:duel-sweep -- --scenario convoy --iterations 30 --json --baseline-json before.json
npm run simulate -- convoy 80 --seed 21 --capture-failures tmp/ai-captures/convoy \
  --capture-failure-kind objectiveDrift --capture-failures-limit 10 --quiet --json
```

- `--ci` fails on engine crashes or rejected built-in AI actions; balance/objective warnings print non-fatally.
- Symmetric scenarios (`biplanetary`, `duel`, `grandTour`, `fleetAction`, `interplanetaryWar`) auto-randomize starting player in simulation; `biplanetary` also auto-swaps sides so scorecards measure fairness independent of route asymmetry.
- `scripts/duel-seed-sweep.ts` (`npm run simulate:duel-sweep`) runs paired multi-seed tables for any `--scenario <key>` and computes `--baseline-json` deltas.

### Scorecard Fields

- `objectiveShare` — fraction resolved via the scenario's intended objective route
- `fleetEliminationShare` — fraction ended by fleet destruction
- `timeoutShare` — draws or turn-limit tiebreaks
- `player0DecidedRate` — seat-0 win share among decided games
- `passengerDeliveryShare` / `grandTourCompletionShare` — scenario-specific completion metrics
- `invalidActionShare` — rejected AI actions per game (must be `0` under `--ci`)
- `fuelStallsPerGame` — fueled stationary ships coasting when a useful burn/landing existed
- `averageTurns` — match pacing signal

### AI Change Workflow & Triage

1. Measure baseline with paired seeds (`simulate:duel-sweep --json > before.json`).
2. Capture failing states with `--capture-failures <dir>` (which also writes `capture-manifest.json`) and promote recurring failures into `src/shared/ai/__fixtures__/`.
3. Write a focused unit test asserting the expected decision class or `PlanIntent` before tuning code.
4. Re-run the paired scorecard with `--baseline-json before.json` and check `npm run simulate -- all 60 --ci`.

| Symptom | First places to inspect |
| --- | --- |
| Invalid AI action | Phase helper output, engine validator, scenario rules |
| Fuel stall | `ai/common.ts`, `ai/astrogation.ts`, `plans/tactical.ts` (`refuelAtReachableBase`) |
| Passenger transfer / carrier loss | `ai/logistics.ts`, `ai/doctrine.ts`, `plans/passenger.ts` |
| Objective drift to elimination | Combat doctrine, carrier survival, landing line, scenario setup |
| Timeout-heavy stalemate | Post-objective pursuit, combat thresholds, fuel/refuel loops |

---

## 3. WebSocket Load & Chaos Testing

`scripts/load-test.ts` drives concurrent live rooms against a local or remote Worker using bot WebSocket clients, with optional forced disconnect/reconnect chaos:

```bash
npx wrangler d1 migrations apply delta-v-telemetry --local
npm run load:test -- --games 20 --concurrency 5
npm run load:test -- --games 12 --concurrency 4 --scenario duel --disconnect-rate 0.25
```

Reports per-match status (code, winner, turns, duration, actions, reconnects) and aggregate error/completion totals.
