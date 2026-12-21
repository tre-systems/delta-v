import { SHIP_STATS } from '../../shared/constants';
import { hexVecLength } from '../../shared/hex';
import type { PlayerId, Ship } from '../../shared/types/domain';
import { byId, clearHTML, listen, renderList, setTrustedHTML } from '../dom';
import {
  computed,
  createDisposalScope,
  effect,
  registerDisposer,
  signal,
  withScope,
} from '../reactive';
import { formatCapacity } from './formatters';

export interface ShipDetailRowView {
  label: string;
  value: string;
  tone: 'warning' | 'danger' | 'success' | null;
}

export interface ShipListEntryView {
  shipId: string;
  displayName: string;
  isSelected: boolean;
  isDestroyed: boolean;
  statusText: string;
  hasBurn: boolean;
  fuelText: string;
  passengerText: string;
  detailRows: ShipDetailRowView[];
  ownerClass: 'fleet-one' | 'fleet-two' | null;
  ownerLabel: string | null;
  isActivePlayerShip: boolean;
}

export interface ShipListSideContext {
  viewerId: PlayerId | -1;
  activePlayer: PlayerId;
}

const getDisplayNames = (ships: Ship[]) => {
  const typeCounts = ships.reduce<Record<string, number>>((acc, ship) => {
    acc[ship.type] = (acc[ship.type] ?? 0) + 1;
    return acc;
  }, {});

  const typeIndices: Record<string, number> = {};

  return ships.map((ship) => {
    const name = SHIP_STATS[ship.type]?.name ?? ship.type;
    const needsNumber = (typeCounts[ship.type] ?? 0) > 1;
    typeIndices[ship.type] = (typeIndices[ship.type] ?? 0) + 1;
    return needsNumber ? `${name} ${typeIndices[ship.type]}` : name;
  });
};

const getStatusText = (ship: Ship): string =>
  [
    ship.lifecycle === 'destroyed'
      ? 'X'
      : ship.control === 'captured'
        ? 'CAP'
        : ship.damage.disabledTurns > 0
          ? `D${ship.damage.disabledTurns}`
          : '',
    ship.heroismAvailable ? 'H' : '',
  ]
    .filter(Boolean)
    .join(' ');

const getVelocityLabel = (ship: Ship): string => {
  const speed = hexVecLength(ship.velocity);
  return speed === 0 ? 'Stationary' : `${speed}`;
};

const getShipDetailRows = (
  ship: Ship,
  isSelected: boolean,
  compact: boolean,
): ShipDetailRowView[] => {
  const stats = SHIP_STATS[ship.type];

  if (!isSelected || ship.lifecycle === 'destroyed' || !stats) {
    return [];
  }

  const combatRow: ShipDetailRowView = {
    label: 'Combat',
    value: `${stats.combat}${stats.defensiveOnly ? ' (def)' : ''}${ship.heroismAvailable ? ' \u2605' : ''}`,
    tone: null,
  };

  const velocityRow: ShipDetailRowView = {
    label: 'Velocity',
    value: getVelocityLabel(ship),
    tone: null,
  };

  const hullRow: ShipDetailRowView =
    ship.damage.disabledTurns > 0
      ? {
          label: 'Hull',
          value: `Disabled ${ship.damage.disabledTurns}/6T`,
          tone: ship.damage.disabledTurns >= 4 ? 'danger' : 'warning',
        }
      : {
          label: 'Hull',
          value: 'Intact (0/6)',
          tone: 'success',
        };

  const exceptionalRows = (
    [
      ship.control === 'captured'
        ? {
            label: 'Status',
            value: 'Captured',
            tone: 'danger' as const,
          }
        : null,
      ship.control !== 'captured' && ship.lifecycle === 'landed'
        ? {
            label: 'Status',
            value: 'Landed',
            tone: 'success' as const,
          }
        : null,
    ] as (ShipDetailRowView | null)[]
  ).filter((row): row is ShipDetailRowView => row !== null);

  if (compact) {
    const speed = hexVecLength(ship.velocity);
    const rows: ShipDetailRowView[] = [combatRow, hullRow];
    if (speed > 0) {
      rows.push(velocityRow);
    }
    rows.push(...exceptionalRows);
    return rows;
  }

  return [
    combatRow,
    hullRow,
    stats.cargo > 0
      ? {
          label: 'Cargo',
          value: `${formatCapacity(stats.cargo - ship.cargoUsed)}/${formatCapacity(stats.cargo)}`,
          tone: null,
        }
      : null,
    (ship.passengersAboard ?? 0) > 0
      ? {
          label: 'Passengers',
          value: `${ship.passengersAboard}`,
          tone: 'success' as const,
        }
      : null,
    velocityRow,
    ...exceptionalRows,
  ].filter((row): row is ShipDetailRowView => row !== null);
};

