import type { HexCoord } from '../../shared/hex';
import type { OrdnanceLaunch } from '../../shared/types/domain';
import type { Signal } from '../reactive';
import { signal } from '../reactive';
import type { CombatTargetPlan } from './combat';

type CombatTargetType = 'ship' | 'ordnance' | null;

interface PlanningSelectionState {
  selectedShipId: string | null;
  // Multi-ship group for fleet steering. Empty in single-select mode;
  // `selectedShipId` is the most recently added member (the primary).
  selectedShipIds: Set<string>;
  hoverHex: HexCoord | null;
  lastSelectedHex: string | null;
}

interface AstrogationPlanningState {
  burns: Map<string, number | null>;
  overloads: Map<string, number | null>;
  landingShips: Set<string>;
  weakGravityChoices: Map<string, Record<string, boolean>>;
  acknowledgedShips: Set<string>;
}

interface OrdnancePlanningState {
  torpedoAccel: number | null;
  torpedoAccelSteps: 1 | 2 | null;
  queuedOrdnanceLaunches: OrdnanceLaunch[];
  acknowledgedOrdnanceShips: Set<string>;
}

interface CombatPlanningState {
  combatTargetId: string | null;
  combatTargetType: CombatTargetType;
  combatAttackerIds: string[];
  combatAttackStrength: number | null;
}

const createSelectionState = (): PlanningSelectionState => ({
  selectedShipId: null,
  selectedShipIds: new Set(),
  hoverHex: null,
  lastSelectedHex: null,
});

const createAstrogationPlanningState = (): AstrogationPlanningState => ({
  burns: new Map(),
  overloads: new Map(),
  landingShips: new Set(),
  weakGravityChoices: new Map(),
  acknowledgedShips: new Set(),
});

const createOrdnancePlanningState = (): OrdnancePlanningState => ({
  torpedoAccel: null,
  torpedoAccelSteps: null,
  queuedOrdnanceLaunches: [],
  acknowledgedOrdnanceShips: new Set(),
});

const createCombatPlanningState = (): CombatPlanningState => ({
  combatTargetId: null,
  combatTargetType: null,
  combatAttackerIds: [],
  combatAttackStrength: null,
});

export interface PlanningState {
  readonly revisionSignal?: Signal<number>;
  selectedShipId: string | null;

  // Fleet-steer group. Members steer together toward a clicked hex.
  // Optional in the type so the many literal test snapshots need not
  // declare it; the live store always initialises it to an empty set.
  selectedShipIds?: Set<string>;

  // shipId -> burn direction (or null for no burn)
  burns: Map<string, number | null>;

  // shipId -> overload direction (warships only, 2 fuel total)
  overloads: Map<string, number | null>;

  // ships that are attempting to land from orbit
  landingShips: Set<string>;

  // shipId -> { hexKey: true to ignore }
  weakGravityChoices: Map<string, Record<string, boolean>>;

  // direction for torpedo launch boost
  torpedoAccel: number | null;
  torpedoAccelSteps: 1 | 2 | null;

  // enemy ship targeted for combat
  combatTargetId: string | null;
  combatTargetType: CombatTargetType;
  combatAttackerIds: string[];
  combatAttackStrength: number | null;

  // ships explicitly acknowledged during astrogation (burn set or skipped)
  acknowledgedShips: Set<string>;

  // ordnance launches queued during ordnance phase (batch submit)
  queuedOrdnanceLaunches: OrdnanceLaunch[];

  // ships acknowledged during ordnance phase (launched or skipped)
  acknowledgedOrdnanceShips: Set<string>;

  // current hex being hovered by mouse
  hoverHex: HexCoord | null;

  // hexKey of last ship-selection click, for cycling stacked ships
  lastSelectedHex: string | null;
}

export type ShipSelectionView = Pick<
  PlanningState,
  'selectedShipId' | 'selectedShipIds' | 'lastSelectedHex'
>;

export type PlanningSelectionView = ShipSelectionView &
  Pick<PlanningState, 'hoverHex'>;

export type AstrogationPlanningView = Pick<
  PlanningState,
  | 'burns'
  | 'overloads'
  | 'landingShips'
  | 'weakGravityChoices'
  | 'acknowledgedShips'
>;

export type OrdnancePlanningView = Pick<
  PlanningState,
  | 'torpedoAccel'
  | 'torpedoAccelSteps'
  | 'queuedOrdnanceLaunches'
  | 'acknowledgedOrdnanceShips'
