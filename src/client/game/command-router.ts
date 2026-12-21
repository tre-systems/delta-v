import { SHIP_STATS } from '../../shared/constants';
import {
  getOrderableShipsForPlayer,
  isOrderableShip,
} from '../../shared/engine/util';
import { hexKey } from '../../shared/hex';
import type {
  FleetPurchase,
  GameState,
  PlayerId,
} from '../../shared/types/domain';
import {
  isMuted,
  playCancel,
  playConfirm,
  playSelect,
  setMuted,
} from '../audio';
import {
  type AstrogationActionDeps,
  clearSelectedBurn,
  confirmOrders,
  setBurnDirection,
  skipShipBurn,
  steerFleet,
} from './astrogation-actions';
import {
  adjustCombatStrength,
  type CombatActionDeps,
  clearCombatSelection,
  confirmSingleAttack,
  cycleCombatAttacker,
  cycleCombatTarget,
  endCombatPhase,
  resetCombatStrengthToMax,
  sendSkipCombat,
} from './combat-actions';
import type { GameCommand } from './commands';
import type { LogisticsStore } from './logistics-store';
import {
  allOrdnanceShipsAcknowledged,
  confirmOrdnance,
  type OrdnanceActionDeps,
  queueOrdnanceLaunch,
  sendEmplaceBase,
  skipOrdnanceShip,
} from './ordnance-actions';
import type { ClientState } from './phase';
import type { PlanningStore } from './planning';
import type { GameTransport } from './transport';

// Canonical read-only session accessors for command dispatch.
// All reads go through getters backed by reactive session state to avoid
// stale snapshots and dual-path inconsistencies (backlog #26).
export interface CommandRouterSessionRead {
  getState: () => ClientState;
  getPlayerId: () => PlayerId;
  getGameState: () => GameState | null;
  getTransport: () => GameTransport | null;
  getLogisticsState: () => LogisticsStore | null;
  planningState: PlanningStore;
}

interface CommandRouterUI {
  log: { toggle: () => void };
}

interface CommandRouterRenderer {
  centerOnHex: (position: { q: number; r: number }) => void;
  camera: {
    pan: (dx: number, dy: number) => void;
    zoomAt: (x: number, y: number, factor: number) => void;
  };
}

export interface CommandRouterDeps {
  ctx: CommandRouterSessionRead;
  astrogationDeps: AstrogationActionDeps;
  combatDeps: CombatActionDeps;
  ordnanceDeps: OrdnanceActionDeps;
  ui: CommandRouterUI;
  renderer: CommandRouterRenderer;
  getCanvasCenter: () => { x: number; y: number };
  cycleShip: (direction: number) => void;
  focusNearestEnemy: () => void;
  focusOwnFleet: () => void;
  sendFleetReady: (purchases: FleetPurchase[]) => void;
  sendSurrender: (shipIds: string[]) => void;
  sendRematch: () => void;
  exitToMenu: () => void;
  toggleHelp: () => void;
  updateSoundButton: () => void;
}

const setCombatPlan = (
  planningState: PlanningStore,
  plan: Extract<GameCommand, { type: 'setCombatPlan' }>,
): void => {
  planningState.applyCombatPlanUpdate(plan.plan, plan.selectedShipId);
};

const getActiveLogisticsContext = (
  deps: CommandRouterDeps,
): {
  transport: GameTransport;
  logisticsState: LogisticsStore | null;
} | null => {
  if (deps.ctx.getState() !== 'playing_logistics') {
    return null;
  }

  const transport = deps.ctx.getTransport();

  if (!transport) {
    return null;
  }

  return {
    transport,
    logisticsState: deps.ctx.getLogisticsState(),
  };
};

const skipLogistics = (deps: CommandRouterDeps): void => {
  const logisticsContext = getActiveLogisticsContext(deps);

  if (logisticsContext) {
    playCancel();
    logisticsContext.transport.skipLogistics();
  }
};

const confirmTransfers = (deps: CommandRouterDeps): void => {
  const logisticsContext = getActiveLogisticsContext(deps);

  if (!logisticsContext?.logisticsState) {
    return;
  }

  const orders = logisticsContext.logisticsState.buildTransferOrders();

  if (orders.length > 0) {
    playConfirm();
    logisticsContext.transport.submitLogistics(orders);
  } else {
    playCancel();
    logisticsContext.transport.skipLogistics();
  }
};

const selectShip = (
  deps: CommandRouterDeps,
  shipId: Extract<GameCommand, { type: 'selectShip' }>['shipId'],
): void => {
  const gameState = deps.ctx.getGameState();
  const ship = gameState?.ships.find((candidate) => candidate.id === shipId);

  if (ship) {
    deps.ctx.planningState.selectShip(shipId, hexKey(ship.position));
    deps.renderer.centerOnHex(ship.position);
    playSelect();
  } else {
    deps.ctx.planningState.setSelectedShipId(shipId);
  }
};

