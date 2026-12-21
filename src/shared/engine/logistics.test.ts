import { describe, expect, it } from 'vitest';
import { must } from '../assert';
import { SHIP_STATS } from '../constants';
import { asGameId, asShipId } from '../ids';
import { buildSolarSystemMap } from '../map-data';
import type { GameState, Ship, TransferOrder } from '../types';
import {
  getTransferEligiblePairs,
  processLogistics,
  processSurrender,
  shouldEnterLogisticsPhase,
  skipLogistics,
} from './logistics';

const makeShip = (overrides: Partial<Ship> = {}): Ship => ({
  id: asShipId('test'),
  type: 'corvette',
  owner: 0,
  originalOwner: 0,
  position: { q: 5, r: 5 },
  velocity: { dq: 1, dr: 0 },
  fuel: 20,
  cargoUsed: 0,
  resuppliedThisTurn: false,
  lifecycle: 'active' as const,
  control: 'own' as const,
  heroismAvailable: false,
  overloadUsed: false,
  nukesLaunchedSinceResupply: 0,
  detected: true,
  damage: { disabledTurns: 0 },
  ...overrides,
});
const makeState = (
  ships: Ship[],
  overrides: Partial<GameState> = {},
): GameState => ({
  gameId: asGameId('test'),
  scenario: 'biplanetary',
  scenarioRules: { logisticsEnabled: true },
  escapeMoralVictoryAchieved: false,
  turnNumber: 1,
  phase: 'logistics',
  activePlayer: 0,
  ships,
  ordnance: [],
  pendingAstrogationOrders: null,
  pendingAsteroidHazards: [],
  destroyedAsteroids: [],
  destroyedBases: [],
  players: [
    {
      connected: true,
      ready: true,
      targetBody: '',
      homeBody: 'Mars',
      bases: [],
      escapeWins: false,
    },
    {
      connected: true,
      ready: true,
      targetBody: '',
      homeBody: 'Venus',
      bases: [],
      escapeWins: false,
    },
  ],
  outcome: null,
  ...overrides,
});
const map = buildSolarSystemMap();
describe('processSurrender', () => {
  it('marks ship as surrendered', () => {
    const ship = makeShip({ id: asShipId('s1'), owner: 0 });
    const state = makeState([ship], {
      phase: 'astrogation',
      activePlayer: 0,
    });
    const result = processSurrender(state, 0, [asShipId('s1')]);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      const s = must(result.state.ships.find((s) => s.id === 's1'));
      expect(s.control).toBe('surrendered');
      expect(result.engineEvents).toContainEqual({
        type: 'surrenderDeclared',
        playerId: 0,
        shipIds: ['s1'],
      });
    }
  });
  it('rejects surrender of enemy ship', () => {
    const ship = makeShip({ id: asShipId('s1'), owner: 1 });
    const state = makeState([ship], {
      phase: 'astrogation',
      activePlayer: 0,
    });
    const result = processSurrender(state, 0, [asShipId('s1')]);
    expect('error' in result).toBe(true);
  });
  it('rejects surrender of destroyed ship', () => {
    const ship = makeShip({
      id: asShipId('s1'),
      owner: 0,
      originalOwner: 0,
      lifecycle: 'destroyed',
    });
    const state = makeState([ship], {
      phase: 'astrogation',
      activePlayer: 0,
    });
    const result = processSurrender(state, 0, [asShipId('s1')]);
    expect('error' in result).toBe(true);
  });
  it('rejects surrender of already surrendered ship', () => {
    const ship = makeShip({
      id: asShipId('s1'),
      owner: 0,
      originalOwner: 0,
      control: 'surrendered',
    });
    const state = makeState([ship], {
      phase: 'astrogation',
      activePlayer: 0,
    });
    const result = processSurrender(state, 0, [asShipId('s1')]);
    expect('error' in result).toBe(true);
  });
  it('rejects surrender when not in astrogation phase', () => {
    const ship = makeShip({ id: asShipId('s1'), owner: 0 });
    const state = makeState([ship], {
      phase: 'combat',
      activePlayer: 0,
    });
    const result = processSurrender(state, 0, [asShipId('s1')]);
    expect('error' in result).toBe(true);
  });
  it('allows surrender even when logistics is disabled', () => {
    const ship = makeShip({ id: asShipId('s1'), owner: 0 });
    const state = makeState([ship], {
      phase: 'astrogation',
      activePlayer: 0,
      scenarioRules: {},
    });
    const result = processSurrender(state, 0, [asShipId('s1')]);
    expect('error' in result).toBe(false);
  });
  it('surrenders multiple ships', () => {
    const s1 = makeShip({ id: asShipId('s1'), owner: 0 });
    const s2 = makeShip({ id: asShipId('s2'), owner: 0 });
    const state = makeState([s1, s2], {
      phase: 'astrogation',
      activePlayer: 0,
    });
    const result = processSurrender(state, 0, [asShipId('s1'), asShipId('s2')]);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      expect(result.state.ships.find((s) => s.id === 's1')?.control).toBe(
        'surrendered',
      );
      expect(result.state.ships.find((s) => s.id === 's2')?.control).toBe(
        'surrendered',
      );
    }
  });
  it('ends the game when a player surrenders their last effective ship', () => {
    const own = makeShip({ id: asShipId('own'), owner: 0 });
    const enemy = makeShip({
      id: asShipId('enemy'),
      owner: 1,
      originalOwner: 1,
    });
    const state = makeState([own, enemy], {
      phase: 'astrogation',
      activePlayer: 0,
    });
    const result = processSurrender(state, 0, [asShipId('own')], map);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      expect(result.state.outcome).toEqual({
        winner: 1,
        reason: 'Opponent surrendered!',
      });
      expect(result.engineEvents).toContainEqual({
        type: 'gameOver',
        winner: 1,
        reason: 'Opponent surrendered!',
      });
    }
  });
  it('does not end the game while the surrendering player still has an effective ship', () => {
    const surrendered = makeShip({ id: asShipId('surrendered'), owner: 0 });
    const reserve = makeShip({ id: asShipId('reserve'), owner: 0 });
    const enemy = makeShip({
      id: asShipId('enemy'),
      owner: 1,
      originalOwner: 1,
    });
    const state = makeState([surrendered, reserve, enemy], {
      phase: 'astrogation',
      activePlayer: 0,
    });
    const result = processSurrender(state, 0, [asShipId('surrendered')], map);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      expect(result.state.outcome).toBeNull();
    }
  });
});
describe('getTransferEligiblePairs', () => {
  it('finds friendly ship pairs at same hex+velocity', () => {
    const source = makeShip({
      id: asShipId('tanker'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const target = makeShip({
      id: asShipId('corvette'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([source, target]);
    const pairs = getTransferEligiblePairs(state, 0);
    expect(pairs.length).toBe(1);
    expect(pairs[0].canTransferFuel).toBe(true);
    expect(pairs[0].maxFuel).toBe(15);
  });
  it('offers passenger transfers when scenario enables rescue', () => {
    const source = makeShip({
      id: asShipId('lin'),
      type: 'liner',
      owner: 0,
      originalOwner: 0,
      passengersAboard: 30,
    });
    const target = makeShip({
      id: asShipId('frig'),
      type: 'frigate',
      owner: 0,
      originalOwner: 0,
    });
    const state = makeState([source, target], {
      scenarioRules: {
        logisticsEnabled: true,
        passengerRescueEnabled: true,
      },
    });
    const pairs = getTransferEligiblePairs(state, 0);
    expect(pairs.length).toBe(1);
    expect(pairs[0].canTransferPassengers).toBe(true);
    expect(pairs[0].maxPassengers).toBe(30);
  });
  it('excludes pairs at different hexes', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
      position: { q: 6, r: 5 },
    });
    const state = makeState([source, target]);
    expect(getTransferEligiblePairs(state, 0)).toHaveLength(0);
  });
  it('excludes pairs with different velocity', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
      velocity: { dq: 2, dr: 0 },
    });
    const state = makeState([source, target]);
    expect(getTransferEligiblePairs(state, 0)).toHaveLength(0);
  });
  it('torch ships cannot transfer fuel', () => {
    const source = makeShip({
      id: asShipId('torch'),
      type: 'torch',
      owner: 0,
      originalOwner: 0,
      fuel: SHIP_STATS.torch.fuel,
    });
    const target = makeShip({
      id: asShipId('corvette'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([source, target]);
    const pairs = getTransferEligiblePairs(state, 0);
    // Torch can transfer cargo but not fuel
    if (pairs.length > 0) {
      expect(pairs[0].canTransferFuel).toBe(false);
    }
  });
  it('does not offer refueling an unlimited-fuel ship that has burned', () => {
    const source = makeShip({
      id: asShipId('tanker'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    // A torch that has spent fuel sits below its capacity sentinel but
    // must still never be offered as a refueling target.
    const target = makeShip({
      id: asShipId('torch'),
      type: 'torch',
      owner: 0,
      originalOwner: 0,
      fuel: SHIP_STATS.torch.fuel - 10,
    });
    const state = makeState([source, target]);
    const pairs = getTransferEligiblePairs(state, 0);
    for (const pair of pairs) {
      expect(pair.canTransferFuel).toBe(false);
    }
  });
  it('allows looting disabled enemy ships', () => {
    const enemy = makeShip({
      id: asShipId('enemy'),
      type: 'frigate',
      owner: 1,
      originalOwner: 0,
      fuel: 15,
      damage: { disabledTurns: 2 },
    });
    const friendly = makeShip({
      id: asShipId('friendly'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([enemy, friendly]);
    const pairs = getTransferEligiblePairs(state, 0);
    expect(pairs.length).toBe(1);
    expect(pairs[0].source.id).toBe('enemy');
    expect(pairs[0].canTransferFuel).toBe(true);
  });
  it('allows looting surrendered enemy ships', () => {
    const enemy = makeShip({
      id: asShipId('enemy'),
      type: 'frigate',
      owner: 1,
      originalOwner: 0,
      fuel: 15,
      control: 'surrendered',
    });
    const friendly = makeShip({
      id: asShipId('friendly'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([enemy, friendly]);
    const pairs = getTransferEligiblePairs(state, 0);
    expect(pairs.length).toBe(1);
  });
  it('blocks looting operational enemy ships', () => {
    const enemy = makeShip({
      id: asShipId('enemy'),
      type: 'frigate',
      owner: 1,
      originalOwner: 0,
      fuel: 15,
    });
    const friendly = makeShip({
      id: asShipId('friendly'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([enemy, friendly]);
    expect(getTransferEligiblePairs(state, 0)).toHaveLength(0);
  });
  it('excludes destroyed ships', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
      lifecycle: 'destroyed',
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([source, target]);
    expect(getTransferEligiblePairs(state, 0)).toHaveLength(0);
  });
});
describe('shouldEnterLogisticsPhase', () => {
  it('returns false when logistics disabled', () => {
    const s1 = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const s2 = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([s1, s2], { scenarioRules: {} });
    expect(shouldEnterLogisticsPhase(state)).toBe(false);
  });
  it('returns false when no eligible pairs', () => {
    const s1 = makeShip({
      id: asShipId('s1'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 20,
    });
    const state = makeState([s1]);
    expect(shouldEnterLogisticsPhase(state)).toBe(false);
  });
  it('returns true when eligible pairs exist', () => {
    const s1 = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const s2 = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([s1, s2]);
    expect(shouldEnterLogisticsPhase(state)).toBe(true);
  });
});
describe('processLogistics', () => {
  it('transfers fuel between ships', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'fuel',
      amount: 10,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      const src = must(result.state.ships.find((s) => s.id === 's1'));
      const tgt = must(result.state.ships.find((s) => s.id === 's2'));
      expect(src.fuel).toBe(40);
      expect(tgt.fuel).toBe(15);
      expect(result.engineEvents).toContainEqual({
        type: 'logisticsTransfersCommitted',
        playerId: 0,
        transfers: [transfer],
      });
    }
  });
  it('rejects fuel transfers to an unlimited-fuel ship', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'torch',
      owner: 0,
      originalOwner: 0,
      fuel: SHIP_STATS.torch.fuel - 10,
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'fuel',
      amount: 5,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(true);
  });
  it('transfers cargo between ships (consumes source free capacity, restores target ordnance capacity)', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'frigate',
      owner: 0,
      originalOwner: 0,
      cargoUsed: 10,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      cargoUsed: 5,
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'cargo',
      amount: 2,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      const src = must(result.state.ships.find((s) => s.id === 's1'));
      const tgt = must(result.state.ships.find((s) => s.id === 's2'));
      expect(src.cargoUsed).toBe(12);
      expect(tgt.cargoUsed).toBe(3);
    }
  });
  it('transfers passengers when passenger rescue is enabled', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'liner',
      owner: 0,
      originalOwner: 0,
      passengersAboard: 50,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'frigate',
      owner: 0,
      originalOwner: 0,
    });
    const state = makeState([source, target], {
      scenarioRules: {
        logisticsEnabled: true,
        passengerRescueEnabled: true,
      },
    });
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'passengers',
      amount: 15,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      const src = must(result.state.ships.find((s) => s.id === 's1'));
      const tgt = must(result.state.ships.find((s) => s.id === 's2'));
      expect(src.passengersAboard).toBe(35);
      expect(tgt.passengersAboard).toBe(15);
      expect(result.engineEvents).toContainEqual({
        type: 'passengersTransferred',
        fromShipId: 's1',
        toShipId: 's2',
        amount: 15,
      });
    }
  });
  it('rejects passenger transfer when rescue is not enabled', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'liner',
      owner: 0,
      originalOwner: 0,
      passengersAboard: 10,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'frigate',
      owner: 0,
      originalOwner: 0,
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'passengers',
      amount: 5,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(true);
  });
  it('counts passengers toward source free cargo capacity for cargo transfers', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      cargoUsed: 0,
      passengersAboard: 4,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'frigate',
      owner: 0,
      originalOwner: 0,
      cargoUsed: 10,
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'cargo',
      amount: 2,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(true);
  });
  it('rejects transfer exceeding source fuel', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'fuel',
      amount: 10,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(true);
  });
  it('rejects transfer exceeding target fuel capacity', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 18,
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'fuel',
      amount: 5,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(true);
  });
  it('rejects cumulative transfer plans that overdraw the source ship', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 15,
    });
    const targetA = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 0,
    });
    const targetB = makeShip({
      id: asShipId('s3'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 0,
    });
    const state = makeState([source, targetA, targetB]);
    const transfers: TransferOrder[] = [
      {
        sourceShipId: asShipId('s1'),
        targetShipId: asShipId('s2'),
        transferType: 'fuel',
        amount: 10,
      },
      {
        sourceShipId: asShipId('s1'),
        targetShipId: asShipId('s3'),
        transferType: 'fuel',
        amount: 10,
      },
    ];

    const result = processLogistics(state, 0, transfers, map);
    expect('error' in result).toBe(true);
  });
  it('rejects torch fuel transfer', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'torch',
      owner: 0,
      originalOwner: 0,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'fuel',
      amount: 5,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(true);
  });
  it('rejects when not in logistics phase', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
    });
    const state = makeState([source, target], {
      phase: 'astrogation',
    });
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'fuel',
      amount: 5,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(true);
  });
  it('rejects ships at different positions', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'tanker',
      owner: 0,
      originalOwner: 0,
      fuel: 50,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'corvette',
      owner: 0,
      originalOwner: 0,
      fuel: 5,
      position: { q: 6, r: 5 },
    });
    const state = makeState([source, target]);
    const transfer: TransferOrder = {
      sourceShipId: asShipId('s1'),
      targetShipId: asShipId('s2'),
      transferType: 'fuel',
      amount: 5,
    };
    const result = processLogistics(state, 0, [transfer], map);
    expect('error' in result).toBe(true);
  });
});
describe('skipLogistics', () => {
  it('advances past logistics phase', () => {
    const state = makeState([makeShip()]);
    const result = skipLogistics(state, 0, map);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      expect(result.state.phase).not.toBe('logistics');
    }
  });
  it('rejects when not in logistics phase', () => {
    const state = makeState([makeShip()], {
      phase: 'astrogation',
    });
    const result = skipLogistics(state, 0, map);
    expect('error' in result).toBe(true);
  });
  it('rejects wrong player', () => {
    const state = makeState([makeShip()]);
    const result = skipLogistics(state, 1, map);
    expect('error' in result).toBe(true);
  });
});

