import { applyDamage, lookupOtherDamage, rollD6 } from '../combat';
import {
  isBaseCarrierType,
  ORBITAL_BASE_MASS,
  ORDNANCE_LIFETIME,
  SHIP_STATS,
} from '../constants';
import {
  analyzeHexLine,
  hexAdd,
  hexEqual,
  hexKey,
  hexLineDraw,
  hexSubtract,
  hexVecLength,
} from '../hex';
import { asShipId } from '../ids';
import {
  applyPendingGravityEffects,
  collectEnteredGravityEffects,
} from '../movement';
import {
  type CombatResult,
  type EngineError,
  ErrorCode,
  type GameState,
  type MovementEvent,
  type OrbitalBaseEmplacement,
  type Ordnance,
  type OrdnanceMovement,
  type PlayerId,
  type Ship,
  type ShipMovement,
  type SolarSystemMap,
} from '../types';
import { type EngineEvent, shipDestroyedEvent } from './engine-events';
import {
  canOperateOrdnanceWhileDisabled,
  engineError,
  engineFailure,
  getAllowedOrdnanceTypes,
  hasValidOrdnanceLaunch,
  shuffle,
  validatePhaseAction,
} from './util';

const isWorldSideUnoccupiedForEmplacement = (
  state: Pick<GameState, 'ships'>,
  ship: Ship,
  map: SolarSystemMap,
): boolean => {
  const hex = map.hexes.get(hexKey(ship.position));

  if (!hex?.gravity || hex.base) {
    return false;
  }

  return !state.ships.some(
    (other) =>
      other.id !== ship.id &&
      other.lifecycle !== 'destroyed' &&
      hexEqual(other.position, ship.position) &&
      (other.lifecycle === 'landed' || other.baseStatus === 'emplaced'),
  );
};

const canEmplaceBaseFromCurrentPosition = (
  state: Pick<GameState, 'ships'>,
  ship: Ship,
  map: SolarSystemMap,
): boolean => {
  const hex = map.hexes.get(hexKey(ship.position));

  if (!hex?.gravity) {
    return false;
  }

  if (ship.lifecycle === 'landed') {
    return isWorldSideUnoccupiedForEmplacement(state, ship, map);
  }

  return hexVecLength(ship.velocity) === 1;
};

export const validateBaseEmplacement = (
  state: Pick<GameState, 'ships'>,
  ship: Ship,
  map: SolarSystemMap,
): EngineError | null => {
  if (ship.lifecycle === 'destroyed') {
    return engineError(
      ErrorCode.STATE_CONFLICT,
      'Destroyed ships cannot emplace orbital bases',
    );
  }

  if (ship.baseStatus !== 'carryingBase') {
    return engineError(
      ErrorCode.STATE_CONFLICT,
      'Ship is not carrying an orbital base',
    );
  }

  if (!isBaseCarrierType(ship.type)) {
    return engineError(
      ErrorCode.NOT_ALLOWED,
      'Only transports and packets can carry orbital bases',
    );
  }

  if (ship.control === 'captured') {
    return engineError(
      ErrorCode.NOT_ALLOWED,
      'Captured ships cannot emplace orbital bases',
    );
  }

  if (ship.control === 'surrendered') {
    return engineError(
      ErrorCode.NOT_ALLOWED,
      'Surrendered ships cannot emplace orbital bases',
    );
  }

  if (ship.resuppliedThisTurn) {
    return engineError(
      ErrorCode.NOT_ALLOWED,
      'Cannot emplace during a resupply turn',
    );
  }

  if (ship.damage.disabledTurns > 0) {
    return engineError(
      ErrorCode.STATE_CONFLICT,
      'Disabled ships cannot emplace orbital bases',
    );
  }

  if (!canEmplaceBaseFromCurrentPosition(state, ship, map)) {
    return engineError(
      ErrorCode.NOT_ALLOWED,
      'Must be in orbit or on an open world hex side to emplace an orbital base',
    );
  }

  return null;
};