type CommandType = GameCommand['type'];
type CommandHandler<T extends CommandType = CommandType> = (
  deps: CommandRouterDeps,
  cmd: Extract<GameCommand, { type: T }>,
) => void;

type CommandHandlerMap = {
  [T in CommandType]: CommandHandler<T>;
};

type PartialCommandHandlerMap<T extends CommandType> = {
  [K in T]: CommandHandler<K>;
};

const astrogationHandlers = {
  confirmOrders: (deps) => confirmOrders(deps.astrogationDeps),
  undoBurn: (deps) => clearSelectedBurn(deps.astrogationDeps),
  landFromOrbit: (deps) => {
    const shipId = deps.ctx.planningState.selectedShipId;
    if (!shipId) return;
    const current = deps.ctx.planningState.landingShips.has(shipId);
    deps.ctx.planningState.setShipLanding(shipId, !current);
    if (!current) {
      deps.ctx.planningState.setShipOverload(shipId, null);
      // Auto-set a synthetic burn so confirm works immediately; toggling LAND
      // off removes it cleanly if the player didn't plot a manual burn.
      const burn = deps.ctx.planningState.burns.get(shipId);
      if (burn === undefined || burn === null) {
        deps.ctx.planningState.setShipBurn(shipId, 0, true, true);
      }
      deps.ctx.planningState.acknowledgeShip(shipId);
      playConfirm();
    } else {
      playCancel();
    }
  },
  setBurnDirection: (deps, cmd) =>
    setBurnDirection(deps.astrogationDeps, cmd.direction, cmd.shipId),
  setOverloadDirection: (deps, cmd) => {
    deps.ctx.planningState.setShipOverload(cmd.shipId, cmd.direction);
    playSelect();
  },
  toggleOverload: (deps) => {
    const gameState = deps.ctx.getGameState();
    const shipId = deps.ctx.planningState.selectedShipId;
    if (!gameState || !shipId) return;
    const ship = gameState.ships.find((s) => s.id === shipId);
    if (!ship || ship.lifecycle !== 'active' || ship.damage.disabledTurns > 0) {
      return;
    }
    const stats = SHIP_STATS[ship.type];
    if (!stats?.canOverload || ship.overloadUsed || ship.fuel < 2) return;
    const burn = deps.ctx.planningState.burns.get(shipId) ?? null;
    if (burn === null) return;
    const current = deps.ctx.planningState.overloads.get(shipId) ?? null;
    deps.ctx.planningState.setShipOverload(
      shipId,
      current === null ? burn : null,
    );
    playSelect();
  },
  setWeakGravityChoices: (deps, cmd) =>
    deps.ctx.planningState.setShipWeakGravityChoices(cmd.shipId, cmd.choices),
  clearSelectedBurn: (deps) => clearSelectedBurn(deps.astrogationDeps),
  skipShipBurn: (deps) => skipShipBurn(deps.astrogationDeps),
} satisfies PartialCommandHandlerMap<
  | 'confirmOrders'
  | 'undoBurn'
  | 'landFromOrbit'
  | 'setBurnDirection'
  | 'setOverloadDirection'
  | 'toggleOverload'
  | 'setWeakGravityChoices'
  | 'clearSelectedBurn'
  | 'skipShipBurn'
>;

const combatHandlers = {
  confirmSingleAttack: (deps) => confirmSingleAttack(deps.combatDeps),
  endCombat: (deps) => endCombatPhase(deps.combatDeps),
  skipCombat: (deps) => sendSkipCombat(deps.combatDeps),
  adjustCombatStrength: (deps, cmd) =>
    adjustCombatStrength(deps.combatDeps, cmd.delta),
  resetCombatStrength: (deps) => resetCombatStrengthToMax(deps.combatDeps),
  setCombatPlan: (deps, cmd) => setCombatPlan(deps.ctx.planningState, cmd),
  clearCombatSelection: (deps) => {
    clearCombatSelection(deps.combatDeps);
    playCancel();
  },
  cycleCombatAttacker: (deps, cmd) =>
    cycleCombatAttacker(deps.combatDeps, cmd.direction, (hex) =>
      deps.renderer.centerOnHex(hex),
    ),
  cycleCombatTarget: (deps, cmd) =>
    cycleCombatTarget(deps.combatDeps, cmd.direction, (hex) =>
      deps.renderer.centerOnHex(hex),
    ),
} satisfies PartialCommandHandlerMap<
  | 'confirmSingleAttack'
  | 'endCombat'
  | 'skipCombat'
  | 'adjustCombatStrength'
  | 'resetCombatStrength'
  | 'setCombatPlan'
  | 'clearCombatSelection'
  | 'cycleCombatAttacker'
  | 'cycleCombatTarget'
>;

const logisticsHandlers = {
  skipLogistics,
  confirmTransfers,
} satisfies PartialCommandHandlerMap<'skipLogistics' | 'confirmTransfers'>;

