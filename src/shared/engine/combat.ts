import {
  type CombatResolution,
  canAttack,
  canBaseHitNuke,
  computeGroupRangeModToTarget,
  computeGroupVelocityModToTarget,
  hasLineOfSight,
  hasLineOfSightToTarget,
  lookupGunCombat,
  resolveBaseDefense,
  resolveCombat,
  rollD6,
} from '../combat';
import { ANTI_NUKE_ODDS, BASE_FIRE_RANGE, SHIP_STATS } from '../constants';
import { type HexKey, hexDistance, hexKey } from '../hex';
import { combatTargetKey, type ShipId } from '../ids';
import {
  type CombatAttack,
  type CombatResult,
  type EngineError,
  ErrorCode,
  type GameState,
  isOrdnanceTargetCombatResult,
  isShipTargetCombatResult,
  type Ordnance,
  type PlayerId,
  type Ship,
  type SolarSystemMap,
} from '../types';
import { sumBy } from '../util';
import { type EngineEvent, shipDestroyedEvent } from './engine-events';
import { shouldEnterLogisticsPhase } from './logistics';
import { resolvePendingAsteroidHazards } from './ordnance';
import {
  engineFailure,
  getOwnedPlanetaryBases,
  hasAnyEnemyShips,
  isPlanetaryDefenseEnabled,
  transitionPhaseWithEvent,
  validatePhaseAction,
} from './util';
import {
  advanceTurn,
  applyEscapeMoralVictory,
  checkGameEnd,
  checkTurnLimit,
} from './victory';

// After combat resolves, transition to logistics if eligible,
// otherwise advance the turn directly.
const advanceAfterCombat = (
  state: GameState,
  map: SolarSystemMap | undefined,
  engineEvents: EngineEvent[],
): void => {
  if (shouldEnterLogisticsPhase(state)) {
    transitionPhaseWithEvent(state, 'logistics', engineEvents);
  } else if (!checkTurnLimit(state, map, engineEvents)) {
    advanceTurn(state, engineEvents);
  }
};

export interface CombatPhaseResult {
  results: CombatResult[];
  state: GameState;
  engineEvents: EngineEvent[];
}

const getAttackGroupKey = (attackerIds: readonly string[]): string =>
  [...attackerIds].sort().join('|');

const areAttackersInSameHex = (attackers: readonly Ship[]): boolean => {
  if (attackers.length <= 1) return true;

  const first = attackers[0];
  if (!first) return true;

  const firstHex = hexKey(first.position);
  return attackers.every((attacker) => hexKey(attacker.position) === firstHex);
};

const findSequentialAttackGroup = (
  state: GameState,
  attackerIds: readonly string[],
) => {
  const groupKey = getAttackGroupKey(attackerIds);

  return (state.combatAttackGroupsThisPhase ?? []).find(
    (group) => getAttackGroupKey(group.attackerIds) === groupKey,
  );
};

const findConflictingSequentialAttackGroup = (
  state: GameState,
  attackerIds: readonly string[],
) => {
  const groupKey = getAttackGroupKey(attackerIds);
  const ids = new Set(attackerIds);

  return (state.combatAttackGroupsThisPhase ?? []).find(
    (group) =>
      getAttackGroupKey(group.attackerIds) !== groupKey &&
      group.attackerIds.some((id) => ids.has(id)),
  );
};

// Prune any ships disabled or destroyed during combat (e.g. by counterattack)
// out of active split-fire groups so they cannot fire on later continuations
// and remaining group strength never exceeds surviving ships' combat strength.
export const pruneCombatAttackGroups = (state: GameState): void => {
  if (
    !state.combatAttackGroupsThisPhase ||
    state.combatAttackGroupsThisPhase.length === 0
  ) {
    return;
  }

  const nextGroups: NonNullable<GameState['combatAttackGroupsThisPhase']> = [];

  for (const group of state.combatAttackGroupsThisPhase) {
    const aliveIds: ShipId[] = [];
    let liveStrength = 0;

    for (const id of group.attackerIds) {
      const ship = state.ships.find((candidate) => candidate.id === id);
      if (ship && canAttack(ship)) {
        aliveIds.push(id);
        liveStrength += SHIP_STATS[ship.type]?.combat ?? 0;
      } else if (ship) {
        ship.firedThisPhase = true;
      }
    }

    const originalRemaining = group.maxStrength - group.allocatedStrength;
    const effectiveRemaining = Math.min(originalRemaining, liveStrength);

    if (aliveIds.length === 0 || effectiveRemaining <= 0) {
      for (const id of aliveIds) {
        const ship = state.ships.find((candidate) => candidate.id === id);
        if (ship) {
          ship.firedThisPhase = true;
        }
      }
      continue;
    }

    nextGroups.push({
      ...group,
      attackerIds: aliveIds,
      maxStrength: group.allocatedStrength + effectiveRemaining,
    });
  }

  state.combatAttackGroupsThisPhase = nextGroups;
};

