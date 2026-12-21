// Candidate action generation for agents. Produces legal C2S options per phase
// using the built-in AI at all three difficulty levels, de-duplicated, plus a
// few conservative variants. Index 0 is the recommended legal candidate; it is
// normally the hard AI output, but phase-specific safety ordering may move a
// safer candidate ahead of it.

import {
  type AIDifficulty,
  aiAstrogation,
  aiCombat,
  aiLogistics,
  aiOrdnance,
  buildAIFleetPurchases,
} from '../ai';
import {
  evaluateOrdnanceLaunchIntercept,
  scoreOrdnanceInterceptTarget,
} from '../ai/ordnance';
import { SHIP_STATS } from '../constants';
import { getOrderableShipsForPlayer } from '../engine/util';
import { buildSolarSystemMap } from '../map-data';
import { detectOrbit } from '../movement';
import type {
  AstrogationOrder,
  GameState,
  PlayerId,
  SolarSystemMap,
} from '../types/domain';
import type { C2S } from '../types/protocol';

export const allowedActionTypesForPhase = (
  phase: GameState['phase'],
): Set<C2S['type']> => {
  switch (phase) {
    case 'waiting':
      return new Set();
    case 'fleetBuilding':
      return new Set(['fleetReady']);
    case 'astrogation':
      return new Set(['astrogation', 'surrender']);
    case 'ordnance':
      return new Set(['ordnance', 'skipOrdnance', 'emplaceBase']);
    case 'combat':
      return new Set([
        'beginCombat',
        'combat',
        'combatSingle',
        'endCombat',
        'skipCombat',
      ]);
    case 'logistics':
      return new Set(['logistics', 'skipLogistics']);
    case 'gameOver':
      return new Set(['rematch']);
    default: {
      const _exhaustive: never = phase;
      throw new Error(`Unhandled phase: ${_exhaustive}`);
    }
  }
};

export const buildIdleAstrogationOrders = (
  state: GameState,
  playerId: PlayerId,
): AstrogationOrder[] =>
  getOrderableShipsForPlayer(state, playerId).map((ship) => ({
    shipId: ship.id,
    burn: null,
    overload: null,
  }));

const hasOwnedPendingAsteroidHazards = (
  state: GameState,
  playerId: PlayerId,
): boolean =>
  state.pendingAsteroidHazards.some((hazard) => {
    const ship = state.ships.find(
      (candidate) => candidate.id === hazard.shipId,
    );
    return ship?.owner === playerId && ship.lifecycle !== 'destroyed';
  });

// Candidate generation is observation-surface only (MCP observations, LLM
// player bridge). Agents never drive authoritative resolution, so a
// deterministic mid-bias RNG produces consistent candidates per state
// without pretending to mirror the match seed.
const CANDIDATE_RNG: () => number = () => 0.5;

export const buildActionForDifficulty = (
  state: GameState,
  playerId: PlayerId,
  difficulty: AIDifficulty,
  map: SolarSystemMap = buildSolarSystemMap(),
): C2S | null => {
  switch (state.phase) {
    case 'waiting':
      return null;
    case 'fleetBuilding':
      return {
        type: 'fleetReady',
        purchases: buildAIFleetPurchases(state, playerId, difficulty),
      };
    case 'astrogation': {
      const orders = aiAstrogation(
        state,
        playerId,
        map,
        difficulty,
        CANDIDATE_RNG,
      );
      return {
        type: 'astrogation',
        orders:
          orders.length > 0
            ? orders
            : buildIdleAstrogationOrders(state, playerId),
      };
    }
    case 'ordnance': {
      const launches = aiOrdnance(
        state,
        playerId,
        map,
        difficulty,
        CANDIDATE_RNG,
      );
      if (launches.length > 0) return { type: 'ordnance', launches };
      return { type: 'skipOrdnance' };
    }
    case 'combat': {
      if (hasOwnedPendingAsteroidHazards(state, playerId)) {
        return { type: 'beginCombat' };
      }
      const attacks = aiCombat(state, playerId, map, difficulty);
      if (attacks.length > 0) return { type: 'combat', attacks };
      return { type: 'skipCombat' };
    }
    case 'logistics': {
      const transfers = aiLogistics(state, playerId, map, difficulty);
      if (transfers.length > 0) return { type: 'logistics', transfers };
      return { type: 'skipLogistics' };
    }
    case 'gameOver':
      return null;
    default: {
      const _exhaustive: never = state.phase;
      throw new Error(`Unhandled phase: ${_exhaustive}`);
    }
  }
};

