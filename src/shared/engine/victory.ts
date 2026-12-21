// Win predicates and game-end checks.
// Post-movement interactions live in post-movement.ts;
// turn advancement lives in turn-advance.ts (backlog #25).

import {
  canAttack,
  computeGroupRangeMod,
  computeGroupVelocityMod,
  computeOdds,
  getCombatStrength,
  hasLineOfSight,
  lookupGunCombat,
} from '../combat';
import { SHIP_STATS } from '../constants';
import { type HexCoord, hexDistance, hexKey, hexVecLength } from '../hex';
import type { GameState, PlayerId, Ship, SolarSystemMap } from '../types';
import { count, sumBy } from '../util';
import type { EngineEvent } from './engine-events';
import {
  getAllowedOrdnanceTypes,
  getEscapeEdge,
  hasEscaped,
  hasEscapedNorth,
  playerControlsBase,
  setGameOutcome,
  usesEscapeInspectionRules,
  validateShipOrdnanceLaunch,
} from './util';

export {
  applyDetection,
  applyResupply,
  checkCapture,
  checkInspection,
  checkOrbitalBaseResupply,
  checkRamming,
} from './post-movement';
// Re-export split modules so existing consumers keep working.
export { advanceTurn } from './turn-advance';

// Update checkpoint body visits for race scenarios.
export const applyCheckpoints = (
  state: GameState,
  playerId: PlayerId,
  path: HexCoord[],
  map: SolarSystemMap,
  engineEvents?: EngineEvent[],
): void => {
  const checkpoints = state.scenarioRules.checkpointBodies;
  const visited = state.players[playerId].visitedBodies;

  if (!checkpoints || !visited) return;

  for (const hex of path) {
    const mapHex = map.hexes.get(hexKey(hex));

    if (!mapHex) continue;

    const bodyName = mapHex.gravity?.bodyName ?? mapHex.body?.name;

    if (bodyName === state.players[playerId].homeBody && visited.length === 0) {
      continue;
    }

    if (
      bodyName &&
      checkpoints.includes(bodyName) &&
      !visited.includes(bodyName)
    ) {
      visited.push(bodyName);
      engineEvents?.push({
        type: 'checkpointVisited',
        playerId,
        body: bodyName,
      });
    }
  }
};

const fugitiveHasEscaped = (
  state: GameState,
  ship: Ship,
  map: SolarSystemMap,
): boolean => {
  const escapeEdge = getEscapeEdge(state);

  if (escapeEdge === 'north') {
    return hasEscapedNorth(ship.position, map.bounds);
  }

  return hasEscaped(ship.position, map.bounds);
};

// True when this ship, at its current position, satisfies its owner's
// escape victory condition. Shared with the movement resolver's
// out-of-bounds destruction check: a ship that wins by being out here must
// not be destroyed for being out here.
export const shipEscapeWinsAtCurrentPosition = (
  state: GameState,
  ship: Ship,
  map: SolarSystemMap,
): boolean => {
  if (ship.lifecycle === 'destroyed') return false;

  if (!state.players[ship.owner].escapeWins) return false;

  if (!fugitiveHasEscaped(state, ship, map)) return false;

  const hasFugitiveScenario =
    usesEscapeInspectionRules(state) ||
    state.ships.some((s) => s.identity?.hasFugitives);

  return !hasFugitiveScenario || ship.identity?.hasFugitives === true;
};

const hasReturnedCapturedFugitivesToBase = (
  state: GameState,
  map: SolarSystemMap,
): boolean => {
  const fugitive = getFugitiveShip(state);

  if (
    !fugitive ||
    fugitive.lifecycle !== 'landed' ||
    fugitive.owner === fugitive.originalOwner
  ) {
    return false;
  }

  const baseKey = hexKey(fugitive.position);
  const baseHex = map.hexes.get(baseKey);

  return (
    !!baseHex?.base &&
    !state.destroyedBases.includes(baseKey) &&
    playerControlsBase(state, fugitive.owner, baseKey)
  );
};