// Determine whether the active player should receive
// an ordnance phase this turn.
export const shouldEnterOrdnancePhase = (
  state: GameState,
  map: SolarSystemMap,
): boolean => {
  const hasEmplaceableBase = state.ships.some((ship) => {
    if (ship.owner !== state.activePlayer) {
      return false;
    }

    return validateBaseEmplacement(state, ship, map) === null;
  });

  if (hasEmplaceableBase) {
    return true;
  }

  const allowedOrdnanceTypes = getAllowedOrdnanceTypes(state);

  if (allowedOrdnanceTypes.size === 0) {
    return false;
  }

  return state.ships.some(
    (s) =>
      s.owner === state.activePlayer &&
      s.lifecycle === 'active' &&
      (s.damage.disabledTurns === 0 || canOperateOrdnanceWhileDisabled(s)) &&
      !s.resuppliedThisTurn &&
      s.control === 'own' &&
      hasValidOrdnanceLaunch(state, s, allowedOrdnanceTypes, map),
  );
};

// Emplace orbital bases from carrying ships during
// the ordnance phase.
export const processEmplacement = (
  inputState: GameState,
  playerId: PlayerId,
  emplacements: OrbitalBaseEmplacement[],
  map: SolarSystemMap,
):
  | { state: GameState; engineEvents: EngineEvent[] }
  | { error: EngineError } => {
  const state = structuredClone(inputState);
  const engineEvents: EngineEvent[] = [];

  const phaseError = validatePhaseAction(state, playerId, 'ordnance');

  if (phaseError) return engineFailure(phaseError.code, phaseError.message);

  for (const emp of emplacements) {
    const ship = state.ships.find((s) => s.id === emp.shipId);

    if (!ship || ship.owner !== playerId || ship.lifecycle === 'destroyed') {
      return engineFailure(
        ErrorCode.INVALID_SHIP,
        'Invalid ship for emplacement',
      );
    }

    const emplacementError = validateBaseEmplacement(state, ship, map);

    if (emplacementError) {
      return engineFailure(emplacementError.code, emplacementError.message);
    }

    const baseId = asShipId(`ob${state.ships.length}`);

    const newBase: Ship = {
      id: baseId,
      type: 'orbitalBase',
      owner: playerId,
      originalOwner: playerId,
      position: { ...ship.position },
      velocity: { ...ship.velocity },
      fuel: SHIP_STATS.orbitalBase.fuel,
      cargoUsed: 0,
      nukesLaunchedSinceResupply: 0,
      resuppliedThisTurn: false,
      lifecycle: 'active',
      control: 'own',
      heroismAvailable: false,
      overloadUsed: false,
      detected: true,
      baseStatus: 'emplaced',
      pendingGravityEffects: [],
      damage: { disabledTurns: 0 },
    };

    state.ships.push(newBase);

    engineEvents.push({
      type: 'baseEmplaced',
      shipId: baseId,
      sourceShipId: ship.id,
      owner: playerId,
      position: { ...ship.position },
      velocity: { ...ship.velocity },
    });

    ship.baseStatus = undefined;
    ship.cargoUsed = Math.max(0, ship.cargoUsed - ORBITAL_BASE_MASS);
  }

  return { state, engineEvents };
};

// Check if a hex is an asteroid that hasn't been
// destroyed.
export const isAsteroidHex = (
  state: GameState,
  map: SolarSystemMap,
  coord: { q: number; r: number },
): boolean => {
  const key = hexKey(coord);
  const hex = map.hexes.get(key);

  return hex?.terrain === 'asteroid' && !state.destroyedAsteroids.includes(key);
};

const pushDestroyedAsteroid = (
  state: GameState,
  coord: { q: number; r: number },
  engineEvents?: EngineEvent[],
): void => {
  const key = hexKey(coord);

  if (!state.destroyedAsteroids.includes(key)) {
    state.destroyedAsteroids.push(key);
    engineEvents?.push({
      type: 'asteroidDestroyed',
      hex: { ...coord },
    });
  }
};

const pushDestroyedBase = (
  state: GameState,
  coord: { q: number; r: number },
  engineEvents?: EngineEvent[],
): void => {
  const key = hexKey(coord);

  if (!state.destroyedBases.includes(key)) {
    state.destroyedBases.push(key);
    engineEvents?.push({
      type: 'baseDestroyed',
      hex: { ...coord },
    });
  }
};

const pushDestroyedOrdnance = (
  ordnanceId: import('../ids').OrdnanceId,
  cause: string,
  engineEvents?: EngineEvent[],
): void => {
  if (
    engineEvents?.some(
      (event) =>
        event.type === 'ordnanceDestroyed' && event.ordnanceId === ordnanceId,
    )
  ) {
    return;
  }

  engineEvents?.push({
    type: 'ordnanceDestroyed',
    ordnanceId,
    cause,
  });
};