const toCombatResult = (r: CombatResolution): CombatResult => ({
  attackerIds: r.attackerIds,
  targetId: r.targetId,
  targetType: 'ship',
  attackType: 'gun',
  odds: r.odds,
  attackStrength: r.attackStrength,
  defendStrength: r.defendStrength,
  rangeMod: r.rangeMod,
  velocityMod: r.velocityMod,
  dieRoll: r.dieRoll,
  modifiedRoll: r.modifiedRoll,
  damageType: r.damageResult.type,
  disabledTurns: r.damageResult.disabledTurns,
  counterattack: r.counterattack ? toCombatResult(r.counterattack) : null,
});

const resolveAntiNukeAttack = (
  attackers: Ship[],
  target: Ordnance,
  rng: () => number,
  map?: SolarSystemMap,
): CombatResult => {
  const rangeMod = computeGroupRangeModToTarget(attackers, target, map);
  const velocityMod = computeGroupVelocityModToTarget(attackers, target);
  const dieRoll = rollD6(rng);
  const modifiedRoll = dieRoll - rangeMod - velocityMod;
  const rolledResult = lookupGunCombat(ANTI_NUKE_ODDS, modifiedRoll);
  const destroyed = rolledResult.type !== 'none';

  if (destroyed) {
    target.lifecycle = 'destroyed';
  }

  return {
    attackerIds: attackers.map((ship) => ship.id),
    targetId: target.id,
    targetType: 'ordnance',
    attackType: 'antiNuke',
    odds: ANTI_NUKE_ODDS,
    attackStrength: 0,
    defendStrength: 0,
    rangeMod,
    velocityMod,
    dieRoll,
    modifiedRoll,
    damageType: destroyed ? 'eliminated' : 'none',
    disabledTurns: 0,
    counterattack: null,
  };
};

export const hasManualCombatTargets = (
  state: GameState,
  map: SolarSystemMap,
): boolean => {
  const attackers = state.ships.filter(
    (s) =>
      s.owner === state.activePlayer &&
      s.lifecycle !== 'destroyed' &&
      canAttack(s),
  );

  if (attackers.length === 0) return false;

  if (
    state.ships.some(
      (target) =>
        target.owner !== state.activePlayer &&
        target.lifecycle === 'active' &&
        target.detected &&
        attackers.some((attacker) => hasLineOfSight(attacker, target, map)),
    )
  ) {
    return true;
  }

  return state.ordnance.some(
    (ord) =>
      ord.type === 'nuke' &&
      ord.owner !== state.activePlayer &&
      ord.lifecycle !== 'destroyed' &&
      attackers.some((attacker) => hasLineOfSightToTarget(attacker, ord, map)),
  );
};

const hasBaseDefenseTargets = (
  state: GameState,
  map: SolarSystemMap,
): boolean => {
  for (const { coord: baseCoord } of getOwnedPlanetaryBases(
    state,
    state.activePlayer,
    map,
  )) {
    const baseHex = map.hexes.get(hexKey(baseCoord));
    const bodyName = baseHex?.base?.bodyName;

    if (!bodyName) continue;

    for (const ship of state.ships) {
      if (ship.owner === state.activePlayer || ship.lifecycle !== 'active') {
        continue;
      }

      const shipHex = map.hexes.get(hexKey(ship.position));

      if (!shipHex?.gravity || shipHex.gravity.bodyName !== bodyName) {
        continue;
      }

      if (hexDistance(ship.position, baseCoord) <= BASE_FIRE_RANGE) {
        return true;
      }
    }

    for (const ord of state.ordnance) {
      if (
        ord.owner === state.activePlayer ||
        ord.lifecycle === 'destroyed' ||
        ord.type !== 'nuke'
      ) {
        continue;
      }

      if (canBaseHitNuke(baseCoord, ord, map)) {
        return true;
      }
    }
  }

  return false;
};

