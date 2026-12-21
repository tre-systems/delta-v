import {
  isBaseCarrierType,
  ORBITAL_BASE_MASS,
  SHIP_STATS,
  type ShipType,
} from '../../shared/constants';
import { SCENARIOS } from '../../shared/map-data';
import type {
  FleetPurchase,
  FleetPurchaseOption,
  GameState,
  PlayerId,
  PurchasableShipType,
  Ship,
} from '../../shared/types/domain';
import {
  isOrbitalBaseCargoPurchase,
  isShipFleetPurchase,
} from '../../shared/types/domain';
import { sumBy } from '../../shared/util';
import {
  byId,
  clearHTML,
  el,
  hide,
  listen,
  renderList,
  show,
  text,
  visible,
} from '../dom';
import {
  batch,
  computed,
  createDisposalScope,
  effect,
  signal,
  withScope,
} from '../reactive';
import { formatCapacity } from './formatters';

export interface FleetShopItemView {
  purchase: FleetPurchase;
  name: string;
  statsText: string;
  cost: number;
  disabled: boolean;
}

export interface FleetCartItemView {
  purchase: FleetPurchase;
  label: string;
}

export interface FleetCartView {
  remainingCredits: number;
  remainingLabel: string;
  items: FleetCartItemView[];
  isEmpty: boolean;
}

export type FleetExistingShip = Pick<
  Ship,
  'type' | 'lifecycle' | 'baseStatus' | 'cargoUsed'
>;

const isPurchasableShipType = (
  shipType: ShipType,
): shipType is PurchasableShipType => shipType !== 'orbitalBase';

const DEFAULT_FLEET_PURCHASE_OPTIONS: FleetPurchaseOption[] = [
  ...(Object.keys(SHIP_STATS) as ShipType[])
    .filter(isPurchasableShipType)
    .map((shipType) => [shipType, SHIP_STATS[shipType]] as const)
    .sort((left, right) => left[1].cost - right[1].cost)
    .map(([shipType]) => shipType),
  'orbitalBaseCargo',
];

export const getFleetPurchaseCost = (purchase: FleetPurchase): number =>
  isShipFleetPurchase(purchase)
    ? (SHIP_STATS[purchase.shipType]?.cost ?? 0)
    : SHIP_STATS.orbitalBase.cost;

export const getFleetPurchaseLabel = (purchase: FleetPurchase): string =>
  isShipFleetPurchase(purchase)
    ? (SHIP_STATS[purchase.shipType]?.name ?? purchase.shipType)
    : 'Orbital Base Cargo';

const toFleetPurchase = (option: FleetPurchaseOption): FleetPurchase =>
  option === 'orbitalBaseCargo'
    ? { kind: 'orbitalBaseCargo' }
    : { kind: 'ship', shipType: option };

export const getFleetShopOptions = (
  availableFleetPurchases?: FleetPurchaseOption[],
): FleetPurchaseOption[] =>
  availableFleetPurchases
    ? [...availableFleetPurchases]
    : DEFAULT_FLEET_PURCHASE_OPTIONS;

export const getFleetCartCost = (cart: FleetPurchase[]): number =>
  sumBy(cart, getFleetPurchaseCost);

export const hasFleetShipsAfterPurchases = (
  cart: FleetPurchase[],
  existingShips: readonly FleetExistingShip[] = [],
): boolean =>
  existingShips.some((ship) => ship.lifecycle !== 'destroyed') ||
  cart.some(isShipFleetPurchase);

const countAvailableBaseCarrierSlots = (
  cart: FleetPurchase[],
  existingShips: readonly FleetExistingShip[],
): number => {
  let slots = existingShips.filter((ship) => {
    if (ship.lifecycle === 'destroyed') return false;
    if (!isBaseCarrierType(ship.type) || ship.baseStatus) return false;
    return SHIP_STATS[ship.type].cargo - ship.cargoUsed >= ORBITAL_BASE_MASS;
  }).length;

  for (const purchase of cart) {
    if (isShipFleetPurchase(purchase) && isBaseCarrierType(purchase.shipType)) {
      slots++;
      continue;
    }
    if (isOrbitalBaseCargoPurchase(purchase)) {
      slots--;
    }
  }

  return slots;
};

export const canAddFleetPurchase = (
  cart: FleetPurchase[],
  totalCredits: number,
  purchase: FleetPurchase,
  existingShips: readonly FleetExistingShip[] = [],
): boolean => {
  if (getFleetCartCost(cart) + getFleetPurchaseCost(purchase) > totalCredits) {
    return false;
  }

  if (isOrbitalBaseCargoPurchase(purchase)) {
    return countAvailableBaseCarrierSlots(cart, existingShips) > 0;
  }

  return true;
};