const resolveTorpedoDetonation = (
  ord: Ordnance,
  ships: Ship[],
  contactedOrdnance: Ordnance[],
  hex: { q: number; r: number },
  events: MovementEvent[],
  rng: () => number,
  engineEvents?: EngineEvent[],
): boolean => {
  if (ships.length === 0 && contactedOrdnance.length === 0) {
    return false;
  }

  const candidates = shuffle(
    [
      ...ships.map((ship) => ({
        type: 'ship' as const,
        ship,
      })),
      ...contactedOrdnance.map((other) => ({
        type: 'ordnance' as const,
        other,
      })),
    ],
    rng,
  );

  for (const candidate of candidates) {
    if (candidate.type === 'ordnance') {
      candidate.other.lifecycle = 'destroyed';
      engineEvents?.push({
        type: 'ordnanceDetonated',
        ordnanceId: ord.id,
        ordnanceType: 'torpedo',
        hex,
        roll: 0,
        damageType: 'none',
        disabledTurns: 0,
      });
      pushDestroyedOrdnance(ord.id, 'torpedo', engineEvents);
      pushDestroyedOrdnance(candidate.other.id, 'torpedo', engineEvents);
      return true;
    }

    const dieRoll = rollD6(rng);
    const result = lookupOtherDamage(dieRoll, 'torpedo');

    events.push({
      type: 'torpedoHit',
      shipId: candidate.ship.id,
      hex,
      dieRoll,
      damageType: result.type,
      disabledTurns: result.disabledTurns,
      ordnanceId: ord.id,
    });

    if (result.type !== 'none') {
      applyDamage(candidate.ship, result, 'torpedo', ord.id);

      engineEvents?.push({
        type: 'ordnanceDetonated',
        ordnanceId: ord.id,
        ordnanceType: 'torpedo',
        hex,
        targetShipId: candidate.ship.id,
        roll: dieRoll,
        damageType: result.type,
        disabledTurns: result.disabledTurns,
      });
      pushDestroyedOrdnance(ord.id, 'torpedo', engineEvents);

      if (candidate.ship.lifecycle === 'destroyed') {
        engineEvents?.push(shipDestroyedEvent(candidate.ship, 'torpedo'));
      }

      return true;
    }
  }

  return false;
};

const pathEntersHex = (
  path: { q: number; r: number }[],
  hex: { q: number; r: number },
): boolean => {
  return path.some((coord, index) => index > 0 && hexEqual(coord, hex));
};

const pathOccupiesHexAfterMovement = (
  path: { q: number; r: number }[],
  hex: { q: number; r: number },
): boolean => {
  if (path.length <= 1) {
    return path.length === 1 && hexEqual(path[0], hex);
  }

  return pathEntersHex(path, hex);
};

const hasOrdnanceDetonationEvent = (
  ordnanceId: import('../ids').OrdnanceId,
  engineEvents?: EngineEvent[],
): boolean => {
  return (
    engineEvents?.some(
      (event) =>
        event.type === 'ordnanceDetonated' && event.ordnanceId === ordnanceId,
    ) ?? false
  );
};