export const buildShipListView = (
  ships: Ship[],
  selectedId: string | null,
  burns: Map<string, number | null>,
  compact = false,
  sideContext: ShipListSideContext | null = null,
): ShipListEntryView[] => {
  const displayNames = getDisplayNames(ships);
  const showOwner =
    sideContext !== null && (sideContext.viewerId as number) < 0;

  return ships.map((ship, index) => {
    const ownerClass: 'fleet-one' | 'fleet-two' | null = showOwner
      ? ship.owner === 0
        ? 'fleet-one'
        : 'fleet-two'
      : null;
    const ownerLabel = showOwner ? `P${ship.owner + 1}` : null;
    const isActivePlayerShip =
      sideContext !== null && ship.owner === sideContext.activePlayer;
    const isOwnFugitive =
      ship.identity?.hasFugitives === true &&
      (sideContext === null || sideContext.viewerId === ship.owner);

    return {
      shipId: ship.id,
      displayName: `${displayNames[index]}${isOwnFugitive ? ' ★' : ''}`,
      isSelected: ship.id === selectedId,
      isDestroyed: ship.lifecycle === 'destroyed',
      statusText: getStatusText(ship),
      hasBurn: burns.has(ship.id) && burns.get(ship.id) !== null,
      fuelText:
        ship.lifecycle === 'destroyed'
          ? ''
          : `${formatCapacity(ship.fuel)}/${
              SHIP_STATS[ship.type]
                ? formatCapacity(SHIP_STATS[ship.type].fuel)
                : '?'
            }`,
      passengerText:
        (ship.passengersAboard ?? 0) > 0
          ? `${ship.passengersAboard} passengers`
          : '',
      detailRows: getShipDetailRows(ship, ship.id === selectedId, compact),
      ownerClass,
      ownerLabel,
      isActivePlayerShip,
    };
  });
};

export interface ShipListViewDeps {
  onSelectShip: (shipId: string) => void;
}

export interface ShipListView {
  update: (
    ships: Ship[],
    selectedId: string | null,
    burns: Map<string, number | null>,
    sideContext?: ShipListSideContext | null,
  ) => void;
  setMobile: (isMobile: boolean) => void;
  dispose: () => void;
}