export const getFleetCartView = (
  cart: FleetPurchase[],
  totalCredits: number,
): FleetCartView => {
  const remainingCredits = totalCredits - getFleetCartCost(cart);

  return {
    remainingCredits,
    remainingLabel: `${remainingCredits} MC left`,
    items: cart.map((purchase) => ({
      purchase,
      label: getFleetPurchaseLabel(purchase),
    })),
    isEmpty: cart.length === 0,
  };
};

export const getFleetShopView = (
  cart: FleetPurchase[],
  totalCredits: number,
  availableFleetPurchases?: FleetPurchaseOption[],
  existingShips: readonly FleetExistingShip[] = [],
): FleetShopItemView[] =>
  getFleetShopOptions(availableFleetPurchases).map((option) => {
    const purchase = toFleetPurchase(option);

    if (isOrbitalBaseCargoPurchase(purchase)) {
      return {
        purchase,
        name: 'Orbital Base Cargo',
        statsText: 'Requires an available transport or packet',
        cost: SHIP_STATS.orbitalBase.cost,
        disabled: !canAddFleetPurchase(
          cart,
          totalCredits,
          purchase,
          existingShips,
        ),
      };
    }

    const stats = SHIP_STATS[purchase.shipType];

    return {
      purchase,
      name: stats.name,
      statsText: [
        `Combat: ${stats.combat}${stats.defensiveOnly ? ' (def)' : ''}`,
        `Fuel: ${formatCapacity(stats.fuel)}`,
        ...(stats.cargo > 0 ? [`Cargo: ${formatCapacity(stats.cargo)}`] : []),
      ].join(' \u00b7 '),
      cost: stats.cost,
      disabled: !canAddFleetPurchase(
        cart,
        totalCredits,
        purchase,
        existingShips,
      ),
    };
  });

export interface FleetBuildingViewDeps {
  onFleetReady: (purchases: FleetPurchase[]) => void;
  onExit: () => void;
}

export interface FleetBuildingView {
  show: (state: GameState, playerId: PlayerId) => void;
  showWaiting: () => void;
  dispose: () => void;
}