const resolveOrdnanceContactAtHex = (
  ord: Ordnance,
  ships: Ship[],
  contactedOrdnance: Ordnance[],
  hex: { q: number; r: number },
  events: MovementEvent[],
  rng: () => number,
  engineEvents?: EngineEvent[],
): boolean => {
  if (ord.type === 'torpedo') {
    return resolveTorpedoDetonation(
      ord,
      ships,
      contactedOrdnance,
      hex,
      events,
      rng,
      engineEvents,
    );
  }

  let hitSomething = false;

  for (const ship of ships) {
    const dieRoll = ord.type === 'nuke' ? 0 : rollD6(rng);

    const result =
      ord.type === 'nuke'
        ? {
            type: 'eliminated' as const,
            disabledTurns: 0,
          }
        : lookupOtherDamage(dieRoll, 'mine');

    events.push({
      type: ord.type === 'nuke' ? 'nukeDetonation' : 'mineDetonation',
      shipId: ship.id,
      hex,
      dieRoll,
      damageType: result.type,
      disabledTurns: result.disabledTurns,
      ordnanceId: ord.id,
    });

    engineEvents?.push({
      type: 'ordnanceDetonated',
      ordnanceId: ord.id,
      ordnanceType: ord.type,
      hex,
      targetShipId: ship.id,
      roll: dieRoll,
      damageType: result.type,
      disabledTurns: result.disabledTurns,
    });

    applyDamage(ship, result, ord.type, ord.id);

    if (ship.lifecycle === 'destroyed') {
      engineEvents?.push(shipDestroyedEvent(ship, ord.type));
    }

    hitSomething = true;
  }

  for (const other of contactedOrdnance) {
    other.lifecycle = 'destroyed';
    pushDestroyedOrdnance(other.id, ord.type, engineEvents);
    hitSomething = true;
  }

  if (!hitSomething) {
    return false;
  }

  if (!hasOrdnanceDetonationEvent(ord.id, engineEvents)) {
    engineEvents?.push({
      type: 'ordnanceDetonated',
      ordnanceId: ord.id,
      ordnanceType: ord.type,
      hex,
      roll: 0,
      damageType: 'none',
      disabledTurns: 0,
    });
  }

  pushDestroyedOrdnance(ord.id, ord.type, engineEvents);
  return true;
};

const shipOccupiesHexForOrdnance = (
  ship: Ship,
  hex: { q: number; r: number },
  shipPathsById: ReadonlyMap<string, { q: number; r: number }[]>,
  requireEntry: boolean,
): boolean => {
  const path = shipPathsById.get(ship.id);

  if (!path) {
    return !requireEntry && hexEqual(ship.position, hex);
  }

  return requireEntry
    ? pathEntersHex(path, hex)
    : pathOccupiesHexAfterMovement(path, hex);
};

const devastateNukeHex = (
  ord: Ordnance,
  hex: { q: number; r: number },
  state: GameState,
  shipPathsById: ReadonlyMap<string, { q: number; r: number }[]>,
  events: MovementEvent[],
  map: SolarSystemMap,
  engineEvents?: EngineEvent[],
  options?: {
    includeMovingEntryShips?: boolean;
  },
): void => {
  const key = hexKey(hex);
  const mapHex = map.hexes.get(key);

  if (isAsteroidHex(state, map, hex)) {
    pushDestroyedAsteroid(state, hex, engineEvents);
  }

  if (mapHex?.base && !state.destroyedBases.includes(key)) {
    pushDestroyedBase(state, hex, engineEvents);
  }

  const affectedShips = state.ships.filter((ship) => {
    if (ship.lifecycle === 'destroyed') return false;
    if (hexEqual(ship.position, hex)) {
      return true;
    }
    if (options?.includeMovingEntryShips) {
      return shipOccupiesHexForOrdnance(ship, hex, shipPathsById, true);
    }
    return shipOccupiesHexForOrdnance(ship, hex, shipPathsById, false);
  });

  for (const ship of affectedShips) {
    const result = { type: 'eliminated' as const, disabledTurns: 0 };

    events.push({
      type: 'nukeDetonation',
      shipId: ship.id,
      hex,
      dieRoll: 0,
      damageType: result.type,
      disabledTurns: 0,
      ordnanceId: ord.id,
    });

    engineEvents?.push({
      type: 'ordnanceDetonated',
      ordnanceId: ord.id,
      ordnanceType: 'nuke',
      hex,
      targetShipId: ship.id,
      roll: 0,
      damageType: result.type,
      disabledTurns: 0,
    });

    applyDamage(ship, result, 'nuke', ord.id);

    if (ship.lifecycle === 'destroyed') {
      engineEvents?.push(shipDestroyedEvent(ship, 'nuke'));
    }
  }

  for (const other of state.ordnance) {
    if (
      other.id !== ord.id &&
      other.lifecycle !== 'destroyed' &&
      hexEqual(other.position, hex)
    ) {
      other.lifecycle = 'destroyed';
      pushDestroyedOrdnance(other.id, 'nuke', engineEvents);
    }
  }

  if (!hasOrdnanceDetonationEvent(ord.id, engineEvents)) {
    engineEvents?.push({
      type: 'ordnanceDetonated',
      ordnanceId: ord.id,
      ordnanceType: 'nuke',
      hex,
      roll: 0,
      damageType: 'none',
      disabledTurns: 0,
    });
  }

  pushDestroyedOrdnance(ord.id, 'nuke', engineEvents);
};