>;

export type CombatPlanningView = Pick<
  PlanningState,
  | 'combatTargetId'
  | 'combatTargetType'
  | 'combatAttackerIds'
  | 'combatAttackStrength'
>;

export type AstrogationPlanningSnapshot = ShipSelectionView &
  AstrogationPlanningView;
export type OrdnancePlanningSnapshot = ShipSelectionView &
  Pick<OrdnancePlanningView, 'torpedoAccel' | 'torpedoAccelSteps'>;
export type CombatPlanningSnapshot = Pick<ShipSelectionView, 'selectedShipId'> &
  CombatPlanningView;
export type HudPlanningSnapshot = Pick<
  ShipSelectionView,
  'selectedShipId' | 'selectedShipIds'
> &
  AstrogationPlanningView &
  Pick<
    OrdnancePlanningView,
    'torpedoAccelSteps' | 'queuedOrdnanceLaunches' | 'acknowledgedOrdnanceShips'
  > &
  Pick<CombatPlanningView, 'combatTargetId' | 'combatTargetType'> &
  Partial<
    Pick<CombatPlanningView, 'combatAttackerIds' | 'combatAttackStrength'>
  >;
export type KeyboardPlanningSnapshot = Pick<
  ShipSelectionView,
  'selectedShipId'
> &
  Pick<
    AstrogationPlanningView,
    'acknowledgedShips' | 'burns' | 'overloads' | 'weakGravityChoices'
  > &
  Pick<
    OrdnancePlanningView,
    'torpedoAccel' | 'torpedoAccelSteps' | 'acknowledgedOrdnanceShips'
  > &
  Pick<CombatPlanningView, 'combatTargetId'>;
export type InteractivePlanningSnapshot = PlanningSelectionView &
  AstrogationPlanningView &
  OrdnancePlanningView &
  CombatPlanningView;

export type PlanningPhase = 'astrogation' | 'ordnance' | 'combat';

export interface PlanningStore extends PlanningState {
  readonly revisionSignal: Signal<number>;
  setSelectedShipId: (shipId: string | null) => void;
  selectShip: (shipId: string, lastSelectedHex?: string | null) => void;
  // Fleet group operations.
  selectShips: (shipIds: string[]) => void;
  toggleShipsInSelection: (shipIds: string[]) => void;
  clearSelection: () => void;
  clearShipPlanning: (shipId: string) => void;
  enterPhase: (phase: PlanningPhase, selectedShipId?: string | null) => void;
  resetAstrogationPlanning: () => void;
  setShipBurn: (
    shipId: string,
    burn: number | null,
    clearOverload?: boolean,
    syntheticLanding?: boolean,
  ) => void;
  setShipOverload: (shipId: string, direction: number | null) => void;
  setShipLanding: (shipId: string, landing: boolean) => void;
  setShipWeakGravityChoices: (
    shipId: string,
    choices: Record<string, boolean>,
  ) => void;
  applyCombatPlanUpdate: (
    plan: CombatTargetPlan,
    selectedShipId?: string,
  ) => void;
  clearCombatSelectionState: () => void;
  resetCombatPlanning: () => void;
  setCombatAttackStrength: (strength: number | null) => void;
  setTorpedoAcceleration: (
    direction: number | null,
    steps: 1 | 2 | null,
  ) => void;
  clearTorpedoAcceleration: () => void;
  acknowledgeShip: (shipId: string) => void;
  queueOrdnanceLaunch: (launch: OrdnanceLaunch) => void;
  acknowledgeOrdnanceShip: (shipId: string) => void;
  takeQueuedOrdnanceLaunches: () => OrdnanceLaunch[];
  resetOrdnancePlanning: () => void;
  setHoverHex: (hex: HexCoord | null) => void;
}

export type PlanningSelectionStore = PlanningSelectionView &
  Pick<
    PlanningStore,
    | 'setSelectedShipId'
    | 'selectShip'
    | 'selectShips'
    | 'toggleShipsInSelection'
    | 'clearSelection'
    | 'setHoverHex'
  >;

export type AstrogationPlanningStore = AstrogationPlanningView &
  Pick<
    PlanningStore,
    | 'enterPhase'
    | 'clearShipPlanning'
    | 'resetAstrogationPlanning'
    | 'setShipBurn'
    | 'setShipOverload'
    | 'setShipLanding'
    | 'setShipWeakGravityChoices'
    | 'acknowledgeShip'
  >;