const shouldRemainInCombatPhase = (
  state: GameState,
  map?: SolarSystemMap,
): boolean => {
  if (
    state.pendingAsteroidHazards.some((hazard) => {
      const ship = state.ships.find((s) => s.id === hazard.shipId);
      return (
        ship?.owner === state.activePlayer && ship.lifecycle !== 'destroyed'
      );
    })
  ) {
    return true;
  }

  if (state.scenarioRules.combatDisabled) return false;

  if (!map) {
    return hasAnyEnemyShips(state);
  }

  return (
    hasManualCombatTargets(state, map) ||
    (isPlanetaryDefenseEnabled(state) && hasBaseDefenseTargets(state, map))
  );
};

const combatResultToEvents = (
  r: CombatResult,
  state: GameState,
): EngineEvent[] => {
  const events: EngineEvent[] = [
    {
      type: 'combatAttack',
      attackerIds: r.attackerIds,
      targetId: r.targetId,
      targetType: r.targetType,
      attackType: r.attackType,
      odds: r.odds,
      attackStrength: r.attackStrength,
      defendStrength: r.defendStrength,
      rangeMod: r.rangeMod,
      velocityMod: r.velocityMod,
      roll: r.dieRoll,
      modifiedRoll: r.modifiedRoll,
      damageType: r.damageType,
      disabledTurns: r.disabledTurns,
    },
  ];

  if (isShipTargetCombatResult(r)) {
    const target = state.ships.find((ship) => ship.id === r.targetId);
    if (r.damageType === 'eliminated' || target?.lifecycle === 'destroyed') {
      // Carry the target's exact deathCause/killedBy: `attackType` may
      // differ from the live deathCause ('asteroidHazard' vs 'asteroid'),
      // and group kills credit the strongest attacker, not attackerIds[0].
      events.push(
        target
          ? shipDestroyedEvent(target, r.attackType)
          : { type: 'shipDestroyed', shipId: r.targetId, cause: r.attackType },
      );
    }
  } else if (isOrdnanceTargetCombatResult(r) && r.damageType === 'eliminated') {
    events.push({
      type: 'ordnanceDestroyed',
      ordnanceId: r.targetId,
      cause: r.attackType,
    });
  }

  if (r.counterattack) {
    events.push(...combatResultToEvents(r.counterattack, state));
  }

  return events;
};

// Resolve automatic combat-step effects that happen
// before attack declarations.
export const beginCombatPhase = (
  inputState: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  rng: () => number,
):
  | CombatPhaseResult
  | { state: GameState; engineEvents: EngineEvent[] }
  | { error: EngineError } => {
  const state = structuredClone(inputState);
  const engineEvents: EngineEvent[] = [];

  const phaseError = validatePhaseAction(state, playerId, 'combat');

  if (phaseError) return engineFailure(phaseError.code, phaseError.message);

  const results = resolvePendingAsteroidHazards(state, playerId, rng);

  for (const r of results) {
    engineEvents.push(...combatResultToEvents(r, state));
  }

  applyEscapeMoralVictory(state);

  if (map) {
    checkGameEnd(state, map, engineEvents);
  }

  if (state.outcome !== null) {
    return results.length > 0
      ? { results, state, engineEvents }
      : { state, engineEvents };
  }

  if (!shouldRemainInCombatPhase(state, map)) {
    advanceAfterCombat(state, map, engineEvents);

    return results.length > 0
      ? { results, state, engineEvents }
      : { state, engineEvents };
  }

  return results.length > 0
    ? { results, state, engineEvents }
    : { state, engineEvents };
};

