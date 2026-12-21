import {
  isBaseCarrierType,
  isUnlimited,
  isWarshipType,
  ORDNANCE_MASS,
  SHIP_STATS,
  type ShipType,
} from '../constants';
import { deriveCapabilities } from '../scenario-capabilities';
import type {
  FleetPurchase,
  FleetPurchaseOption,
  GameState,
  PlayerId,
  PurchasableShipType,
} from '../types';
import { sumBy } from '../util';
import { AI_CONFIG, type AIDifficulty } from './config';

const DEFAULT_FLEET_PURCHASES = (Object.keys(SHIP_STATS) as ShipType[]).filter(
  (type): type is PurchasableShipType => type !== 'orbitalBase',
);

const COMBAT_FLEET_PRIORITIES: Record<
  AIDifficulty,
  readonly PurchasableShipType[]
> = {
  easy: ['corvette', 'corsair', 'frigate', 'packet', 'transport'],
  normal: ['frigate', 'corsair', 'corvette', 'packet', 'transport'],
  hard: [
    'frigate',
    'corsair',
    'corvette',
    'packet',
    'transport',
    'dreadnaught',
    'torch',
  ],
};

const OBJECTIVE_FLEET_PRIORITIES: Record<
  AIDifficulty,
  readonly PurchasableShipType[]
> = {
  easy: ['packet', 'corvette', 'transport', 'tanker'],
  normal: ['packet', 'corsair', 'corvette', 'transport', 'tanker', 'frigate'],
  hard: ['corsair', 'packet', 'frigate', 'transport', 'tanker', 'corvette'],
};

const usesObjectiveFleet = (state: GameState, playerId: PlayerId): boolean => {
  const player = state.players[playerId];

  const caps = deriveCapabilities(state.scenarioRules);
  return (
    !!player.targetBody ||
    caps.targetWinRequiresPassengers ||
    caps.isCheckpointRace
  );
};

const availablePurchaseShipTypes = (
  remainingPurchases: readonly FleetPurchaseOption[],
): PurchasableShipType[] =>
  remainingPurchases.filter(
    (purchase): purchase is PurchasableShipType =>
      purchase !== 'orbitalBaseCargo',
  );