export const createShipListView = (deps: ShipListViewDeps): ShipListView => {
  const scope = createDisposalScope();
  const shipListEl = byId('shipList');
  const inputSignal = signal<{
    ships: Ship[];
    selectedId: string | null;
    burns: Map<string, number | null>;
    sideContext: ShipListSideContext | null;
  } | null>(null);
  const mobileCompactSignal = signal(false);

  const update = (
    ships: Ship[],
    selectedId: string | null,
    burns: Map<string, number | null>,
    sideContext: ShipListSideContext | null = null,
  ): void => {
    inputSignal.value = { ships, selectedId, burns, sideContext };
  };

  const dispose = (): void => {
    scope.dispose();
    clearHTML(shipListEl);
  };

  const setMobile = (isMobile: boolean): void => {
    mobileCompactSignal.value = isMobile;
  };

  withScope(scope, () => {
    const listSignal = computed(() => {
      const input = inputSignal.value;

      if (!input) {
        return null;
      }

      const compact = mobileCompactSignal.value;

      return {
        input,
        compact,
        view: buildShipListView(
          input.ships,
          input.selectedId,
          input.burns,
          compact,
          input.sideContext,
        ),
      };
    });

    effect(() => {
      const state = listSignal.value;

      if (!state) {
        return;
      }

      const { input, view, compact } = state;

      shipListEl.classList.toggle('ship-list--compact', compact);

      if (input.ships.length === 0) {
        clearHTML(shipListEl);
        const empty = document.createElement('div');
        empty.className = 'ship-list-empty';
        empty.textContent = 'No ships to show.';
        shipListEl.appendChild(empty);
        return;
      }

      renderList(shipListEl, input.ships, (ship, index) => {
        const entryView = view[index];
        const entry = document.createElement('div');
        entry.className = 'ship-entry';
        entry.setAttribute('role', 'button');
        // Stable hook for Playwright e2e. Keeping the class for CSS.
        entry.setAttribute('data-testid', 'ship-entry');
        const statusLine =
          `${entryView.statusText.replace(/\s+/g, ' ').trim()}${entryView.hasBurn ? ' burn' : ''}`.trim();
        entry.setAttribute(
          'aria-label',
          [
            entryView.displayName,
            entryView.fuelText && `fuel ${entryView.fuelText}`,
            entryView.passengerText,
            statusLine,
          ]
            .filter(Boolean)
            .join(', '),
        );
        entry.title = [entryView.displayName, entryView.fuelText]
          .filter(Boolean)
          .join(' ');
        entry.setAttribute('aria-pressed', String(entryView.isSelected));

        if (entryView.isSelected) {
          entry.classList.add('active');
        }

        if (entryView.ownerClass) {
          entry.classList.add(entryView.ownerClass);
        }

        if (entryView.isActivePlayerShip) {
          entry.classList.add('active-player');
        }

        if (entryView.isDestroyed) {
          entry.classList.add('destroyed');
          entry.setAttribute('aria-disabled', 'true');
        } else {
          entry.removeAttribute('aria-disabled');
        }

        const hasStatusRow =
          !compact || Boolean(entryView.statusText) || entryView.hasBurn;

        if (!hasStatusRow) {
          entry.classList.add('ship-entry--quiet');
        }

        const statusHtml = hasStatusRow
          ? `<span class="ship-status">${entryView.statusText}${entryView.hasBurn ? '<span class="burn-dot"></span>' : ''}</span>`
          : '';

        // Owner pill sits next to the ship name in replay/spectator
        // views so both fleets read as distinct at a glance.
        const ownerHtml = entryView.ownerLabel
          ? `<span class="ship-owner" aria-label="Fleet ${entryView.ownerLabel}">${entryView.ownerLabel}</span>`
          : '';

        setTrustedHTML(
          entry,
          `
          ${ownerHtml}
          <span class="ship-name">${entryView.displayName}</span>
          ${statusHtml}
          <span class="ship-fuel">${entryView.fuelText}</span>
        `,
        );

        if (entryView.detailRows.length > 0) {
          const details = document.createElement('div');
          details.className = 'ship-details';

          const rows = entryView.detailRows.map((row) => {
            const style = row.tone ? ` style="color:var(--${row.tone})"` : '';

            return `<div class="ship-detail-row"><span class="ship-detail-label">${row.label}</span><span class="ship-detail-value"${style}>${row.value}</span></div>`;
          });

          setTrustedHTML(details, rows.join(''));
          entry.appendChild(details);
        }

        if (ship.lifecycle !== 'destroyed') {
          entry.tabIndex = 0;

          listen(entry, 'click', () => {
            deps.onSelectShip(ship.id);
          });
          listen(entry, 'keydown', (e: Event) => {
            const key = (e as KeyboardEvent).key;
            if (key === 'Enter' || key === ' ') {
              e.preventDefault();
              deps.onSelectShip(ship.id);
            }
          });
        }

        return entry;
      });

      const syncScrollMask = (): void => {
        const canScroll = shipListEl.scrollHeight > shipListEl.clientHeight + 2;
        shipListEl.classList.toggle('ship-list--scrollable', canScroll);
      };

      syncScrollMask();
      registerDisposer(listen(shipListEl, 'scroll', syncScrollMask));
      registerDisposer(
        listen(window, 'resize', () => {
          queueMicrotask(syncScrollMask);
        }),
      );
    });
  });

  return {
    update,
    setMobile,
    dispose,
  };
};