const validateOrdnanceCombatTarget = (
  state: GameState,
  playerId: PlayerId,
  attack: CombatAttack,
  attackers: Ship[],
  map: SolarSystemMap | undefined,
): { target: Ordnance } | { error: EngineError } => {
  if (attack.attackStrength != null) {
    return engineFailure(
      ErrorCode.INVALID_INPUT,
      'Reduced-strength attacks are only supported against ships',
    );
  }
  const target = state.ordnance.find((o) => o.id === attack.targetId);
  if (
    !target ||
    target.owner === playerId ||
    target.lifecycle === 'destroyed' ||
    target.type !== 'nuke'
  ) {
    return engineFailure(ErrorCode.INVALID_TARGET, 'Invalid combat target');
  }
  if (
    map &&
    attackers.some((attacker) => !hasLineOfSightToTarget(attacker, target, map))
  ) {
    return engineFailure(
      ErrorCode.NOT_ALLOWED,
      'Attacker lacks line of sight to target',
    );
  }
  return { target };
};

const validateShipCombatTarget = (
  state: GameState,
  playerId: PlayerId,
  attack: CombatAttack,
  attackers: Ship[],
  map: SolarSystemMap | undefined,
  existingTargetHexKey: HexKey | null,
  remainingStrength: number,
):
  | { target: Ship; targetHexKey: HexKey; allocatedStrength: number }
  | { error: EngineError } => {
  const target = state.ships.find((s) => s.id === attack.targetId);
  if (!target) {
    return engineFailure(ErrorCode.INVALID_TARGET, 'Target ship not found');
  }
  if (target.owner === playerId) {
    return engineFailure(ErrorCode.INVALID_TARGET, 'Cannot target own ship');
  }
  if (target.lifecycle !== 'active') {
    return engineFailure(
      ErrorCode.INVALID_TARGET,
      `Target not active (${target.lifecycle})`,
    );
  }
  if (!target.detected) {
    return engineFailure(ErrorCode.INVALID_TARGET, 'Target is not detected');
  }
  const targetHexKey = hexKey(target.position);
  if (existingTargetHexKey && existingTargetHexKey !== targetHexKey) {
    return engineFailure(
      ErrorCode.INVALID_INPUT,
      'Split fire may only target ships in the same hex',
    );
  }
  if (
    attack.attackStrength != null &&
    (!Number.isInteger(attack.attackStrength) ||
      attack.attackStrength < 1 ||
      attack.attackStrength > remainingStrength)
  ) {
    return engineFailure(
      ErrorCode.INVALID_INPUT,
      'Invalid declared attack strength',
    );
  }
  if (
    map &&
    attackers.some((attacker) => !hasLineOfSight(attacker, target, map))
  ) {
    return engineFailure(
      ErrorCode.NOT_ALLOWED,
      'Attacker lacks line of sight to target',
    );
  }
  return {
    target,
    targetHexKey,
    allocatedStrength: attack.attackStrength ?? remainingStrength,
  };
};