const scoreCombatFleetPlan = (
  purchases: FleetPurchase[],
  difficulty: AIDifficulty,
  wantsTanker: boolean,
): number => {
  const shipTypes = purchases
    .filter(
      (purchase): purchase is Extract<FleetPurchase, { kind: 'ship' }> =>
        purchase.kind === 'ship',
    )
    .map((purchase) => purchase.shipType);

  const ships = shipTypes.map((shipType) => SHIP_STATS[shipType]);
  // Exclude unarmed defensive-only hulls (transports, tankers, liners) from
  // combat strength and warship hull counts so the optimizer never buys
  // unarmed civilian ships as cheap line warships.
  const combatShips = ships.filter((stats) => !stats.defensiveOnly);
  const totalCombat = sumBy(combatShips, (stats) => stats.combat);
  const totalCargo = sumBy(combatShips, (stats) => stats.cargo);
  const totalFuel = sumBy(combatShips, (stats) =>
    isUnlimited(stats.fuel) ? 45 : stats.fuel,
  );
  const combatHullCount = combatShips.length;
  const overloadCount = sumBy(combatShips, (stats) =>
    stats.canOverload ? 1 : 0,
  );
  const torpedoCapableHullCount = sumBy(combatShips, (stats) =>
    stats.canLaunchTorpedoes && stats.cargo >= ORDNANCE_MASS.torpedo ? 1 : 0,
  );
  const dreadnaughtCount = shipTypes.filter(
    (type) => type === 'dreadnaught',
  ).length;
  const frigateCount = shipTypes.filter((type) => type === 'frigate').length;
  const corsairCount = shipTypes.filter((type) => type === 'corsair').length;
  const corvetteCount = shipTypes.filter((type) => type === 'corvette').length;
  const torchCount = shipTypes.filter((type) => type === 'torch').length;
  const tankerCount = shipTypes.filter((type) => type === 'tanker').length;
  const civilianNonTankerCount = shipTypes.filter(
    (type) => SHIP_STATS[type].defensiveOnly && type !== 'tanker',
  ).length;

  let score =
    totalCombat * 24 +
    combatHullCount * (difficulty === 'hard' ? 44 : 30) +
    totalCargo * 0.4 +
    totalFuel * 0.3 +
    overloadCount * 12 +
    torpedoCapableHullCount * (difficulty === 'hard' ? 60 : 70);

  // Penalize unarmed civilian hulls bought without an orbital base.
  if (civilianNonTankerCount > 0) {
    score -= civilianNonTankerCount * 180;
  }

  // A single fleet tanker adds modest logistics endurance when paired with
  // fuel-limited warships; extra tankers waste credits.
  if (tankerCount > 0) {
    score += wantsTanker && combatHullCount >= 3 ? 25 : -120;
    if (tankerCount > 1) {
      score -= (tankerCount - 1) * 160;
    }
  }

  // Value capital-ship capabilities that raw stat sums under-rate:
  // Dreadnaughts keep firing 15 combat while disabled (operatesWhileDisabled);
  // Torch ships have unlimited fuel for deep-system pursuit and never stall.
  // Require enough escort hulls so the fleet isn't a lone capital ship.
  if (dreadnaughtCount === 1 && combatHullCount >= 6) {
    score += difficulty === 'hard' ? 820 : 120;
  } else if (dreadnaughtCount > 0 && combatHullCount <= 4) {
    score -= 160;
  }

  if (torchCount === 1 && combatHullCount >= 5) {
    score += difficulty === 'hard' ? 320 : 560;
  } else if (torchCount > 0 && combatHullCount <= 2) {
    score -= 120;
  }

  if (combatHullCount < 5) {
    score -= (5 - combatHullCount) * 75;
  }

  if (combatHullCount > 9) {
    score -= (combatHullCount - 9) * 32;
  }

  if (
    (frigateCount > 0 || dreadnaughtCount > 0) &&
    corsairCount + corvetteCount > 0
  ) {
    score += 35;
  }

  if (frigateCount >= 2) {
    score += 30;
  }

  if (corsairCount >= 3) {
    score += 15;
  }

  if (corvetteCount >= 6) {
    score -= (corvetteCount - 5) * 14;
  }

  if (torpedoCapableHullCount === 0 && combatHullCount > 0) {
    score -= 180;
  }

  return score;
};

const buildOptimizedCombatFleetPurchases = (
  availableShipTypes: readonly PurchasableShipType[],
  difficulty: AIDifficulty,
  credits: number,
  wantsTanker: boolean,
  getMaxCountOverride?: (shipType: PurchasableShipType) => number,
): FleetPurchase[] => {
  const purchasableTypes = [...availableShipTypes].sort(
    (left, right) => SHIP_STATS[right].cost - SHIP_STATS[left].cost,
  );
  let bestPurchases: FleetPurchase[] = [];
  let bestScore = -Infinity;

  const cfg = AI_CONFIG[difficulty];
  const getMaxCount = (shipType: PurchasableShipType): number => {
    if (getMaxCountOverride) {
      return getMaxCountOverride(shipType);
    }

    switch (shipType) {
      case 'dreadnaught':
        return cfg.maxDreadnaughts;
      case 'torch':
        return cfg.maxTorches;
      default:
        return Math.floor(credits / SHIP_STATS[shipType].cost);
    }
  };

  const search = (
    index: number,
    remainingCredits: number,
    current: FleetPurchase[],
  ): void => {
    const currentScore = scoreCombatFleetPlan(current, difficulty, wantsTanker);

    if (
      currentScore > bestScore ||
      (currentScore === bestScore && current.length > bestPurchases.length)
    ) {
      bestScore = currentScore;
      bestPurchases = [...current];
    }

    if (index >= purchasableTypes.length) {
      return;
    }

    const shipType = purchasableTypes[index];
    const shipCost = SHIP_STATS[shipType].cost;
    const maxCount = Math.min(
      getMaxCount(shipType),
      Math.floor(remainingCredits / shipCost),
    );

    for (let count = maxCount; count >= 0; count--) {
      for (let i = 0; i < count; i++) {
        current.push({ kind: 'ship', shipType });
      }

      search(index + 1, remainingCredits - count * shipCost, current);

      current.length -= count;
    }
  };

  search(0, credits, []);
  return bestPurchases;
};