export type OrdnancePlanningStore = OrdnancePlanningView &
  Pick<
    PlanningStore,
    | 'enterPhase'
    | 'setTorpedoAcceleration'
    | 'clearTorpedoAcceleration'
    | 'queueOrdnanceLaunch'
    | 'acknowledgeOrdnanceShip'
    | 'takeQueuedOrdnanceLaunches'
    | 'resetOrdnancePlanning'
  >;

export type CombatPlanningStore = CombatPlanningView &
  Pick<
    PlanningStore,
    | 'enterPhase'
    | 'applyCombatPlanUpdate'
    | 'clearCombatSelectionState'
    | 'resetCombatPlanning'
    | 'setCombatAttackStrength'
  >;

export const createPlanningStore = (): PlanningStore => {
  const revisionSignal = signal(0);
  const syntheticLandingBurns = new Set<string>();

  const notifyPlanningChanged = (): void => {
    revisionSignal.update((n) => n + 1);
  };

  const planningStore: PlanningStore = {
    revisionSignal,
    ...createSelectionState(),
    ...createAstrogationPlanningState(),
    ...createOrdnancePlanningState(),
    ...createCombatPlanningState(),
    setSelectedShipId: (shipId: string | null): void => {
      if (
        planningStore.selectedShipId === shipId &&
        (planningStore.selectedShipIds?.size ?? 0) === 0
      ) {
        return;
      }
      planningStore.selectedShipId = shipId;
      planningStore.selectedShipIds?.clear();
      notifyPlanningChanged();
    },
    selectShip: (shipId: string, lastSelectedHex?: string | null): void => {
      planningStore.selectedShipId = shipId;
      // A plain single select collapses any active fleet group.
      planningStore.selectedShipIds?.clear();

      if (lastSelectedHex !== undefined) {
        planningStore.lastSelectedHex = lastSelectedHex;
      }
      notifyPlanningChanged();
    },
    selectShips: (shipIds: string[]): void => {
      planningStore.selectedShipIds = new Set(shipIds);
      planningStore.selectedShipId =
        shipIds.length > 0 ? shipIds[shipIds.length - 1] : null;
      notifyPlanningChanged();
    },
    toggleShipsInSelection: (shipIds: string[]): void => {
      // Shift-clicking empty space has no fleet members to toggle. Keep a
      // normal single selection in single-select mode instead of silently
      // turning it into a one-member fleet group.
      if (shipIds.length === 0) {
        return;
      }

      const group = planningStore.selectedShipIds ?? new Set<string>();

      // Seed the group with the current single selection so shift-clicking
      // a second ship while one is selected yields a two-ship group.
      if (group.size === 0 && planningStore.selectedShipId) {
        group.add(planningStore.selectedShipId);
      }

      // Toggle the whole clicked hex as a unit: if every ship there is
      // already grouped, remove them all; otherwise add them all.
      const allPresent =
        shipIds.length > 0 && shipIds.every((id) => group.has(id));

      for (const id of shipIds) {
        if (allPresent) {
          group.delete(id);
        } else {
          group.add(id);
        }
      }

      planningStore.selectedShipIds = group;

      if (!allPresent && shipIds.length > 0) {
        planningStore.selectedShipId = shipIds[shipIds.length - 1];
      } else if (group.size > 0) {
        const primary = planningStore.selectedShipId;
        if (!primary || !group.has(primary)) {
          planningStore.selectedShipId = [...group][group.size - 1];
        }
      } else {
        planningStore.selectedShipId = null;
      }
      notifyPlanningChanged();
    },
    clearSelection: (): void => {
      planningStore.selectedShipId = null;
      planningStore.selectedShipIds?.clear();
      planningStore.lastSelectedHex = null;
      notifyPlanningChanged();
    },
    clearShipPlanning: (shipId: string): void => {
      planningStore.burns.delete(shipId);
      syntheticLandingBurns.delete(shipId);
      planningStore.overloads.delete(shipId);
      planningStore.landingShips.delete(shipId);
      planningStore.weakGravityChoices.delete(shipId);
      notifyPlanningChanged();
    },
    enterPhase: (
      phase: PlanningPhase,
      selectedShipId: string | null = null,
    ): void => {
      planningStore.selectedShipId = selectedShipId;
      planningStore.selectedShipIds?.clear();
      resetAstrogationState();
      resetOrdnanceState();
      resetCombatState();

      switch (phase) {
        case 'astrogation':
          planningStore.lastSelectedHex = null;
          break;
        case 'ordnance':
        case 'combat':
          break;
        default: {
          const _exhaustive: never = phase;
          void _exhaustive;
        }
      }

      notifyPlanningChanged();
    },
    resetAstrogationPlanning: (): void => {
      planningStore.enterPhase('astrogation', null);
    },
    setShipBurn: (
      shipId: string,
      burn: number | null,
      clearOverload = false,
      syntheticLanding = false,
    ): void => {
      planningStore.burns.set(shipId, burn);
      if (syntheticLanding) {
        syntheticLandingBurns.add(shipId);
      } else {
        syntheticLandingBurns.delete(shipId);
      }

      if (clearOverload) {
        planningStore.overloads.delete(shipId);
      }
      notifyPlanningChanged();
    },
    setShipOverload: (shipId: string, direction: number | null): void => {
      planningStore.overloads.set(shipId, direction);
      notifyPlanningChanged();
    },
    setShipLanding: (shipId: string, landing: boolean): void => {
      if (landing) {
        planningStore.landingShips.add(shipId);
      } else {
        planningStore.landingShips.delete(shipId);
        if (syntheticLandingBurns.has(shipId)) {
          syntheticLandingBurns.delete(shipId);
          planningStore.burns.delete(shipId);
        }
      }
      notifyPlanningChanged();
    },
    setShipWeakGravityChoices: (
      shipId: string,
      choices: Record<string, boolean>,
    ): void => {
      planningStore.weakGravityChoices.set(shipId, choices);
      notifyPlanningChanged();
    },
    applyCombatPlanUpdate: (
      plan: CombatTargetPlan,
      selectedShipId?: string,
    ): void => {
      planningStore.combatTargetId = plan.combatTargetId;
      planningStore.combatTargetType = plan.combatTargetType;
      planningStore.combatAttackerIds = [...plan.combatAttackerIds];
      planningStore.combatAttackStrength = plan.combatAttackStrength;

      if (selectedShipId !== undefined) {
        planningStore.selectedShipId = selectedShipId;
      }
      notifyPlanningChanged();
    },
    clearCombatSelectionState: (): void => {
      planningStore.combatTargetId = null;
      planningStore.combatTargetType = null;
      planningStore.combatAttackerIds = [];
      planningStore.combatAttackStrength = null;
      notifyPlanningChanged();
    },
    resetCombatPlanning: (): void => {
      resetCombatState();
      notifyPlanningChanged();
    },
    setCombatAttackStrength: (strength: number | null): void => {
      planningStore.combatAttackStrength = strength;
      notifyPlanningChanged();
    },
    setTorpedoAcceleration: (
      direction: number | null,
      steps: 1 | 2 | null,
    ): void => {
      planningStore.torpedoAccel = direction;
      planningStore.torpedoAccelSteps = steps;
      notifyPlanningChanged();
    },
    clearTorpedoAcceleration: (): void => {
      planningStore.torpedoAccel = null;
      planningStore.torpedoAccelSteps = null;
      notifyPlanningChanged();
    },
    acknowledgeShip: (shipId: string): void => {
      planningStore.acknowledgedShips.add(shipId);
      notifyPlanningChanged();
    },
    queueOrdnanceLaunch: (launch: OrdnanceLaunch): void => {
      planningStore.queuedOrdnanceLaunches.push(launch);
      notifyPlanningChanged();
    },
    acknowledgeOrdnanceShip: (shipId: string): void => {
      planningStore.acknowledgedOrdnanceShips.add(shipId);
      notifyPlanningChanged();
    },
    takeQueuedOrdnanceLaunches: (): OrdnanceLaunch[] => {
      const launches = [...planningStore.queuedOrdnanceLaunches];
      planningStore.queuedOrdnanceLaunches = [];
      notifyPlanningChanged();
      return launches;
    },
    resetOrdnancePlanning: (): void => {
      resetOrdnanceState();
      notifyPlanningChanged();
    },
    setHoverHex: (hex: HexCoord | null): void => {
      planningStore.hoverHex = hex;
    },
  };

  function resetAstrogationState(): void {
    syntheticLandingBurns.clear();
    Object.assign(planningStore, createAstrogationPlanningState());
  }

  function resetOrdnanceState(): void {
    Object.assign(planningStore, createOrdnancePlanningState());
  }

  function resetCombatState(): void {
    Object.assign(planningStore, createCombatPlanningState());
  }

  return planningStore;
};