// Process combat attacks for the active player.
export const processCombat = (
  inputState: GameState,
  playerId: PlayerId,
  attacks: CombatAttack[],
  map: SolarSystemMap,
  rng: () => number,
): CombatPhaseResult | { error: EngineError } => {
  const state = structuredClone(inputState);
  const engineEvents: EngineEvent[] = [];

  const phaseError = validatePhaseAction(state, playerId, 'combat');

  if (phaseError) return engineFailure(phaseError.code, phaseError.message);

  const results = resolvePendingAsteroidHazards(state, playerId, rng);

  for (const r of results) {
    engineEvents.push(...combatResultToEvents(r, state));
  }

  applyEscapeMoralVictory(state);

  if (state.outcome === null) {
    checkGameEnd(state, map, engineEvents);
  }

  if (state.outcome !== null) {
    return { results, state, engineEvents };
  }

  const hazardCount = results.length;

  if (state.scenarioRules.combatDisabled && attacks.length > 0) {
    return engineFailure(
      ErrorCode.NOT_ALLOWED,
      'Combat is not allowed in this scenario',
    );
  }

  const committedAttackers = new Map<string, string>();
  const committedTargets = new Set<string>();
  const counterattacked = new Set<ShipId>(
    state.combatCounterattackedThisPhase ?? [],
  );
  const attackGroups = new Map<
    string,
    {
      maxStrength: number;
      allocatedStrength: number;
      targetHexKey: HexKey | null;
      targetType: 'ship' | 'ordnance';
    }
  >();

  for (const attack of attacks) {
    const attackSeen = new Set<string>();
    const attackers: Ship[] = [];
    const groupKey = [...attack.attackerIds].sort().join('|');

    for (const id of attack.attackerIds) {
      if (attackSeen.has(id)) {
        return engineFailure(
          ErrorCode.INVALID_INPUT,
          'Each ship may appear at most once in an attack declaration',
        );
      }

      const existingGroup = committedAttackers.get(id);

      if (existingGroup && existingGroup !== groupKey) {
        return engineFailure(
          ErrorCode.STATE_CONFLICT,
          'Each ship may attack only once per combat phase',
        );
      }

      const ship = state.ships.find((s) => s.id === id);

      if (!ship || ship.owner !== playerId) {
        return engineFailure(
          ErrorCode.INVALID_SELECTION,
          'Invalid attacker selection',
        );
      }

      if (!existingGroup && !canAttack(ship)) {
        return engineFailure(
          ErrorCode.INVALID_SELECTION,
          'Invalid attacker selection',
        );
      }

      attackSeen.add(id);
      attackers.push(ship);
    }

    if (attackers.length === 0) {
      return engineFailure(
        ErrorCode.INVALID_SELECTION,
        'Invalid attacker selection',
      );
    }

    const attackersShareHex = areAttackersInSameHex(attackers);

    const { targetType } = attack;
    const targetKey = combatTargetKey(targetType, attack.targetId);

    const maxAttackStrength = sumBy(
      attackers,
      (ship) => SHIP_STATS[ship.type]?.combat ?? 0,
    );

    if (maxAttackStrength <= 0) {
      return engineFailure(
        ErrorCode.INVALID_SELECTION,
        'Invalid attacker selection',
      );
    }

    if (committedTargets.has(targetKey)) {
      return engineFailure(
        ErrorCode.STATE_CONFLICT,
        'Each ship may be attacked only once per combat phase',
      );
    }

    let group = attackGroups.get(groupKey);

    for (const attacker of attackers) {
      committedAttackers.set(attacker.id, groupKey);
    }

    if (!group) {
      group = {
        maxStrength: maxAttackStrength,
        allocatedStrength: 0,
        targetHexKey: null,
        targetType,
      };
      attackGroups.set(groupKey, group);
    } else if (group.targetType !== targetType) {
      return engineFailure(
        ErrorCode.INVALID_INPUT,
        'An attacking group cannot split fire between ship and ordnance targets',
      );
    } else if (group.allocatedStrength > 0 && !attackersShareHex) {
      return engineFailure(
        ErrorCode.INVALID_INPUT,
        'Split fire requires attackers to share one hex',
      );
    }

    const remainingStrength = group.maxStrength - group.allocatedStrength;

    if (remainingStrength <= 0) {
      return engineFailure(
        ErrorCode.RESOURCE_LIMIT,
        'Attack group has no strength remaining to allocate',
      );
    }

    // Filter out ships knocked out or disabled by earlier counterattacks in
    // this batch so split-fire continuations never fire dead/disabled ships.
    const activeAttackers = attackers.filter((ship) => canAttack(ship));
    const liveStrength = sumBy(
      activeAttackers,
      (ship) => SHIP_STATS[ship.type]?.combat ?? 0,
    );

    if (activeAttackers.length === 0 || liveStrength <= 0) {
      continue;
    }

    const effectiveRemaining = Math.min(remainingStrength, liveStrength);
    group.maxStrength = group.allocatedStrength + effectiveRemaining;

    committedTargets.add(targetKey);

    if (targetType === 'ordnance') {
      if (group.allocatedStrength > 0) {
        return engineFailure(
          ErrorCode.INVALID_INPUT,
          'Split fire is only supported against ships in the same hex',
        );
      }
      const validated = validateOrdnanceCombatTarget(
        state,
        playerId,
        attack,
        activeAttackers,
        map,
      );
      if ('error' in validated) return validated;

      group.allocatedStrength = group.maxStrength;
      results.push(
        resolveAntiNukeAttack(activeAttackers, validated.target, rng, map),
      );
      continue;
    }

    const validated = validateShipCombatTarget(
      state,
      playerId,
      attack,
      activeAttackers,
      map,
      group.targetHexKey,
      effectiveRemaining,
    );
    if ('error' in validated) return validated;

    group.targetHexKey = validated.targetHexKey;
    group.allocatedStrength += validated.allocatedStrength;

    const effectiveStrength = Math.min(
      validated.allocatedStrength,
      liveStrength,
    );

    const resolution = resolveCombat(
      activeAttackers,
      validated.target,
      state.ships,
      rng,
      map,
      effectiveStrength,
      counterattacked,
    );

    if (resolution.counterattack) {
      for (const id of resolution.counterattack.attackerIds) {
        counterattacked.add(id);
      }
    }

    results.push(toCombatResult(resolution));
  }

  if (counterattacked.size > 0) {
    state.combatCounterattackedThisPhase = [...counterattacked];
  }

  if (map && isPlanetaryDefenseEnabled(state)) {
    const baseResults = resolveBaseDefense(state, playerId, map, rng);
    results.push(...baseResults);
  }

  state.ordnance = state.ordnance.filter((o) => o.lifecycle !== 'destroyed');

  for (let i = hazardCount; i < results.length; i++) {
    const r = results[i];
    engineEvents.push(...combatResultToEvents(r, state));
  }

  applyEscapeMoralVictory(state);
  checkGameEnd(state, map, engineEvents);

  if (state.outcome === null) {
    advanceAfterCombat(state, map, engineEvents);
  }

  return { results, state, engineEvents };
};