const resolveOrdnancePathDetonation = (
  ord: Ordnance,
  state: GameState,
  shipPathsById: ReadonlyMap<string, { q: number; r: number }[]>,
  movedOrdnancePathsById: ReadonlyMap<string, { q: number; r: number }[]>,
  finalPath: { q: number; r: number }[],
  events: MovementEvent[],
  map: SolarSystemMap,
  rng: () => number,
  engineEvents?: EngineEvent[],
): { q: number; r: number } | null => {
  const start = finalPath[0];
  const end = finalPath[finalPath.length - 1];
  const definiteKeys = new Set(
    analyzeHexLine(start, end).definite.map((coord) => hexKey(coord)),
  );
  const sourceShipProtectedThisTurn =
    ord.sourceShipId !== null && ord.turnsRemaining === ORDNANCE_LIFETIME - 1;

  for (let i = 0; i < finalPath.length; i++) {
    const pathHex = finalPath[i];
    const isStartHex = i === 0;
    const isDestination = i === finalPath.length - 1;
    const key = hexKey(pathHex);
    const mapHex = map.hexes.get(key);

    // 1. Check ships and other ordnance before static terrain/bases/bodies so
    // ships orbiting a planet (on a gravity-ring base hex) or flying in front
    // of a planet are hit properly.
    const contactedShips = state.ships.filter((ship) => {
      if (ship.lifecycle === 'destroyed') return false;
      if (sourceShipProtectedThisTurn && ship.id === ord.sourceShipId) {
        return false;
      }
      if (ship.lifecycle === 'landed' && ord.type !== 'nuke') {
        return false;
      }
      if (isStartHex && ship.owner === ord.owner) {
        // Stationary friendly ordnance (velocity 0) still detonates if a
        // friendly ship enters its hex this turn.
        return (
          finalPath.length === 1 &&
          shipOccupiesHexForOrdnance(ship, pathHex, shipPathsById, true)
        );
      }
      return shipOccupiesHexForOrdnance(ship, pathHex, shipPathsById, false);
    });

    const contactedOrdnance = state.ordnance.filter((other) => {
      if (other.id === ord.id || other.lifecycle === 'destroyed') {
        return false;
      }
      if (isStartHex && other.owner === ord.owner) {
        return false;
      }
      const otherPath = movedOrdnancePathsById.get(other.id);
      if (otherPath) {
        return otherPath.some(
          (coord, j) =>
            !(j === 0 && other.owner === ord.owner) && hexEqual(coord, pathHex),
        );
      }
      return hexEqual(other.position, pathHex);
    });

    if (contactedShips.length > 0 || contactedOrdnance.length > 0) {
      if (ord.type === 'nuke') {
        devastateNukeHex(
          ord,
          pathHex,
          state,
          shipPathsById,
          events,
          map,
          engineEvents,
        );
        return pathHex;
      }

      if (
        resolveOrdnanceContactAtHex(
          ord,
          contactedShips,
          contactedOrdnance,
          pathHex,
          events,
          rng,
          engineEvents,
        )
      ) {
        return pathHex;
      }
    }

    // 2. Skip static terrain/base/body collisions at i === 0 so launching from
    // an orbital base / gravity hex or asteroid hex does not self-destruct or
    // nuke your own base.
    if (isStartHex) {
      continue;
    }

    // 3. Body collision (unbiased definite hexes + destination check).
    if (mapHex?.body && (definiteKeys.has(key) || isDestination)) {
      if (ord.type === 'nuke') {
        const entryHex = finalPath[i - 1];
        devastateNukeHex(
          ord,
          entryHex,
          state,
          shipPathsById,
          events,
          map,
          engineEvents,
        );
        return entryHex;
      }

      pushDestroyedOrdnance(ord.id, 'bodyCollision', engineEvents);
      return pathHex;
    }

    // 4. Asteroid collision.
    if (isAsteroidHex(state, map, pathHex)) {
      if (ord.type === 'nuke') {
        devastateNukeHex(
          ord,
          pathHex,
          state,
          shipPathsById,
          events,
          map,
          engineEvents,
        );
        return pathHex;
      }

      pushDestroyedOrdnance(ord.id, 'asteroidCollision', engineEvents);
      return pathHex;
    }

    // 5. Planetary base detonation: only nukes devastate bases on entry;
    // orbital torpedoes and mines fly over ground bases on gravity-ring hexes.
    if (
      ord.type === 'nuke' &&
      mapHex?.base &&
      !state.destroyedBases.includes(key)
    ) {
      devastateNukeHex(
        ord,
        pathHex,
        state,
        shipPathsById,
        events,
        map,
        engineEvents,
      );
      return pathHex;
    }
  }

  return null;
};

