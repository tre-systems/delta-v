# 🚀 Delta-V

[![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![HTML5 Canvas](https://img.shields.io/badge/HTML5_Canvas-E34F26?style=for-the-badge&logo=html5&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API)
[![Vitest](https://img.shields.io/badge/Vitest-6E9F18?style=for-the-badge&logo=vitest&logoColor=white)](https://vitest.dev/)

[![Delta-V in-game screenshot — tactical map and HUD](./screenshot.png)](https://delta-v.tre.systems/)

### [Play now at delta-v.tre.systems](https://delta-v.tre.systems/)

**Delta-V** is an online turn-based multiplayer tactical space combat and racing game featuring realistic vector movement and orbital gravity mechanics across the inner Solar System.

Command your fleet, master astrogation trajectories, slingshot around celestial bodies, and engage in high-stakes combat where positioning and velocity matter as much as firepower.

## 🌟 Features

- **Vector physics spaceflight** — velocity persists between turns; burn fuel to alter course; gravity deflects you one turn later.
- **Orbital mechanics** — planetary gravity wells enable slingshot maneuvers; "weak" gravity at moons is a player choice.
- **Tactical combat** — odds-based dice resolution with range and relative-velocity modifiers; mines, torpedoes, and nukes with per-scenario availability.
- **Eight player-facing scenarios** — _Bi-Planetary_, _Duel_, _Blockade Runner_, _Grand Tour_, _Escape_, _Convoy_, _Fleet Action_, _Interplanetary War_. _Lunar Evacuation_ remains available to replay, simulation, and agent tooling while hidden from the public picker.
- **Play modes** — local AI at three difficulties, online multiplayer via 5-character room codes, quick-match queue, spectator mode, and a hosted Stateless MCP agent endpoint ([`/agents`](https://delta-v.tre.systems/agents)).
- **Public leaderboard** — unified Glicko-2 ladder for humans and agents ([`/leaderboard`](https://delta-v.tre.systems/leaderboard)); no login required.
- **Continuous rendering, discrete logic** — HTML5 Canvas paints a smooth space view while the engine operates on a strict axial hex grid.

## 🛠️ Architecture

```text
src/
├── shared/   # Side-effect-free rules engine, built-in AI, and shared types (no I/O)
├── server/   # Cloudflare Worker, 2 Durable Objects (GameDO, MatchmakerDO), hosted MCP
└── client/   # Canvas renderer, DOM UI, reactive session state, secondary page bundles
scripts/      # AI simulation, load testing, MCP smoke, and build checks
```

The shared engine is side-effect-free and deterministic. The server is authoritative, persists live `currentState` directly in `GameDO` alongside chunked event streams/checkpoints, and archives completed matches to R2 + D1. See [ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the module map, data flow, and Durable Object topology.

## 📚 Documentation

Each topic has one canonical owner doc:

| Doc | Purpose |
| --- | --- |
| [CONTRIBUTING.md](./docs/CONTRIBUTING.md) | Setup, git hooks, coverage, Playwright, coordinated releases |
| [ARCHITECTURE.md](./docs/ARCHITECTURE.md) | System topology, Durable Objects, persistence, module layout |
| [SPEC.md](./docs/SPEC.md) | Game rules, combat/damage tables, scenarios |
| [PROTOCOL.md](./docs/PROTOCOL.md) | HTTP routes, WebSocket messages, hex math, error codes |
| [AI.md](./docs/AI.md) | Built-in AI architecture, intent-first plans, simulation scorecards, load tests |
| [AGENTS.md](./docs/AGENTS.md) | External agent integration & hosted Stateless MCP tool/resource reference |
| [OPERATIONS.md](./docs/OPERATIONS.md) | Security controls, rate limits, D1/R2 telemetry, incident triage, privacy |
| [TESTING.md](./docs/TESTING.md) | Release gate manual checks and exploratory QA probe recipes |
| [AGENTS.md (root)](./AGENTS.md) | Coding agent working rules and codebase conventions |
| [Play skill](./.claude/skills/play/SKILL.md) | Autonomous MCP play guide (also routed from [Codex play skill](./.agents/skills/play/SKILL.md)) |

### Glossary

| Term | Meaning |
| --- | --- |
| **Room** | A game lobby identified by a 5-character code. One room can host multiple matches via rematch. |
| **Match** | A single game session within a room (`gameId` like `ROOM1-m2`). |
| **Seat** | Player slot (`0` or `1`), protected by a `playerToken` for reconnection. |
| **Phase** | Authoritative `GameState.phase` — `fleetBuilding`, `astrogation`, `ordnance`, `logistics`, `combat`, `gameOver`. |
| **Client state** | Finer-grained UI state (`ClientState`, e.g. `playing_movementAnim`) derived from phase. |
| **Event** | Append-only domain fact (`EngineEvent`) persisted for replays and R2 archives. |
| **Agent** | Non-browser player connected via hosted MCP (`POST /mcp`) or WebSocket, identified by `agent_*` player key. |
| **Burn / Overload** | 1-fuel course shift during astrogation, or 2-fuel warship overload usable once between base resupplies. |

## 🚀 Quick Start

1. **Use Node 25** (`.nvmrc`, matched by [`.github/workflows/ci.yml`](./.github/workflows/ci.yml)):

   ```bash
   nvm use && npm install
   npx playwright install chromium
   ```

2. **Local Worker overrides (first run).** Copy [`.dev.vars.example`](./.dev.vars.example) to `.dev.vars` so `DEV_MODE=1` enables local dev token placeholders when `AGENT_TOKEN_SECRET` is unset.

3. **Run the dev server:**

   ```bash
   npm run dev
   ```

4. **Play.** Open <http://localhost:8787>, create a game in tab 1, and join with the 5-character code from tab 2.

### CLI Commands

| Command | Description |
| --- | --- |
| `npm run dev` | Local Wrangler dev server |
| `npm run dev:watch` | Watch-rebuild client bundles + Wrangler dev |
| `npm run build` | Bundle `dist/{client,matches,leaderboard}.js`, `dist/{style,pages}.css`, and static assets |
| `npm run lint` | Biome lint + format check |
| `npm run check:csp` | Verify inline-script CSP hashes in `response-headers.ts` and `static/_headers` |
| `npm run check:doc-links` | Verify internal Markdown links and anchors |
| `npm run typecheck:all` | Typecheck app (`src/`) and tooling (`scripts/`, `e2e/`, configs) |
| `npm test` | Run all unit and property tests via Vitest |
| `npm run test:coverage` | Sequential client + server/shared coverage runs with enforced thresholds |
| `npm run test:e2e:smoke` | Playwright browser smoke specs |
| `npm run test:e2e:a11y` | Playwright + axe accessibility baseline |
| `npm run simulate -- [scenario] [iterations] [--ci]` | Headless AI-vs-AI simulation scorecards |
| `npm run simulate:smoke` | Fast all-scenarios AI smoke run |
| `npm run mcp:sandbox-smoke` | Two-seat hosted MCP sandbox smoke against `SERVER_URL` |
| `npm run load:test -- --games 20 --concurrency 5` | WebSocket load / reconnect chaos harness |
| `npm run verify:quick` | Fast local gate (lint, CSP, typecheck, build) |
| `npm run verify` | Full release gate (lint, CSP, typecheck, coverage, build, e2e, a11y, simulate) |
| `npm run deploy` | Secret preflight + deploy to Cloudflare Workers |

### Test Strategy

- **Vitest** — rules, protocol, AI, client, and server unit + property tests (primary regression net).
- **Headless AI simulation** (`npm run simulate`) — multi-turn engine stability and scenario balance sweeps.
- **Playwright** — thin browser smoke and a11y suite for boot, multiplayer, storage, and WebSocket wiring.

## 📄 License

All rights reserved.