// Process a single combat attack for sequential resolution.
// Does NOT advance the turn — the player calls endCombat when done.
export const processSingleCombat = (
  inputState: GameState,
  playerId: PlayerId,
  attack: CombatAttack,
  map: SolarSystemMap,
  rng: () => number,
): CombatPhaseResult | { error: EngineError } => {
  const state = structuredClone(inputState);
  const engineEvents: EngineEvent[] = [];

  const phaseError = validatePhaseAction(state, playerId, 'combat');
  if (phaseError) return engineFailure(phaseError.code, phaseError.message);

  if (state.scenarioRules.combatDisabled) {
    return engineFailure(
      ErrorCode.NOT_ALLOWED,
      'Combat is not allowed in this scenario',
    );
  }

  const results = resolvePendingAsteroidHazards(state, playerId, rng);

  for (const r of results) {
    engineEvents.push(...combatResultToEvents(r, state));
  }

  applyEscapeMoralVictory(state);

  if (state.outcome === null) {
    checkGameEnd(state, map, engineEvents);
  }

  if (state.outcome !== null) {
    return { results, state, engineEvents };
  }

  const hazardCount = results.length;

  const targeted = new Set(state.combatTargetedThisPhase ?? []);
  const counterattacked = new Set<ShipId>(
    state.combatCounterattackedThisPhase ?? [],
  );
  const targetKey = combatTargetKey(attack.targetType, attack.targetId);
  const existingGroup = findSequentialAttackGroup(state, attack.attackerIds);
  const conflictingGroup = findConflictingSequentialAttackGroup(
    state,
    attack.attackerIds,
  );

  if (targeted.has(targetKey)) {
    return engineFailure(
      ErrorCode.STATE_CONFLICT,
      'Each target may be attacked only once per combat phase',
    );
  }

  if (conflictingGroup) {
    return engineFailure(
      ErrorCode.STATE_CONFLICT,
      'Split fire must reuse the same attacking group',
    );
  }

  const attackers: Ship[] = [];
  const attackSeen = new Set<string>();
  for (const id of attack.attackerIds) {
    if (attackSeen.has(id)) {
      return engineFailure(
        ErrorCode.INVALID_INPUT,
        'Each ship may appear at most once in an attack declaration',
      );
    }
    const ship = state.ships.find((s) => s.id === id);
    if (!ship || ship.owner !== playerId) {
      return engineFailure(
        ErrorCode.INVALID_SELECTION,
        'Invalid attacker selection',
      );
    }
    if (ship.firedThisPhase && !existingGroup) {
      return engineFailure(
        ErrorCode.STATE_CONFLICT,
        'Ship has already attacked this phase',
      );
    }
    if (!canAttack(ship)) {
      return engineFailure(ErrorCode.INVALID_SELECTION, 'Ship cannot attack');
    }
    attackSeen.add(id);
    attackers.push(ship);
  }

  if (attackers.length === 0) {
    return engineFailure(ErrorCode.INVALID_SELECTION, 'No valid attackers');
  }

  if (attack.targetType === 'ordnance') {
    if (existingGroup) {
      return engineFailure(
        ErrorCode.INVALID_INPUT,
        'An attacking group cannot split fire between ship and ordnance targets',
      );
    }
    const validated = validateOrdnanceCombatTarget(
      state,
      playerId,
      attack,
      attackers,
      map,
    );
    if ('error' in validated) return validated;
    results.push(resolveAntiNukeAttack(attackers, validated.target, rng, map));
  } else {
    const canTrackSplitGroup = areAttackersInSameHex(attackers);
    const maxStrength =
      existingGroup?.maxStrength ??
      sumBy(attackers, (ship) => SHIP_STATS[ship.type]?.combat ?? 0);
    if (maxStrength <= 0) {
      return engineFailure(ErrorCode.INVALID_SELECTION, 'No valid attackers');
    }
    const remainingStrength = existingGroup
      ? existingGroup.maxStrength - existingGroup.allocatedStrength
      : maxStrength;

    if (existingGroup && remainingStrength <= 0) {
      return engineFailure(
        ErrorCode.RESOURCE_LIMIT,
        'Attack group has no strength remaining to allocate',
      );
    }

    const validated = validateShipCombatTarget(
      state,
      playerId,
      attack,
      attackers,
      map,
      existingGroup?.targetHexKey ?? null,
      remainingStrength,
    );
    if ('error' in validated) return validated;

    const resolution = resolveCombat(
      attackers,
      validated.target,
      state.ships,
      rng,
      map,
      validated.allocatedStrength,
      counterattacked,
    );
    if (resolution.counterattack) {
      for (const id of resolution.counterattack.attackerIds) {
        counterattacked.add(id);
      }
      state.combatCounterattackedThisPhase = [...counterattacked];
    }
    results.push(toCombatResult(resolution));

    const nextAllocated =
      (existingGroup?.allocatedStrength ?? 0) + validated.allocatedStrength;

    if (canTrackSplitGroup && nextAllocated < maxStrength) {
      state.combatAttackGroupsThisPhase = [
        ...(state.combatAttackGroupsThisPhase ?? []).filter(
          (group) =>
            getAttackGroupKey(group.attackerIds) !==
            getAttackGroupKey(attack.attackerIds),
        ),
        {
          attackerIds: [...attack.attackerIds],
          targetHexKey: validated.targetHexKey,
          targetType: 'ship',
          maxStrength,
          allocatedStrength: nextAllocated,
        },
      ];
    } else if (existingGroup) {
      state.combatAttackGroupsThisPhase = (
        state.combatAttackGroupsThisPhase ?? []
      ).filter(
        (group) =>
          getAttackGroupKey(group.attackerIds) !==
          getAttackGroupKey(attack.attackerIds),
      );
    }

    pruneCombatAttackGroups(state);
  }

  const groupedIds = new Set(
    (state.combatAttackGroupsThisPhase ?? []).flatMap(
      (group) => group.attackerIds,
    ),
  );
  // Mark attackers as fired once their full strength has been allocated
  // (or if pruned out of a split-fire group by counterattack damage).
  for (const attacker of attackers) {
    if (!groupedIds.has(attacker.id)) {
      attacker.firedThisPhase = true;
    }
  }

  // Mark target as attacked.
  state.combatTargetedThisPhase = [...targeted, targetKey];

  // Clean up destroyed ordnance
  state.ordnance = state.ordnance.filter((o) => o.lifecycle !== 'destroyed');

  for (let i = hazardCount; i < results.length; i++) {
    const r = results[i];
    engineEvents.push(...combatResultToEvents(r, state));
  }

  applyEscapeMoralVictory(state);
  checkGameEnd(state, map, engineEvents);

  return { results, state, engineEvents };
};