describe('Wave 1B logistics cargo conservation and validation guards', () => {
  it('prevents reducing target cargoUsed below carried orbital base mass (50)', () => {
    const source = makeShip({
      id: asShipId('s1'),
      type: 'transport',
      owner: 0,
      originalOwner: 0,
      cargoUsed: 0,
    });
    const target = makeShip({
      id: asShipId('s2'),
      type: 'transport',
      owner: 0,
      originalOwner: 0,
      baseStatus: 'carryingBase',
      cargoUsed: 50,
    });
    const state = makeState([source, target]);
    expect(getTransferEligiblePairs(state, 0)[0]?.canTransferCargo).toBeFalsy();

    const result = processLogistics(
      state,
      0,
      [
        {
          sourceShipId: asShipId('s1'),
          targetShipId: asShipId('s2'),
          transferType: 'cargo',
          amount: 10,
        },
      ],
      map,
    );
    expect('error' in result).toBe(true);
  });

  it('rejects self-transfers and transfers from emplaced orbital bases', () => {
    const ship = makeShip({
      id: asShipId('s1'),
      type: 'frigate',
      owner: 0,
      originalOwner: 0,
      cargoUsed: 10,
    });
    const emplaced = makeShip({
      id: asShipId('ob1'),
      type: 'orbitalBase',
      owner: 0,
      originalOwner: 0,
      baseStatus: 'emplaced',
      cargoUsed: 0,
    });
    const state = makeState([ship, emplaced]);

    const selfResult = processLogistics(
      state,
      0,
      [
        {
          sourceShipId: asShipId('s1'),
          targetShipId: asShipId('s1'),
          transferType: 'cargo',
          amount: 5,
        },
      ],
      map,
    );
    expect('error' in selfResult).toBe(true);

    const emplacedResult = processLogistics(
      state,
      0,
      [
        {
          sourceShipId: asShipId('ob1'),
          targetShipId: asShipId('s1'),
          transferType: 'cargo',
          amount: 5,
        },
      ],
      map,
    );
    expect('error' in emplacedResult).toBe(true);
  });
});