// Check immediate movement-based victory conditions.
export const checkImmediateVictory = (
  state: GameState,
  map?: SolarSystemMap,
  engineEvents?: EngineEvent[],
): void => {
  if (!map) return;

  if (state.scenarioRules.checkpointBodies) {
    for (const ship of state.ships) {
      if (ship.lifecycle !== 'landed') continue;

      const player = state.players[ship.owner];

      if (!player.visitedBodies) continue;

      const allVisited = state.scenarioRules.checkpointBodies.every((b) =>
        player.visitedBodies?.includes(b),
      );

      if (!allVisited) continue;

      const hex = map.hexes.get(hexKey(ship.position));

      if (
        hex?.base?.bodyName === player.homeBody ||
        hex?.body?.name === player.homeBody
      ) {
        setGameOutcome(
          state,
          ship.owner,
          `Grand Tour complete! Visited all ${state.scenarioRules.checkpointBodies.length} bodies.`,
          engineEvents,
        );
        return;
      }
    }
  }

  for (const ship of state.ships) {
    if (ship.lifecycle !== 'landed') continue;

    const targetBody = state.players[ship.owner].targetBody;

    if (!targetBody) continue;

    const hex = map.hexes.get(hexKey(ship.position));

    if (hex?.base?.bodyName === targetBody || hex?.body?.name === targetBody) {
      if (state.scenarioRules.targetWinRequiresPassengers) {
        const pax = ship.passengersAboard ?? 0;
        if (pax <= 0) {
          continue;
        }
      }
      setGameOutcome(
        state,
        ship.owner,
        state.scenarioRules.targetWinRequiresPassengers
          ? `Landed on ${targetBody} with colonists!`
          : `Landed on ${targetBody}!`,
        engineEvents,
      );
      return;
    }
  }

  for (const ship of state.ships) {
    if (!shipEscapeWinsAtCurrentPosition(state, ship, map)) continue;

    const escapeReason = ship.identity?.hasFugitives
      ? hexVecLength(ship.velocity) + 1 <= ship.fuel
        ? 'Pilgrims decisive victory — the fugitives escaped beyond Jupiter with fuel to spare!'
        : 'Pilgrims marginal victory — the fugitives escaped beyond Jupiter!'
      : 'Escaped the solar system!';

    setGameOutcome(state, ship.owner, escapeReason, engineEvents);
    return;
  }
};

export const getFugitiveShip = (state: GameState): Ship | undefined =>
  state.ships.find((ship) => ship.identity?.hasFugitives);

const checkPassengerObjectiveFailure = (
  state: GameState,
  engineEvents?: EngineEvent[],
): boolean => {
  if (!state.scenarioRules.targetWinRequiresPassengers) {
    return false;
  }

  for (const [playerId, player] of state.players.entries()) {
    if (!player.targetBody) {
      continue;
    }

    const hasSurvivingPassengers = state.ships.some(
      (ship) =>
        ship.owner === playerId &&
        ship.lifecycle !== 'destroyed' &&
        (ship.passengersAboard ?? 0) > 0,
    );

    if (hasSurvivingPassengers) {
      continue;
    }

    setGameOutcome(
      state,
      (playerId === 0 ? 1 : 0) as PlayerId,
      `Passenger objective failed — no colonists remain for ${player.targetBody}.`,
      engineEvents,
    );
    return true;
  }

  return false;
};