const ordnanceHandlers = {
  launchOrdnance: (deps, cmd) =>
    queueOrdnanceLaunch(deps.ordnanceDeps, cmd.ordType),
  emplaceBase: (deps) => sendEmplaceBase(deps.ordnanceDeps),
  skipOrdnance: (deps) =>
    allOrdnanceShipsAcknowledged(deps.ordnanceDeps)
      ? confirmOrdnance(deps.ordnanceDeps)
      : skipOrdnanceShip(deps.ordnanceDeps),
  confirmOrdnance: (deps) => confirmOrdnance(deps.ordnanceDeps),
  skipOrdnanceShip: (deps) => skipOrdnanceShip(deps.ordnanceDeps),
  setTorpedoAccel: (deps, cmd) => {
    deps.ctx.planningState.setTorpedoAcceleration(cmd.direction, cmd.steps);
    playSelect();
  },
  clearTorpedoAcceleration: (deps) => {
    deps.ctx.planningState.clearTorpedoAcceleration();
    playCancel();
  },
} satisfies PartialCommandHandlerMap<
  | 'launchOrdnance'
  | 'emplaceBase'
  | 'skipOrdnance'
  | 'confirmOrdnance'
  | 'skipOrdnanceShip'
  | 'setTorpedoAccel'
  | 'clearTorpedoAcceleration'
>;

const fleetAndNavigationHandlers = {
  fleetReady: (deps, cmd) => {
    playConfirm();
    deps.sendFleetReady(cmd.purchases);
  },
  surrender: (deps, cmd) => deps.sendSurrender(cmd.shipIds),
  selectShip: (deps, cmd) => selectShip(deps, cmd.shipId),
  toggleFleetSelection: (deps, cmd) => {
    deps.ctx.planningState.toggleShipsInSelection(cmd.shipIds);
    if (cmd.shipIds.length > 0) {
      playSelect();
    }
  },
  selectFleet: (deps) => {
    const gameState = deps.ctx.getGameState();
    if (!gameState) return;
    const playerId = deps.ctx.getPlayerId() as PlayerId;
    const ids = getOrderableShipsForPlayer(gameState, playerId)
      .filter(
        (ship) => isOrderableShip(ship) && ship.damage.disabledTurns === 0,
      )
      .map((ship) => ship.id);
    if (ids.length === 0) return;
    deps.ctx.planningState.selectShips(ids);
    playSelect();
  },
  steerFleet: (deps, cmd) => steerFleet(deps.astrogationDeps, cmd.targetHex),
  deselectShip: (deps) => {
    deps.ctx.planningState.clearSelection();
    playCancel();
  },
  cycleShip: (deps, cmd) => {
    deps.cycleShip(cmd.direction);
    playSelect();
  },
  focusNearestEnemy: (deps) => {
    deps.focusNearestEnemy();
    playSelect();
  },
  focusOwnFleet: (deps) => {
    deps.focusOwnFleet();
    playSelect();
  },
  panCamera: (deps, cmd) => deps.renderer.camera.pan(cmd.dx, cmd.dy),
  zoomCamera: (deps, cmd) => {
    const { x, y } = deps.getCanvasCenter();
    deps.renderer.camera.zoomAt(x, y, cmd.factor);
  },
  setHoverHex: (deps, cmd) => deps.ctx.planningState.setHoverHex(cmd.hex),
} satisfies PartialCommandHandlerMap<
  | 'fleetReady'
  | 'surrender'
  | 'selectShip'
  | 'toggleFleetSelection'
  | 'selectFleet'
  | 'steerFleet'
  | 'deselectShip'
  | 'cycleShip'
  | 'focusNearestEnemy'
  | 'focusOwnFleet'
  | 'panCamera'
  | 'zoomCamera'
  | 'setHoverHex'
>;

const uiAndLifecycleHandlers = {
  toggleLog: (deps) => {
    deps.ui.log.toggle();
    playSelect();
  },
  toggleHelp: (deps) => {
    deps.toggleHelp();
    playSelect();
  },
  toggleMute: (deps) => {
    const nextMuted = !isMuted();
    setMuted(nextMuted);
    if (!nextMuted) {
      playConfirm();
    }
    deps.updateSoundButton();
  },
  requestRematch: (deps) => {
    playConfirm();
    deps.sendRematch();
  },
  exitToMenu: (deps) => {
    playCancel();
    deps.exitToMenu();
  },
} satisfies PartialCommandHandlerMap<
  'toggleLog' | 'toggleHelp' | 'toggleMute' | 'requestRematch' | 'exitToMenu'
>;

const commandHandlers = {
  ...astrogationHandlers,
  ...combatHandlers,
  ...logisticsHandlers,
  ...ordnanceHandlers,
  ...fleetAndNavigationHandlers,
  ...uiAndLifecycleHandlers,
} satisfies CommandHandlerMap;

export const dispatchGameCommand = <T extends GameCommand>(
  deps: CommandRouterDeps,
  cmd: T,
): void => {
  const handler = commandHandlers[cmd.type] as (
    deps: CommandRouterDeps,
    cmd: T,
  ) => void;

  handler(deps, cmd);
};