export const createFleetBuildingView = (
  deps: FleetBuildingViewDeps,
): FleetBuildingView => {
  const scope = createDisposalScope();
  const cartSignal = signal<FleetPurchase[]>([]);
  const availableFleetPurchasesSignal = signal<
    FleetPurchaseOption[] | undefined
  >(undefined);
  const existingShipsSignal = signal<FleetExistingShip[]>([]);
  const totalCreditsSignal = signal(0);
  const waitingSignal = signal(false);

  const rootEl = byId('fleetBuilding');
  const shopEl = byId('fleetShopList');
  const cartEl = byId('fleetCart');
  const creditsEl = byId('fleetCredits');
  const readyBtn = byId<HTMLButtonElement>('fleetReadyBtn');
  const clearBtn = byId('fleetClearBtn');
  const exitBtn = byId('fleetExitBtn');
  const waitingEl = byId('fleetWaiting');
  const scenarioEl = byId('fleetBuildingScenario');
  const boardSummaryEl = document.getElementById('hudBoardSummary');

  const showFleetBuilding = (state: GameState, playerId: PlayerId): void => {
    const isSpectator = playerId !== 0 && playerId !== 1;
    const effectivePlayer = isSpectator ? 0 : playerId;
    const credits = state.players[effectivePlayer]?.credits ?? 0;
    const scenarioDef =
      state.scenario in SCENARIOS
        ? SCENARIOS[state.scenario as keyof typeof SCENARIOS]
        : null;

    if (scenarioDef) {
      text(scenarioEl, scenarioDef.name);
      show(scenarioEl);
    } else {
      hide(scenarioEl);
    }

    batch(() => {
      availableFleetPurchasesSignal.value =
        state.scenarioRules.availableFleetPurchases;
      existingShipsSignal.value = state.ships
        .filter((ship) => ship.owner === effectivePlayer)
        .map((ship) => ({
          type: ship.type,
          lifecycle: ship.lifecycle,
          baseStatus: ship.baseStatus,
          cargoUsed: ship.cargoUsed,
        }));
      totalCreditsSignal.value = credits;
      cartSignal.value = [];
      waitingSignal.value = isSpectator;
    });
    if (boardSummaryEl) {
      text(
        boardSummaryEl,
        isSpectator
          ? 'Fleet building. Waiting for both commanders.'
          : 'Fleet building. Choose ships within your budget, then launch your fleet.',
      );
    }
  };

  const showWaiting = (): void => {
    waitingSignal.value = true;
    if (boardSummaryEl) {
      text(boardSummaryEl, 'Fleet submitted. Waiting for opponent.');
    }
  };

  const dispose = (): void => {
    scope.dispose();
    clearHTML(shopEl);
    clearHTML(cartEl);
  };

  withScope(scope, () => {
    listen(readyBtn, 'click', () => {
      deps.onFleetReady([...cartSignal.value]);
    });

    listen(clearBtn, 'click', () => {
      cartSignal.value = [];
    });

    listen(exitBtn, 'click', () => {
      deps.onExit();
    });

    listen(window, 'keydown', (e: Event) => {
      const event = e as KeyboardEvent;

      if (event.key !== 'Escape') {
        return;
      }

      if (
        rootEl.hasAttribute('hidden') ||
        getComputedStyle(rootEl).display === 'none'
      ) {
        return;
      }

      event.preventDefault();
      deps.onExit();
    });

    const cartViewSignal = computed(() =>
      getFleetCartView(cartSignal.value, totalCreditsSignal.value),
    );

    const shopViewSignal = computed(() =>
      getFleetShopView(
        cartSignal.value,
        totalCreditsSignal.value,
        availableFleetPurchasesSignal.value,
        existingShipsSignal.value,
      ),
    );
    const canReadySignal = computed(
      () =>
        !waitingSignal.value &&
        hasFleetShipsAfterPurchases(
          cartSignal.value,
          existingShipsSignal.value,
        ),
    );

    effect(() => {
      const cartView = cartViewSignal.value;

      text(creditsEl, cartView.remainingLabel);

      if (cartView.isEmpty) {
        clearHTML(cartEl);
        cartEl.appendChild(
          el('span', {
            class: 'fleet-cart-empty',
            text: 'Choose ships from the list to add them to your fleet.',
          }),
        );
        return;
      }

      renderList(cartEl, cartView.items, (itemView, index) => {
        const chip = el(
          'div',
          { class: 'fleet-cart-chip' },
          itemView.label,
          el('span', { class: 'chip-remove', text: '×' }),
        );

        chip.setAttribute('role', 'button');
        chip.tabIndex = 0;
        chip.setAttribute('aria-label', `Remove ${itemView.label}`);

        const removeShip = (): void => {
          const newCart = [...cartSignal.peek()];
          newCart.splice(index, 1);
          cartSignal.value = newCart;
        };

        listen(chip, 'click', removeShip);
        listen(chip, 'keydown', (e: Event) => {
          const key = (e as KeyboardEvent).key;
          if (key === 'Enter' || key === ' ') {
            e.preventDefault();
            removeShip();
          }
        });

        return chip;
      });
    });

    effect(() => {
      const shopView = shopViewSignal.value;

      renderList(shopEl, shopView, (itemView) => {
        const item = el(
          'div',
          {
            class: 'fleet-shop-item',
            classList: { disabled: itemView.disabled },
          },
          el(
            'div',
            {},
            el('div', { class: 'fleet-shop-name', text: itemView.name }),
            el('div', { class: 'fleet-shop-stats', text: itemView.statsText }),
          ),
          el('div', { class: 'fleet-shop-cost', text: `${itemView.cost} MC` }),
        );

        item.setAttribute('role', 'button');
        item.setAttribute('data-testid', 'fleet-shop-item');
        item.tabIndex = itemView.disabled ? -1 : 0;
        item.setAttribute('aria-disabled', String(itemView.disabled));
        item.setAttribute(
          'aria-label',
          `${itemView.name}, ${itemView.statsText}, ${itemView.cost} MegaCredits`,
        );

        const addShip = (): void => {
          if (
            canAddFleetPurchase(
              cartSignal.peek(),
              totalCreditsSignal.peek(),
              itemView.purchase,
              existingShipsSignal.peek(),
            )
          ) {
            cartSignal.value = [...cartSignal.peek(), itemView.purchase];
          }
        };

        listen(item, 'click', addShip);
        listen(item, 'keydown', (e: Event) => {
          const key = (e as KeyboardEvent).key;
          if (key === 'Enter' || key === ' ') {
            e.preventDefault();
            addShip();
          }
        });

        return item;
      });
    });

    let lastCartLength = 0;
    effect(() => {
      const currentLength = cartSignal.value.length;

      if (currentLength > lastCartLength) {
        cartEl.classList.remove('recoil-anim');
        void cartEl.offsetWidth;
        cartEl.classList.add('recoil-anim');
      }

      lastCartLength = currentLength;
    });

    effect(() => {
      const waiting = waitingSignal.value;

      visible(readyBtn, !waiting);
      visible(clearBtn, !waiting);
      visible(exitBtn, true);
      visible(waitingEl, waiting, 'block');
    });

    effect(() => {
      const canReady = canReadySignal.value;
      readyBtn.disabled = !canReady;
      if (canReady) {
        readyBtn.removeAttribute('title');
      } else {
        readyBtn.title = 'Add at least one ship to launch';
      }
    });
  });

  return {
    show: showFleetBuilding,
    showWaiting,
    dispose,
  };
};