// End the combat phase after sequential attacks. Resolves base
// defense, clears per-phase tracking, and advances the turn.
export const endCombat = (
  inputState: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  rng: () => number,
):
  | {
      state: GameState;
      results?: CombatResult[];
      engineEvents: EngineEvent[];
    }
  | { error: EngineError } => {
  const state = structuredClone(inputState);
  const engineEvents: EngineEvent[] = [];

  const phaseError = validatePhaseAction(state, playerId, 'combat');
  if (phaseError) return engineFailure(phaseError.code, phaseError.message);

  // Resolve deferred asteroid hazards before base defense and phase
  // advance so ending the phase cannot skip hazard rolls the player owes.
  const results = resolvePendingAsteroidHazards(state, playerId, rng);

  for (const r of results) {
    engineEvents.push(...combatResultToEvents(r, state));
  }

  applyEscapeMoralVictory(state);

  if (map) {
    checkGameEnd(state, map, engineEvents);
  }

  if (state.outcome !== null) {
    return results.length > 0
      ? { state, results, engineEvents }
      : { state, engineEvents };
  }

  if (map && isPlanetaryDefenseEnabled(state)) {
    const baseResults = resolveBaseDefense(state, playerId, map, rng);
    for (const r of baseResults) {
      engineEvents.push(...combatResultToEvents(r, state));
    }
    results.push(...baseResults);
  }

  state.ordnance = state.ordnance.filter((o) => o.lifecycle !== 'destroyed');

  applyEscapeMoralVictory(state);
  checkGameEnd(state, map, engineEvents);

  if (state.outcome === null) {
    advanceAfterCombat(state, map, engineEvents);
  }

  return results.length > 0
    ? { state, results, engineEvents }
    : { state, engineEvents };
};