const getShipPurchaseCount = (
  purchases: FleetPurchase[],
  shipType: PurchasableShipType,
): number =>
  purchases.filter(
    (purchase) => purchase.kind === 'ship' && purchase.shipType === shipType,
  ).length;

const getFreeBaseCarrierSlots = (
  state: GameState,
  playerId: PlayerId,
  purchases: FleetPurchase[],
): number => {
  const existingSlots = state.ships.filter(
    (ship) =>
      ship.owner === playerId &&
      isBaseCarrierType(ship.type) &&
      ship.baseStatus !== 'carryingBase',
  ).length;
  const plannedCarriers = purchases.filter(
    (purchase) =>
      purchase.kind === 'ship' && isBaseCarrierType(purchase.shipType),
  ).length;
  const plannedBases = purchases.filter(
    (purchase) => purchase.kind === 'orbitalBaseCargo',
  ).length;

  return existingSlots + plannedCarriers - plannedBases;
};

export const buildAIFleetPurchases = (
  state: GameState,
  playerId: PlayerId,
  difficulty: AIDifficulty,
  availableFleetPurchases?: FleetPurchaseOption[],
): FleetPurchase[] => {
  const remainingPurchases =
    availableFleetPurchases ??
    deriveCapabilities(state.scenarioRules).availableFleetPurchases ??
    DEFAULT_FLEET_PURCHASES;
  const available = new Set(remainingPurchases);
  const purchases: FleetPurchase[] = [];
  let remainingCredits = state.players[playerId].credits ?? 0;
  const usesObjectives = usesObjectiveFleet(state, playerId);
  const availableShipTypes = availablePurchaseShipTypes(remainingPurchases);
  const homeBodies = new Set(state.players.map((player) => player.homeBody));
  const marsVenusFleetBattle =
    homeBodies.size === 2 && homeBodies.has('Mars') && homeBodies.has('Venus');
  const warshipOnlyCombatFleet =
    !usesObjectives &&
    marsVenusFleetBattle &&
    !available.has('orbitalBaseCargo') &&
    availableShipTypes.length > 0 &&
    availableShipTypes.every((shipType) => isWarshipType(shipType));

  const priorities = usesObjectives
    ? OBJECTIVE_FLEET_PRIORITIES[difficulty]
    : COMBAT_FLEET_PRIORITIES[difficulty];
  const wantsTanker = deriveCapabilities(state.scenarioRules).logisticsEnabled;
  const heavyCapitalFriendlyBattle = remainingCredits >= 600;
  // Easy uses its lighter priority-ordered doctrine instead of the full
  // combinatorial optimizer so Easy / Normal / Hard build distinct fleets.
  const shouldUseCombatOptimizer =
    difficulty !== 'easy' &&
    !usesObjectives &&
    (warshipOnlyCombatFleet ||
      remainingCredits >= 600 ||
      available.has('orbitalBaseCargo'));

  const cfg = AI_CONFIG[difficulty];
  const getMaxCount = (shipType: PurchasableShipType): number => {
    if (difficulty === 'easy' && !usesObjectives) {
      switch (shipType) {
        case 'dreadnaught':
        case 'torch':
          return 0;
        case 'corvette':
          return 4;
        case 'corsair':
          return 3;
        case 'frigate':
          return 2;
        case 'packet':
          return 3;
        case 'transport':
          return 2;
        case 'tanker':
          return wantsTanker ? 1 : 0;
        default:
          return 1;
      }
    }
    switch (shipType) {
      case 'dreadnaught':
        return heavyCapitalFriendlyBattle ? cfg.maxDreadnaughts : 0;
      case 'torch':
        return heavyCapitalFriendlyBattle ? cfg.maxTorches : 0;
      case 'tanker':
        return wantsTanker ? 1 : 0;
      case 'transport':
        return usesObjectives ? 1 : 0;
      default:
        return Number.POSITIVE_INFINITY;
    }
  };

  if (shouldUseCombatOptimizer) {
    return buildOptimizedCombatFleetPurchases(
      availableShipTypes,
      difficulty,
      remainingCredits,
      wantsTanker,
      (shipType) => {
        switch (shipType) {
          case 'corvette':
            return difficulty === 'normal'
              ? remainingCredits <= 450
                ? 3
                : 4
              : 12;
          case 'corsair':
            return difficulty === 'normal' ? 4 : 8;
          case 'frigate':
            // Normal caps frigates slightly tighter than Hard so mid-budget
            // battles (fleetAction) also differentiate Normal vs Hard builds.
            return difficulty === 'normal'
              ? remainingCredits >= 800
                ? 3
                : remainingCredits >= 500
                  ? 1
                  : 1
              : 6;
          case 'packet':
            return 0;
          default:
            return getMaxCount(shipType);
        }
      },
    );
  }

  const tryBuyShip = (shipType: PurchasableShipType): boolean => {
    if (!available.has(shipType)) return false;
    if (getShipPurchaseCount(purchases, shipType) >= getMaxCount(shipType)) {
      return false;
    }
    const cost = SHIP_STATS[shipType].cost;

    if (remainingCredits < cost) return false;

    purchases.push({ kind: 'ship', shipType });
    remainingCredits -= cost;
    return true;
  };

  const tryBuyOrbitalBase = (): boolean => {
    if (!available.has('orbitalBaseCargo')) return false;
    if (remainingCredits < SHIP_STATS.orbitalBase.cost) return false;
    if (getFreeBaseCarrierSlots(state, playerId, purchases) <= 0) return false;

    purchases.push({ kind: 'orbitalBaseCargo' });
    remainingCredits -= SHIP_STATS.orbitalBase.cost;
    return true;
  };

  if (cfg.allowsOrbitalBases && available.has('orbitalBaseCargo')) {
    const carrierType = available.has('transport')
      ? 'transport'
      : available.has('packet')
        ? 'packet'
        : null;

    if (
      carrierType != null &&
      getFreeBaseCarrierSlots(state, playerId, purchases) === 0 &&
      remainingCredits >=
        SHIP_STATS.orbitalBase.cost + SHIP_STATS[carrierType].cost
    ) {
      tryBuyShip(carrierType);
    }
    tryBuyOrbitalBase();
  }

  if (wantsTanker && available.has('tanker')) {
    const anchorType = priorities.find(
      (shipType) =>
        shipType !== 'tanker' &&
        shipType !== 'transport' &&
        available.has(shipType) &&
        remainingCredits >= SHIP_STATS[shipType].cost + SHIP_STATS.tanker.cost,
    );

    if (anchorType) {
      tryBuyShip(anchorType);
      tryBuyShip('tanker');
    }
  }

  for (const shipType of priorities) {
    while (tryBuyShip(shipType)) {
      if (
        difficulty !== 'easy' &&
        isBaseCarrierType(shipType) &&
        getFreeBaseCarrierSlots(state, playerId, purchases) > 0
      ) {
        tryBuyOrbitalBase();
      }
    }
  }

  return purchases;
};