// Check if the game has ended (victory or all ships destroyed).
export const checkGameEnd = (
  state: GameState,
  map?: SolarSystemMap,
  engineEvents?: EngineEvent[],
): void => {
  checkImmediateVictory(state, map, engineEvents);

  if (state.outcome !== null) {
    return;
  }

  if (usesEscapeInspectionRules(state)) {
    const fugitive = getFugitiveShip(state);

    if (fugitive?.lifecycle === 'destroyed') {
      const fugitiveOriginalOwner = fugitive.originalOwner;
      if (state.escapeMoralVictoryAchieved) {
        setGameOutcome(
          state,
          fugitiveOriginalOwner,
          'Pilgrims moral victory — the fugitives were lost, but they crippled an Enforcer ship.',
          engineEvents,
        );
      } else {
        const opponent: PlayerId = fugitiveOriginalOwner === 0 ? 1 : 0;
        setGameOutcome(
          state,
          opponent,
          'Enforcers marginal victory — the fugitive transport was destroyed.',
          engineEvents,
        );
      }
      return;
    }

    if (map && hasReturnedCapturedFugitivesToBase(state, map)) {
      const fugitiveOriginalOwner = fugitive?.originalOwner ?? 1;

      if (state.escapeMoralVictoryAchieved) {
        setGameOutcome(
          state,
          fugitiveOriginalOwner,
          'Pilgrims moral victory — the fugitives were captured, but they crippled an Enforcer ship.',
          engineEvents,
        );
      } else {
        setGameOutcome(
          state,
          (fugitiveOriginalOwner === 0 ? 1 : 0) as PlayerId,
          'Enforcers decisive victory — the fugitives were captured and returned to base.',
          engineEvents,
        );
      }
      return;
    }
  }

  if (checkPassengerObjectiveFailure(state, engineEvents)) {
    return;
  }

  const alive0 = count(
    state.ships,
    (s) =>
      s.owner === 0 &&
      s.lifecycle !== 'destroyed' &&
      s.control !== 'surrendered',
  );
  const alive1 = count(
    state.ships,
    (s) =>
      s.owner === 1 &&
      s.lifecycle !== 'destroyed' &&
      s.control !== 'surrendered',
  );

  if (alive0 === 0 && alive1 === 0) {
    setGameOutcome(
      state,
      (state.activePlayer === 0 ? 1 : 0) as PlayerId,
      'Mutual destruction — last attacker loses!',
      engineEvents,
    );
    return;
  }

  if (alive0 === 0) {
    setGameOutcome(state, 1, 'Fleet eliminated!', engineEvents);
    return;
  }

  if (alive1 === 0) {
    setGameOutcome(state, 0, 'Fleet eliminated!', engineEvents);
    return;
  }

  if (
    state.scenarioRules.maxTurns != null &&
    state.turnNumber > state.scenarioRules.maxTurns
  ) {
    resolveTurnCapOutcome(state, map, engineEvents);
    return;
  }

  if (isStrandedStalemate(state, map)) {
    const { winner, detail } = resolveStalemateWinner(state, map);
    setGameOutcome(
      state,
      winner,
      `Stranded stalemate — all ships immobilized (${detail}).`,
      engineEvents,
    );
  }
};

const getSurvivingShipsForPlayer = (
  state: GameState,
  playerId: PlayerId,
): Ship[] =>
  state.ships.filter(
    (ship) =>
      ship.owner === playerId &&
      ship.lifecycle !== 'destroyed' &&
      ship.control !== 'surrendered',
  );

const canAnyShipDamageOpponent = (
  state: GameState,
  map?: SolarSystemMap,
): boolean => {
  if (state.scenarioRules.combatDisabled) {
    return false;
  }

  const allowedOrdnance = getAllowedOrdnanceTypes(state);
  const canUseTorpedo = allowedOrdnance.has('torpedo');

  for (const attacker of state.ships) {
    if (attacker.lifecycle !== 'active' || attacker.control === 'surrendered') {
      continue;
    }

    const opponents = state.ships.filter(
      (target) =>
        target.owner !== attacker.owner && target.lifecycle === 'active',
    );

    if (opponents.length === 0) continue;

    if (canAttack(attacker)) {
      const attackStrength = getCombatStrength([attacker]);
      for (const target of opponents) {
        if (map && !hasLineOfSight(attacker, target, map)) continue;
        const defendStrength = getCombatStrength([target]);
        const rangeMod = computeGroupRangeMod([attacker], target, map);
        const velMod = computeGroupVelocityMod([attacker], target);
        const bestHit = lookupGunCombat(
          computeOdds(attackStrength, defendStrength),
          6 - rangeMod - velMod,
        );
        if (bestHit.type !== 'none') {
          return true;
        }
      }
    }

    if (
      canUseTorpedo &&
      validateShipOrdnanceLaunch(attacker, 'torpedo') === null &&
      opponents.some(
        (target) => hexDistance(attacker.position, target.position) <= 10,
      )
    ) {
      return true;
    }
  }

  return false;
};