// Skip combat phase (player has no attacks to make).
export const skipCombat = (
  inputState: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  rng: () => number,
):
  | { state: GameState; results?: CombatResult[]; engineEvents: EngineEvent[] }
  | { error: EngineError } => {
  const state = structuredClone(inputState);
  const engineEvents: EngineEvent[] = [];

  const phaseError = validatePhaseAction(state, playerId, 'combat');

  if (phaseError) return engineFailure(phaseError.code, phaseError.message);

  const results = resolvePendingAsteroidHazards(state, playerId, rng);

  for (const r of results) {
    engineEvents.push(...combatResultToEvents(r, state));
  }

  applyEscapeMoralVictory(state);

  if (map) {
    checkGameEnd(state, map, engineEvents);
  }

  if (state.outcome !== null) {
    return results.length > 0
      ? { state, results, engineEvents }
      : { state, engineEvents };
  }

  if (map && isPlanetaryDefenseEnabled(state)) {
    const baseResults = resolveBaseDefense(state, playerId, map, rng);

    for (const r of baseResults) {
      engineEvents.push(...combatResultToEvents(r, state));
    }

    results.push(...baseResults);
    state.ordnance = state.ordnance.filter((o) => o.lifecycle !== 'destroyed');
    applyEscapeMoralVictory(state);
    checkGameEnd(state, map, engineEvents);
  }

  if (state.outcome === null) {
    advanceAfterCombat(state, map, engineEvents);
  }

  return results.length > 0
    ? { state, results, engineEvents }
    : { state, engineEvents };
};

// Determine whether the active player should enter
// combat after movement.
export const shouldEnterCombatPhase = (
  state: GameState,
  map: SolarSystemMap,
): boolean => {
  if (
    state.pendingAsteroidHazards.some((hazard) => {
      const ship = state.ships.find((s) => s.id === hazard.shipId);
      return (
        ship?.owner === state.activePlayer && ship.lifecycle !== 'destroyed'
      );
    })
  ) {
    return true;
  }

  // No gun/base combat in race scenarios
  // (asteroid hazards still resolve above)
  if (state.scenarioRules.combatDisabled) return false;

  if (isPlanetaryDefenseEnabled(state) && hasBaseDefenseTargets(state, map)) {
    return true;
  }

  return hasManualCombatTargets(state, map);
};