const dedupeCandidates = (candidates: C2S[]): C2S[] => {
  const seen = new Set<string>();
  const result: C2S[] = [];
  for (const candidate of candidates) {
    const key = JSON.stringify(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
};

const buildDirectionalAstrogationVariants = (
  state: GameState,
  playerId: PlayerId,
  map?: SolarSystemMap,
): C2S[] => {
  if (state.phase !== 'astrogation') {
    return [];
  }

  const orderableShips = getOrderableShipsForPlayer(state, playerId).filter(
    (ship) => ship.lifecycle === 'active' && ship.damage.disabledTurns === 0,
  );
  if (orderableShips.length !== 1) {
    return [];
  }

  const [ship] = orderableShips;
  const idleOrders = buildIdleAstrogationOrders(state, playerId);
  const baseOrders = idleOrders.map((order) =>
    order.shipId === ship.id ? { ...order } : order,
  );
  const variants: C2S[] = [];

  if (ship.fuel > 0) {
    for (let direction = 0; direction < 6; direction += 1) {
      variants.push({
        type: 'astrogation',
        orders: baseOrders.map((order) =>
          order.shipId === ship.id
            ? { ...order, burn: direction, overload: null }
            : order,
        ),
      });
    }
    if (map && detectOrbit(ship, map) !== null) {
      variants.push({
        type: 'astrogation',
        orders: baseOrders.map((order) =>
          order.shipId === ship.id
            ? { ...order, burn: null, overload: null, land: true }
            : order,
        ),
      });
    }
  }

  const canOverload =
    ship.fuel >= 2 && !ship.overloadUsed && SHIP_STATS[ship.type].canOverload;
  if (canOverload) {
    for (let direction = 0; direction < 6; direction += 1) {
      variants.push({
        type: 'astrogation',
        orders: baseOrders.map((order) =>
          order.shipId === ship.id
            ? { ...order, burn: direction, overload: direction }
            : order,
        ),
      });
    }
  }

  return variants;
};

/** True when this player already has ordnance in flight from last turn's launch. */
export const hasRecentOwnOrdnanceLaunch = (
  state: GameState,
  playerId: PlayerId,
): boolean =>
  state.ordnance.some(
    (ord) =>
      ord.owner === playerId &&
      ord.lifecycle !== 'destroyed' &&
      ord.turnsRemaining === 4,
  );

const CONSECUTIVE_TORPEDO_HIGH_THREAT_SCORE = 52;

export const isHighConfidenceConsecutiveOrdnanceAction = (
  state: GameState,
  playerId: PlayerId,
  candidate: Extract<C2S, { type: 'ordnance' }>,
  map: SolarSystemMap,
): boolean => {
  if (candidate.launches.length === 0) {
    return false;
  }
  return candidate.launches.every((launch) => {
    if (launch.ordnanceType === 'mine') {
      return true;
    }
    const intercept = evaluateOrdnanceLaunchIntercept(
      state,
      playerId,
      launch,
      map,
    );
    if (!intercept.hasIntercept) {
      return false;
    }
    // For consecutive-turn recommendations, demand short fuse intercepts,
    // especially for expensive nukes.
    if (launch.ordnanceType === 'nuke') {
      return intercept.turnsToIntercept <= 2;
    }
    if (intercept.turnsToIntercept <= 2) {
      return true;
    }
    if (
      launch.ordnanceType === 'torpedo' &&
      intercept.turnsToIntercept === 3 &&
      intercept.targetShipId
    ) {
      const targetScore = scoreOrdnanceInterceptTarget(
        state,
        playerId,
        launch.shipId,
        intercept.targetShipId,
        map,
      );
      return (
        targetScore !== null &&
        targetScore >= CONSECUTIVE_TORPEDO_HIGH_THREAT_SCORE
      );
    }
    return false;
  });
};

const prioritizeOrdnanceCandidates = (
  state: GameState,
  playerId: PlayerId,
  candidates: C2S[],
  map: SolarSystemMap,
): C2S[] => {
  if (
    state.phase !== 'ordnance' ||
    !hasRecentOwnOrdnanceLaunch(state, playerId)
  ) {
    return candidates;
  }
  return [...candidates]
    .map((candidate, index) => {
      if (candidate.type === 'emplaceBase') {
        return { candidate, index, priority: 0 };
      }
      if (candidate.type === 'ordnance') {
        const highConfidence = isHighConfidenceConsecutiveOrdnanceAction(
          state,
          playerId,
          candidate,
          map,
        );
        return { candidate, index, priority: highConfidence ? 1 : 4 };
      }
      if (candidate.type === 'skipOrdnance') {
        return { candidate, index, priority: 2 };
      }
      return { candidate, index, priority: 3 };
    })
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((entry) => entry.candidate);
};

// Generate the canonical candidate list for a given state/player.
// Returns C2S[] where index 0 is the recommended legal candidate.
export const buildCandidates = (
  state: GameState,
  playerId: PlayerId,
  map: SolarSystemMap = buildSolarSystemMap(),
): C2S[] => {
  if (state.phase === 'fleetBuilding' && state.players[playerId].ready) {
    return [];
  }

  const seeds: C2S[] = [];
  for (const difficulty of ['hard', 'normal', 'easy'] as const) {
    const action = buildActionForDifficulty(state, playerId, difficulty, map);
    if (action) seeds.push(action);
  }

  // Always include the bare skip actions for phases that allow them so agents
  // have a cheap "do nothing" option even if every difficulty picked activity.
  if (state.phase === 'ordnance') seeds.push({ type: 'skipOrdnance' });
  if (state.phase === 'combat') seeds.push({ type: 'skipCombat' });
  if (state.phase === 'logistics') seeds.push({ type: 'skipLogistics' });

  // Always include a coast (all ships idle) option for astrogation so agents
  // can choose to save fuel even when every AI difficulty picks a burn.
  if (state.phase === 'astrogation') {
    seeds.push(...buildDirectionalAstrogationVariants(state, playerId, map));
    seeds.push({
      type: 'astrogation',
      orders: buildIdleAstrogationOrders(state, playerId),
    });
  }

  return prioritizeOrdnanceCandidates(
    state,
    playerId,
    dedupeCandidates(seeds),
    map,
  );
};
