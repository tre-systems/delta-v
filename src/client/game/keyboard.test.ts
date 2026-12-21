import { describe, expect, it } from 'vitest';

import { deriveKeyboardAction, type KeyboardShortcutContext } from './keyboard';
import type { ClientState } from './phase';

const createContext = (
  overrides: Partial<KeyboardShortcutContext> = {},
): KeyboardShortcutContext => {
  return {
    state: 'menu',
    hasGameState: false,
    typingInInput: false,
    selectedShipId: null,
    selectedShipCanOverload: false,
    selectedShipBurnDirection: null,
    selectedShipOverloadDirection: null,
    selectedShipWeakGravityChoices: null,
    combatTargetId: null,
    torpedoAccelActive: false,
    torpedoAccelDirection: null,
    torpedoAccelSteps: null,
    allShipsAcknowledged: false,
    allOrdnanceShipsAcknowledged: false,
    hasSelectedShip: false,
    ...overrides,
  };
};

const actionFor = (
  key: string,
  overrides: Partial<KeyboardShortcutContext> = {},
  shiftKey = false,
  code?: string,
) => {
  return deriveKeyboardAction(createContext(overrides), {
    key,
    shiftKey,
    ...(code ? { code } : {}),
  });
};

describe('game-client-keyboard', () => {
  it('ignores shortcuts while typing in an input', () => {
    expect(
      actionFor('Enter', {
        typingInInput: true,
        state: 'playing_astrogation',
      }),
    ).toEqual({
      kind: 'none',
      preventDefault: false,
    });
  });

  it('cycles ships with tab in playable ship-selection states', () => {
    const states: ClientState[] = [
      'playing_astrogation',
      'playing_ordnance',
      'playing_combat',
    ];

    for (const state of states) {
      expect(actionFor('Tab', { state, hasGameState: true })).toEqual({
        kind: 'cycleShip',
        preventDefault: true,
        direction: 1,
      });

      expect(actionFor('Tab', { state, hasGameState: true }, true)).toEqual({
        kind: 'cycleShip',
        preventDefault: true,
        direction: -1,
      });
    }
  });

  it('prioritizes combat target and torpedo cancel on escape', () => {
    expect(actionFor('Escape', { combatTargetId: 'enemy-1' })).toEqual({
      kind: 'clearCombatSelection',
      preventDefault: false,
    });

    expect(actionFor('Escape', { torpedoAccelActive: true })).toEqual({
      kind: 'clearTorpedoAcceleration',
      preventDefault: false,
    });

    expect(actionFor('Escape')).toEqual({
      kind: 'deselectShip',
      preventDefault: false,
    });
  });

  it('cycles combat targets with bracket keys during combat', () => {
    expect(actionFor('[', { state: 'playing_combat' })).toEqual({
      kind: 'cycleCombatTarget',
      preventDefault: true,
      direction: -1,
    });

    expect(actionFor(']', { state: 'playing_combat' })).toEqual({
      kind: 'cycleCombatTarget',
      preventDefault: true,
      direction: 1,
    });
  });

  it('cycles combat attackers with brace keys during combat', () => {
    expect(actionFor('{', { state: 'playing_combat' })).toEqual({
      kind: 'cycleCombatAttacker',
      preventDefault: true,
      direction: -1,
    });

    expect(actionFor('}', { state: 'playing_combat' })).toEqual({
      kind: 'cycleCombatAttacker',
      preventDefault: true,
      direction: 1,
    });
  });

  it('routes enter and space by phase', () => {
    expect(
      actionFor('Enter', {
        state: 'playing_astrogation',
        allShipsAcknowledged: true,
      }),
    ).toEqual({
      kind: 'confirmOrders',
      preventDefault: true,
    });

    expect(
      actionFor('Enter', {
        state: 'playing_astrogation',
        hasSelectedShip: true,
      }),
    ).toEqual({
      kind: 'skipShipBurn',
      preventDefault: true,
    });

    expect(
      actionFor(' ', {
        state: 'playing_ordnance',
        allOrdnanceShipsAcknowledged: true,
      }),
    ).toEqual({
      kind: 'confirmOrdnance',
      preventDefault: true,
    });

    expect(
      actionFor('Enter', {
        state: 'playing_combat',
        combatTargetId: 'enemy-1',
      }),
    ).toEqual({
      kind: 'confirmSingleAttack',
      preventDefault: true,
    });

    expect(actionFor('Enter', { state: 'playing_combat' })).toEqual({
      kind: 'endCombat',
      preventDefault: true,
    });
  });

  it('routes phase-specific hotkeys for ordnance, burn selection, and combat strength', () => {
    expect(actionFor('n', { state: 'playing_ordnance' })).toEqual({
      kind: 'launchOrdnance',
      preventDefault: false,
      ordnanceType: 'mine',
    });

    expect(actionFor('5', { state: 'playing_astrogation' })).toEqual({
      kind: 'setBurnDirection',
      preventDefault: false,
      direction: 4,
    });

    expect(
      actionFor('!', {
        state: 'playing_astrogation',
        selectedShipId: 'ship-0',
        selectedShipCanOverload: true,
        selectedShipBurnDirection: 4,
      }),
    ).toEqual({
      kind: 'setOverloadDirection',
      preventDefault: false,
      shipId: 'ship-0',
      direction: 0,
    });

    expect(
      actionFor('!', {
        state: 'playing_astrogation',
        selectedShipId: 'ship-0',
        selectedShipCanOverload: true,
        selectedShipBurnDirection: 4,
        selectedShipOverloadDirection: 0,
      }),
    ).toEqual({
      kind: 'setOverloadDirection',
      preventDefault: false,
      shipId: 'ship-0',
      direction: null,
    });

    expect(
      actionFor('g', {
        state: 'playing_astrogation',
        selectedShipId: 'ship-0',
        selectedShipWeakGravityChoices: { '10,-7': true },
      }),
    ).toEqual({
      kind: 'setWeakGravityChoices',
      preventDefault: false,
      shipId: 'ship-0',
      choices: { '10,-7': true },
    });

    expect(actionFor('0', { state: 'playing_astrogation' })).toEqual({
      kind: 'clearSelectedBurn',
      preventDefault: false,
    });

    expect(actionFor('0', { state: 'playing_combat' })).toEqual({
      kind: 'resetCombatStrength',
      preventDefault: false,
    });

    expect(actionFor('+', { state: 'playing_combat' })).toEqual({
      kind: 'zoomCamera',
      preventDefault: false,
      factor: 1.15,
    });

    expect(actionFor('-', { state: 'playing_combat' })).toEqual({
      kind: 'zoomCamera',
      preventDefault: false,
      factor: 0.87,
    });
  });

  it('matches Shift+1..6 via event.code for overload and never leaks to regular burns', () => {
    expect(
      actionFor(
        '1',
        {
          state: 'playing_astrogation',
          selectedShipId: 'ship-0',
          selectedShipCanOverload: true,
          selectedShipBurnDirection: 0,
        },
        true,
        'Digit1',
      ),
    ).toEqual({
      kind: 'setOverloadDirection',
      preventDefault: false,
      shipId: 'ship-0',
      direction: 0,
    });

    expect(
      actionFor(
        '2',
        {
          state: 'playing_astrogation',
          selectedShipId: 'ship-0',
          selectedShipCanOverload: false,
          selectedShipBurnDirection: null,
        },
        true,
        'Digit2',
      ),
    ).toEqual({
      kind: 'none',
      preventDefault: false,
    });
  });

  it('wires 1-6 to cycle torpedo boost direction during ordnance', () => {
    expect(
      actionFor('3', {
        state: 'playing_ordnance',
        hasSelectedShip: true,
        torpedoAccelDirection: null,
        torpedoAccelSteps: null,
      }),
    ).toEqual({
      kind: 'setTorpedoAccel',
      preventDefault: false,
      direction: 2,
      steps: 1,
    });

    expect(
      actionFor('3', {
        state: 'playing_ordnance',
        hasSelectedShip: true,
        torpedoAccelDirection: 2,
        torpedoAccelSteps: 1,
      }),
    ).toEqual({
      kind: 'setTorpedoAccel',
      preventDefault: false,
      direction: 2,
      steps: 2,
    });

    expect(
      actionFor('3', {
        state: 'playing_ordnance',
        hasSelectedShip: true,
        torpedoAccelDirection: 2,
        torpedoAccelSteps: 2,
      }),
    ).toEqual({
      kind: 'setTorpedoAccel',
      preventDefault: false,
      direction: null,
      steps: null,
    });
  });

  it('keeps S panning the camera and binds X to skip ship in astrogation and ordnance', () => {
    expect(actionFor('s', { state: 'playing_astrogation' })).toEqual({
      kind: 'panCamera',
      preventDefault: false,
      dx: 0,
      dy: -40,
    });
    expect(actionFor('s', { state: 'playing_ordnance' })).toEqual({
      kind: 'panCamera',
      preventDefault: false,
      dx: 0,
      dy: -40,
    });
    expect(actionFor('x', { state: 'playing_astrogation' })).toEqual({
      kind: 'skipShipBurn',
      preventDefault: true,
    });
    expect(actionFor('x', { state: 'playing_ordnance' })).toEqual({
      kind: 'skipOrdnanceShip',
      preventDefault: true,
    });
  });

  it('gates focus and log shortcuts on game state presence', () => {
    expect(
      actionFor('e', {
        state: 'playing_ordnance',
        hasGameState: true,
      }),
    ).toEqual({
      kind: 'focusNearestEnemy',
      preventDefault: false,
    });

    expect(
      actionFor('h', {
        state: 'playing_opponentTurn',
        hasGameState: true,
      }),
    ).toEqual({
      kind: 'focusOwnFleet',
      preventDefault: false,
    });

    expect(actionFor('l', { hasGameState: true })).toEqual({
      kind: 'toggleLog',
      preventDefault: false,
    });

    expect(actionFor('l')).toEqual({
      kind: 'none',
      preventDefault: false,
    });
  });

  it('maps E and H to fleet focus targets while waiting on opponent turn', () => {
    expect(
      actionFor('e', { state: 'playing_opponentTurn', hasGameState: true }),
    ).toEqual({ kind: 'focusNearestEnemy', preventDefault: false });
    expect(
      actionFor('h', { state: 'playing_opponentTurn', hasGameState: true }),
    ).toEqual({ kind: 'focusOwnFleet', preventDefault: false });
  });

  it('keeps movement, zoom, help, and mute shortcuts available globally', () => {
    expect(actionFor('w')).toEqual({
      kind: 'panCamera',
      preventDefault: false,
      dx: 0,
      dy: 40,
    });

    expect(actionFor('ArrowLeft')).toEqual({
      kind: 'panCamera',
      preventDefault: false,
      dx: 40,
      dy: 0,
    });

    expect(actionFor('+')).toEqual({
      kind: 'zoomCamera',
      preventDefault: false,
      factor: 1.15,
    });

    expect(actionFor('/')).toEqual({
      kind: 'toggleHelp',
      preventDefault: false,
    });

    expect(actionFor('m')).toEqual({
      kind: 'toggleMute',
      preventDefault: false,
    });
  });
});