const truncatePathAtHex = (
  path: { q: number; r: number }[],
  hex: { q: number; r: number },
): { q: number; r: number }[] => {
  const index = path.findIndex((coord) => hexEqual(coord, hex));

  return index >= 0 ? path.slice(0, index + 1) : path;
};

// Move all ordnance, then check for detonations
// against ships and other ordnance.
export const moveOrdnance = (
  state: GameState,
  movingPlayerId: PlayerId,
  map: SolarSystemMap,
  shipMovements: ShipMovement[],
  ordnanceMovements: OrdnanceMovement[],
  events: MovementEvent[],
  rng: () => number,
  engineEvents?: EngineEvent[],
): void => {
  const shipPathsById = new Map(
    shipMovements.map((movement) => [movement.shipId, movement.path] as const),
  );

  for (const ord of state.ordnance) {
    if (ord.lifecycle === 'destroyed' || ord.owner === movingPlayerId) {
      continue;
    }

    const contactedShips = state.ships.filter(
      (ship) =>
        ship.lifecycle !== 'destroyed' &&
        shipOccupiesHexForOrdnance(ship, ord.position, shipPathsById, true) &&
        (ship.lifecycle !== 'landed' || ord.type === 'nuke'),
    );

    if (contactedShips.length === 0) {
      continue;
    }

    let detonated = false;
    if (ord.type === 'nuke') {
      devastateNukeHex(
        ord,
        ord.position,
        state,
        shipPathsById,
        events,
        map,
        engineEvents,
        { includeMovingEntryShips: true },
      );
      detonated = true;
    } else {
      detonated = resolveOrdnanceContactAtHex(
        ord,
        contactedShips,
        [],
        ord.position,
        events,
        rng,
        engineEvents,
      );
    }

    if (detonated) {
      ordnanceMovements.push({
        ordnanceId: ord.id,
        owner: ord.owner,
        ordnanceType: ord.type,
        from: { ...ord.position },
        to: { ...ord.position },
        path: [{ ...ord.position }],
        detonated: true,
      });
      ord.lifecycle = 'destroyed';
    }
  }

  // Move all of the active player's ordnance simultaneously first so earlier
  // ordnance in the array does not falsely rear-end later friendly ordnance at
  // its unmoved pre-movement position.
  const movedOrdnance: Array<{
    ord: Ordnance;
    from: { q: number; r: number };
    finalDest: { q: number; r: number };
    finalPath: { q: number; r: number }[];
  }> = [];

  for (const ord of state.ordnance) {
    if (ord.lifecycle === 'destroyed' || ord.owner !== movingPlayerId) continue;

    const from = { ...ord.position };
    const dest = hexAdd(ord.position, ord.velocity);
    const finalDest = applyPendingGravityEffects(
      dest,
      ord.pendingGravityEffects,
    );

    const finalPath = hexLineDraw(from, finalDest);

    ord.position = finalDest;
    ord.velocity = hexSubtract(finalDest, from);
    ord.pendingGravityEffects = collectEnteredGravityEffects(finalPath, map);
    ord.turnsRemaining--;
    engineEvents?.push({
      type: 'ordnanceMoved',
      ordnanceId: ord.id,
      position: { ...ord.position },
      velocity: { ...ord.velocity },
      turnsRemaining: ord.turnsRemaining,
      pendingGravityEffects: ord.pendingGravityEffects.map((effect) => ({
        ...effect,
        hex: { ...effect.hex },
      })),
    });

    movedOrdnance.push({ ord, from, finalDest, finalPath });
  }

  const movedOrdnancePathsById = new Map(
    movedOrdnance.map(({ ord, finalPath }) => [ord.id, finalPath] as const),
  );

  for (const { ord, from, finalDest, finalPath } of movedOrdnance) {
    if (ord.lifecycle === 'destroyed') {
      ordnanceMovements.push({
        ordnanceId: ord.id,
        owner: ord.owner,
        ordnanceType: ord.type,
        from,
        to: finalDest,
        path: finalPath,
        detonated: true,
      });
      continue;
    }

    const detonationHex = resolveOrdnancePathDetonation(
      ord,
      state,
      shipPathsById,
      movedOrdnancePathsById,
      finalPath,
      events,
      map,
      rng,
      engineEvents,
    );

    const detonated = detonationHex !== null;
    const movementPath = detonationHex
      ? truncatePathAtHex(finalPath, detonationHex)
      : finalPath;
    const movementTo = detonationHex ?? finalDest;

    ordnanceMovements.push({
      ordnanceId: ord.id,
      owner: ord.owner,
      ordnanceType: ord.type,
      from,
      to: movementTo,
      path: movementPath,
      detonated,
    });

    if (detonated) {
      ord.position = movementTo;
      ord.lifecycle = 'destroyed';
      continue;
    }

    if (ord.turnsRemaining <= 0) {
      ord.lifecycle = 'destroyed';
      engineEvents?.push({
        type: 'ordnanceExpired',
        ordnanceId: ord.id,
      });
      continue;
    }

    const oobMargin = 2;
    const { minQ, maxQ, minR, maxR } = map.bounds;
    const p = ord.position;
    if (
      p.q < minQ - oobMargin ||
      p.q > maxQ + oobMargin ||
      p.r < minR - oobMargin ||
      p.r > maxR + oobMargin
    ) {
      ord.lifecycle = 'destroyed';
      engineEvents?.push({
        type: 'ordnanceExpired',
        ordnanceId: ord.id,
      });
    }
  }

  state.ordnance = state.ordnance.filter((o) => o.lifecycle !== 'destroyed');
};