// True when no surviving ship can move, refuel, receive scheduled events,
// or damage an opponent — making further turns a pure no-op deadlock.
export const isStrandedStalemate = (
  state: GameState,
  map?: SolarSystemMap,
): boolean => {
  if (state.outcome !== null) return false;

  const surviving = state.ships.filter(
    (ship) => ship.lifecycle !== 'destroyed' && ship.control !== 'surrendered',
  );
  if (surviving.length === 0) return false;

  if (state.ordnance.some((ord) => ord.lifecycle !== 'destroyed')) {
    return false;
  }
  if (state.pendingAsteroidHazards.length > 0) {
    return false;
  }
  if (
    (state.scenarioRules.reinforcements ?? []).some(
      (r) => r.turn >= state.turnNumber,
    )
  ) {
    return false;
  }
  if (
    state.scenarioRules.fleetConversion &&
    state.scenarioRules.fleetConversion.turn >= state.turnNumber
  ) {
    return false;
  }

  for (const ship of surviving) {
    if (ship.baseStatus === 'emplaced') continue;

    if (ship.fuel > 0) return false;
    if (ship.velocity.dq !== 0 || ship.velocity.dr !== 0) return false;
    if (ship.damage.disabledTurns > 0) return false;
    if ((ship.pendingGravityEffects ?? []).some((e) => !e.ignored)) {
      return false;
    }
  }

  if (canAnyShipDamageOpponent(state, map)) {
    return false;
  }

  return true;
};

const minDistanceToBody = (
  ships: readonly Ship[],
  bodyName: string,
  map?: SolarSystemMap,
): number => {
  if (!bodyName || !map || ships.length === 0) {
    return Number.POSITIVE_INFINITY;
  }
  const body = map.bodies.find((candidate) => candidate.name === bodyName);
  if (!body) return Number.POSITIVE_INFINITY;

  return Math.min(
    ...ships.map((ship) => hexDistance(ship.position, body.center)),
  );
};

export const resolveStalemateWinner = (
  state: GameState,
  map?: SolarSystemMap,
): { winner: PlayerId; detail: string } => {
  const defaultTiebreak: PlayerId = (state.startingPlayer ?? 0) === 0 ? 1 : 0;

  // 1. Checkpoint race (Grand Tour): most checkpoints visited, then ships,
  //    then proximity to next unvisited checkpoint (or home), then fuel efficiency.
  const checkpoints = state.scenarioRules.checkpointBodies;
  if (checkpoints && checkpoints.length > 0) {
    const standings = ([0, 1] as const).map((playerId) => {
      const player = state.players[playerId];
      const aliveShips = getSurvivingShipsForPlayer(state, playerId);
      const visited = new Set(player.visitedBodies ?? []);
      const visitedCount = checkpoints.filter((b) => visited.has(b)).length;
      const unvisited = checkpoints.filter((b) => !visited.has(b));
      const nearestNextDist =
        unvisited.length === 0
          ? minDistanceToBody(aliveShips, player.homeBody, map)
          : Math.min(
              ...unvisited.map((body) =>
                minDistanceToBody(aliveShips, body, map),
              ),
            );
      return {
        playerId,
        visitedCount,
        aliveCount: aliveShips.length,
        nearestNextDist,
        fuelSpent: player.totalFuelSpent ?? 0,
      };
    });

    standings.sort((a, b) => {
      if (a.visitedCount !== b.visitedCount) {
        return b.visitedCount - a.visitedCount;
      }
      if (a.aliveCount !== b.aliveCount) return b.aliveCount - a.aliveCount;
      if (a.nearestNextDist !== b.nearestNextDist) {
        return a.nearestNextDist - b.nearestNextDist;
      }
      if (a.fuelSpent !== b.fuelSpent) return a.fuelSpent - b.fuelSpent;
      return a.playerId === defaultTiebreak ? -1 : 1;
    });

    const leader = standings[0];
    return {
      winner: leader.playerId,
      detail: `${leader.visitedCount}/${checkpoints.length} checkpoints visited`,
    };
  }

  // 2. Escape scenario: failing to escape favors Enforcers unless Pilgrims
  //    already achieved a moral victory.
  const escapePlayerIdx = state.players.findIndex((p) => p.escapeWins);
  if (escapePlayerIdx !== -1) {
    const escapee = escapePlayerIdx as PlayerId;
    const enforcer: PlayerId = escapee === 0 ? 1 : 0;
    if (usesEscapeInspectionRules(state) && state.escapeMoralVictoryAchieved) {
      return {
        winner: escapee,
        detail: 'Pilgrims moral victory held through stalemate',
      };
    }
    return {
      winner: enforcer,
      detail: 'Enforcers prevented escape',
    };
  }

  // 3. Asymmetric target-body or passenger mission: defender wins if the
  //    objective runner failed to land in time.
  const p0HasTarget = Boolean(state.players[0].targetBody);
  const p1HasTarget = Boolean(state.players[1].targetBody);
  if (p0HasTarget !== p1HasTarget) {
    const defender: PlayerId = p0HasTarget ? 1 : 0;
    return {
      winner: defender,
      detail: 'defender prevented objective landing',
    };
  }

  // 4. Symmetric target-body race (biplanetary): closest surviving ship to target.
  if (p0HasTarget && p1HasTarget && map) {
    const d0 = minDistanceToBody(
      getSurvivingShipsForPlayer(state, 0),
      state.players[0].targetBody,
      map,
    );
    const d1 = minDistanceToBody(
      getSurvivingShipsForPlayer(state, 1),
      state.players[1].targetBody,
      map,
    );
    if (d0 !== d1) {
      const winner: PlayerId = d0 < d1 ? 0 : 1;
      return {
        winner,
        detail: `closest to ${state.players[winner].targetBody} (${Math.min(d0, d1)} hexes)`,
      };
    }
  }

  // 5. Combat / fleet attrition tiebreak: surviving warship combat strength,
  //    then surviving fleet value (MC), then hull count, then fuel.
  const scores = ([0, 1] as const).map((playerId) => {
    const alive = getSurvivingShipsForPlayer(state, playerId);
    const combatStrength = sumBy(alive, (ship) => {
      const stats = SHIP_STATS[ship.type];
      return stats && !stats.defensiveOnly ? stats.combat : 0;
    });
    const fleetCost = sumBy(alive, (ship) => SHIP_STATS[ship.type]?.cost ?? 0);
    const totalFuel = sumBy(alive, (ship) => ship.fuel);
    return {
      playerId,
      combatStrength,
      fleetCost,
      aliveCount: alive.length,
      totalFuel,
    };
  });

  scores.sort((a, b) => {
    if (a.combatStrength !== b.combatStrength) {
      return b.combatStrength - a.combatStrength;
    }
    if (a.fleetCost !== b.fleetCost) return b.fleetCost - a.fleetCost;
    if (a.aliveCount !== b.aliveCount) return b.aliveCount - a.aliveCount;
    if (a.totalFuel !== b.totalFuel) return b.totalFuel - a.totalFuel;
    return a.playerId === defaultTiebreak ? -1 : 1;
  });

  const leader = scores[0];
  return {
    winner: leader.playerId,
    detail: `fleet strength ${leader.combatStrength} (${leader.aliveCount} ships)`,
  };
};

const resolveTurnCapOutcome = (
  state: GameState,
  map?: SolarSystemMap,
  engineEvents?: EngineEvent[],
): void => {
  const { winner, detail } = resolveStalemateWinner(state, map);
  const isCheckpointRace =
    (state.scenarioRules.checkpointBodies?.length ?? 0) > 0;
  const reason = isCheckpointRace
    ? `Checkpoint race turn limit reached — progress tiebreak (${detail}).`
    : `Turn limit reached — stalemate tiebreak (${detail}).`;
  setGameOutcome(state, winner, reason, engineEvents);
};

// Check whether completing the current player's turn would exceed the scenario
// turn cap. Call immediately before `advanceTurn` at end-of-turn boundaries.
export const checkTurnLimit = (
  state: GameState,
  map?: SolarSystemMap,
  engineEvents?: EngineEvent[],
): boolean => {
  const maxTurns = state.scenarioRules.maxTurns;
  if (maxTurns == null || state.outcome !== null) {
    return false;
  }

  const nextActivePlayer: PlayerId = state.activePlayer === 0 ? 1 : 0;
  const startingPlayer = state.startingPlayer ?? 0;
  const nextTurn =
    nextActivePlayer === startingPlayer
      ? state.turnNumber + 1
      : state.turnNumber;

  if (nextTurn > maxTurns) {
    resolveTurnCapOutcome(state, map, engineEvents);
    return true;
  }

  return false;
};

export const applyEscapeMoralVictory = (state: GameState): void => {
  if (state.escapeMoralVictoryAchieved || !usesEscapeInspectionRules(state)) {
    return;
  }

  const fugitiveOwner =
    getFugitiveShip(state)?.originalOwner ??
    state.players.findIndex((player) => player.escapeWins);

  if (fugitiveOwner < 0) {
    return;
  }

  const enforcerOwner = 1 - fugitiveOwner;

  if (
    state.ships.some(
      (ship) =>
        ship.owner === enforcerOwner &&
        (ship.lifecycle === 'destroyed' || ship.damage.disabledTurns >= 2),
    )
  ) {
    state.escapeMoralVictoryAchieved = true;
  }
};