// Queue asteroid hazards so they resolve during
// combat.
export const queueAsteroidHazards = (
  ship: Ship,
  path: { q: number; r: number }[],
  velocity: { dq: number; dr: number },
  state: GameState,
  map: SolarSystemMap,
): void => {
  const speed = hexVecLength(velocity);

  if (speed <= 1) return;

  if (path.length < 2) return;

  const line = analyzeHexLine(path[0], path[path.length - 1]);

  const queuedBoundaryPairs = new Set<string>();

  for (let i = 1; i < line.definite.length; i++) {
    if (!isAsteroidHex(state, map, line.definite[i])) {
      continue;
    }

    state.pendingAsteroidHazards.push({
      shipId: ship.id,
      hex: { ...line.definite[i] },
    });
  }

  for (const [first, second] of line.ambiguousPairs) {
    if (
      !isAsteroidHex(state, map, first) ||
      !isAsteroidHex(state, map, second)
    ) {
      continue;
    }

    const firstKey = hexKey(first);
    const secondKey = hexKey(second);
    const pairKey =
      firstKey < secondKey
        ? `${firstKey}|${secondKey}`
        : `${secondKey}|${firstKey}`;

    if (queuedBoundaryPairs.has(pairKey)) continue;

    queuedBoundaryPairs.add(pairKey);

    state.pendingAsteroidHazards.push({
      shipId: ship.id,
      hex: { ...first },
    });
  }
};

// Resolve pending asteroid collision damage.
export const resolvePendingAsteroidHazards = (
  state: GameState,
  playerId: PlayerId,
  rng: () => number,
): CombatResult[] => {
  const results: CombatResult[] = [];
  const remaining: typeof state.pendingAsteroidHazards = [];

  for (const hazard of state.pendingAsteroidHazards) {
    const ship = state.ships.find((s) => s.id === hazard.shipId);

    if (!ship || ship.owner !== playerId) {
      remaining.push(hazard);
      continue;
    }

    if (ship.lifecycle === 'destroyed') {
      continue;
    }

    const dieRoll = rollD6(rng);
    const result = lookupOtherDamage(dieRoll, 'asteroid');

    applyDamage(ship, result, 'asteroid');

    results.push({
      attackerIds: [],
      targetId: ship.id,
      targetType: 'ship',
      attackType: 'asteroidHazard',
      odds: '-',
      attackStrength: 0,
      defendStrength: 0,
      rangeMod: 0,
      velocityMod: 0,
      dieRoll,
      modifiedRoll: dieRoll,
      damageType: result.type,
      disabledTurns: result.disabledTurns,
      counterattack: null,
    });
  }

  state.pendingAsteroidHazards = remaining;

  return results;
};
