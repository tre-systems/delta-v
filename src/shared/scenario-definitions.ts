import { getBodyOffset, getControlledBaseHexes } from './map-layout';
import type { ScenarioDefinition } from './types';

// Typed as a concrete object so we can derive ScenarioKey from its keys.
// satisfies ensures each value matches ScenarioDefinition without widening.
const SCENARIOS_INTERNAL = {
  biplanetary: {
    name: 'Bi-Planetary',
    tags: ['Beginner'],
    description: '1v1 corvettes race to land on the ' + "opponent's world",
    lobbyMeta: {
      beginnerFriendly: true,
      hook: 'Land on the enemy world first.',
      length: 'short',
      complexity: 'low',
      mechanics: ['1v1', 'Corvette start'],
    },
    rules: {
      randomizeStartingPlayer: true,
      planetaryDefenseEnabled: false,
    },
    players: [
      {
        ships: [
          {
            // P0 starts on Mars's NE base (-8, -6) and P1 starts on Venus's
            // SW base (-9, 9). With randomized starting player and planetary
            // defense disabled, both sides have a symmetric 8-turn racing line
            // (P0 wins when moving first, P1 wins when moving first).
            type: 'corvette',
            position: getBodyOffset('Mars', 1, -1),
            velocity: { dq: 0, dr: 0 },
          },
        ],
        targetBody: 'Venus',
        homeBody: 'Mars',
        bases: getControlledBaseHexes('Mars'),
        escapeWins: false,
      },
      {
        ships: [
          {
            type: 'corvette',
            position: getBodyOffset('Venus', -2, 2),
            velocity: { dq: 0, dr: 0 },
          },
        ],
        targetBody: 'Mars',
        homeBody: 'Venus',
        bases: getControlledBaseHexes('Venus'),
        escapeWins: false,
      },
    ],
  },

  escape: {
    name: 'Escape',
    tags: ['Asymmetric'],
    description:
      '3 pilgrim transports flee Terra ' + '— enforcers must stop them',
    lobbyMeta: {
      hook: 'Hide the pilgrims and break north.',
      length: 'medium',
      complexity: 'high',
      mechanics: ['Asymmetric', 'Hidden cargo', 'Escape edge'],
    },
    rules: {
      allowedOrdnanceTypes: ['nuke'],
      planetaryDefenseEnabled: false,
      hiddenIdentityInspection: true,
      escapeEdge: 'north',
    },
    players: [
      {
        ships: [
          {
            type: 'transport',
            position: getBodyOffset('Terra', -2, 1),
            velocity: { dq: -2, dr: 1 },
            startLanded: false,
          },
          {
            type: 'transport',
            position: getBodyOffset('Terra', -2, 1),
            velocity: { dq: -2, dr: 1 },
            startLanded: false,
          },
          {
            type: 'transport',
            position: getBodyOffset('Terra', -2, 1),
            velocity: { dq: -2, dr: 1 },
            startLanded: false,
          },
        ],
        targetBody: '',
        homeBody: 'Terra',
        bases: [],
        escapeWins: true,
        hiddenIdentity: true,
      },
      {
        ships: [
          {
            type: 'corvette',
            position: getBodyOffset('Terra', -4, 2),
            velocity: { dq: 0, dr: 0 },
            startLanded: false,
          },
          {
            type: 'corsair',
            // Patrol the northern exit corridor instead of beginning near
            // Venus, where a stationary corsair cannot physically contest
            // the transports' existing escape velocity before they leave.
            position: { q: 0, r: -8 },
            velocity: { dq: 0, dr: 0 },
            startLanded: false,
          },
        ],
        targetBody: '',
        homeBody: 'Venus',
        bases: getControlledBaseHexes('Terra', 'Venus', 'Io'),
        escapeWins: false,
      },
    ],
  },

  evacuation: {
    name: 'Belt Evacuation',
    tags: ['Escort'],
    description:
      'A crowded transport flees Ceres for Terra with corvette and frigate escorts ' +
      '— win only by landing survivors; a corsair tries to cut you off',
    lobbyMeta: {
      hook: 'Escort survivors from Ceres to Terra.',
      length: 'medium',
      complexity: 'high',
      mechanics: ['Escort', 'Passengers', 'Asymmetric'],
    },
    rules: {
      logisticsEnabled: true,
      passengerRescueEnabled: true,
      targetWinRequiresPassengers: true,
    },
    players: [
      {
        ships: [
          {
            type: 'transport',
            position: getBodyOffset('Ceres', 0, 1),
            velocity: { dq: 1, dr: 0 },
            startLanded: false,
            initialPassengers: 40,
          },
          {
            type: 'corvette',
            position: getBodyOffset('Ceres', 0, 1),
            velocity: { dq: 1, dr: 0 },
            startLanded: false,
          },
          {
            type: 'frigate',
            position: getBodyOffset('Ceres', 1, 1),
            velocity: { dq: 1, dr: 0 },
            startLanded: false,
          },
        ],
        targetBody: 'Terra',
        homeBody: 'Ceres',
        escapeWins: false,
      },
      {
        ships: [
          {
            type: 'corsair',
            position: { q: 0, r: -8 },
            velocity: { dq: 0, dr: 0 },
            startLanded: false,
          },
        ],
        targetBody: '',
        homeBody: 'Terra',
        escapeWins: false,
      },
    ],
  },

  convoy: {
    name: 'Convoy',
    tags: ['Escort'],
    description:
      'Escort a liner with colonists (and tanker) from Mars to Venus ' +
      '— transfer passengers to safety; pirates intercept',
    lobbyMeta: {
      hook: 'Move colonists through pirate interceptors.',
      length: 'medium',
      complexity: 'high',
      mechanics: ['Escort', 'Passengers', 'Logistics'],
    },
    rules: {
      logisticsEnabled: true,
      passengerRescueEnabled: true,
      targetWinRequiresPassengers: true,
    },
    players: [
      {
        ships: [
          {
            type: 'liner',
            position: { q: -9, r: -5 },
            velocity: { dq: 0, dr: 0 },
            initialPassengers: 120,
          },
          {
            type: 'tanker',
            position: { q: -9, r: -5 },
            velocity: { dq: 0, dr: 0 },
          },
          {
            type: 'frigate',
            position: { q: -9, r: -5 },
            velocity: { dq: 0, dr: 0 },
          },
        ],
        targetBody: 'Venus',
        homeBody: 'Mars',
        escapeWins: false,
      },
      {
        ships: [
          {
            type: 'corsair',
            position: { q: -9, r: 2 },
            velocity: { dq: 0, dr: 0 },
            startLanded: false,
          },
          {
            type: 'corsair',
            position: { q: -6, r: -1 },
            velocity: { dq: 0, dr: 0 },
            startLanded: false,
          },
          {
            type: 'corvette',
            position: { q: -7, r: -3 },
            velocity: { dq: 0, dr: 0 },
            startLanded: false,
          },
        ],
        targetBody: '',
        homeBody: '',
        escapeWins: false,
      },
    ],
  },

  duel: {
    name: 'Duel',
    tags: ['Combat'],
    description:
      'Frigates face off across Mercury ' +
      '— use gravity to outmaneuver your opponent',
    lobbyMeta: {
      hook: 'Outfly one frigate around Mercury.',
      length: 'short',
      complexity: 'medium',
      mechanics: ['1v1', 'Combat-heavy'],
    },
    rules: {
      planetaryDefenseEnabled: false,
      randomizeStartingPlayer: true,
      // Duel-only AI scoring: reduce combat-closing pressure so the AI
      // plays range-managed fights instead of rushing the first turn.
      // Measured in a 480-game seeded sweep to lift duel's average length
      // from ~6 to ~8 turns with seat balance intact; other scenarios are
      // unaffected because they don't set these overrides. Full weights
      // live in src/shared/ai/config.ts AI_CONFIG.hard.
      aiConfigOverrides: {
        combatClosingWeight: 0,
        combatCloseBonus: 0,
      },
    },
    startingPlayer: 1,
    players: [
      {
        ships: [
          {
            type: 'frigate',
            position: getBodyOffset('Mercury', 2, -3),
            velocity: { dq: -1, dr: 1 },
            startLanded: false,
          },
        ],
        targetBody: '',
        homeBody: 'Mercury',
        bases: [getBodyOffset('Mercury', 1, 0)],
        escapeWins: false,
      },
      {
        ships: [
          {
            type: 'frigate',
            position: getBodyOffset('Mercury', -2, 3),
            velocity: { dq: 1, dr: -1 },
            startLanded: false,
          },
        ],
        targetBody: '',
        homeBody: 'Mercury',
        bases: [getBodyOffset('Mercury', -1, 0)],
        escapeWins: false,
      },
    ],
  },

  blockade: {
    name: 'Blockade Runner',
    tags: ['Speed'],
    description: 'Packet ship races past a corvette ' + 'to reach Mars',
    lobbyMeta: {
      hook: 'Slip a packet ship through the screen.',
      length: 'short',
      complexity: 'medium',
      mechanics: ['Asymmetric', 'Landing race'],
    },
    startingPlayer: 1,
    players: [
      {
        ships: [
          {
            type: 'packet',
            position: { q: -6, r: 3 },
            velocity: { dq: 0, dr: -3 },
            startLanded: false,
          },
        ],
        targetBody: 'Mars',
        homeBody: 'Venus',
        escapeWins: false,
      },
      {
        ships: [
          {
            type: 'corvette',
            position: { q: -9, r: 1 },
            velocity: { dq: 0, dr: 0 },
            startLanded: false,
          },
        ],
        targetBody: '',
        homeBody: 'Mars',
        escapeWins: false,
      },
    ],
  },

  interplanetaryWar: {
    name: 'Interplanetary War',
    tags: ['Epic'],
    description:
      'Build your fleet with MegaCredits ' +
      '— total war across the solar system',
    lobbyMeta: {
      hook: 'Build an empire-scale fleet war.',
      length: 'long',
      complexity: 'high',
      mechanics: ['Fleet build', 'Logistics', 'Campaign-scale'],
    },
    rules: { logisticsEnabled: true },
    startingPlayer: 1,
    startingCredits: 1200,
    availableFleetPurchases: [
      'transport',
      'packet',
      'tanker',
      'corvette',
      'corsair',
      'frigate',
      'dreadnaught',
      'torch',
      'orbitalBaseCargo',
    ],
    players: [
      {
        ships: [],
        targetBody: '',
        homeBody: 'Terra',
        escapeWins: false,
      },
      {
        ships: [],
        targetBody: '',
        homeBody: 'Mars',
        escapeWins: false,
      },
    ],
  },

  fleetAction: {
    name: 'Fleet Action',
    tags: ['Fleet'],
    description: 'Build your fleet and clash ' + '— Mars vs Venus',
    lobbyMeta: {
      hook: 'Buy a battle line and force a decision.',
      length: 'long',
      complexity: 'high',
      mechanics: ['Fleet build', 'Combat-heavy'],
    },
    rules: {
      logisticsEnabled: true,
      aiConfigOverrides: {
        combatClosingWeight: 5,
        combatCloseBonus: 75,
      },
    },
    startingPlayer: 1,
    startingCredits: [520, 480],
    availableFleetPurchases: [
      'corvette',
      'corsair',
      'frigate',
      'dreadnaught',
      'torch',
    ],
    players: [
      {
        ships: [],
        targetBody: '',
        homeBody: 'Mars',
        escapeWins: false,
      },
      {
        ships: [],
        targetBody: '',
        homeBody: 'Venus',
        escapeWins: false,
      },
    ],
  },

  grandTour: {
    name: 'Grand Tour',
    tags: ['Race'],
    description:
      'Race past every inner solar-system world and Sol, then return home',
    lobbyMeta: {
      hook: 'Race the inner planets and Sol, then get home.',
      length: 'medium',
      complexity: 'medium',
      mechanics: ['No combat', 'Navigation race', 'Shared bases'],
    },
    rules: {
      combatDisabled: true,
      checkpointBodies: ['Sol', 'Mercury', 'Venus', 'Terra', 'Mars'],
      randomizeStartingPlayer: true,
      sharedBases: ['Terra', 'Venus', 'Mars', 'Callisto'],
    },
    players: [
      {
        ships: [
          {
            type: 'corvette',
            position: getBodyOffset('Terra', 2, 0),
            velocity: { dq: 0, dr: 0 },
          },
        ],
        targetBody: '',
        homeBody: 'Terra',
        escapeWins: false,
      },
      {
        ships: [
          {
            // Mars SW base (-10, -4) balances the 5-body tour timing against
            // Terra's E base (7, -5) across both starting-player orders.
            type: 'corvette',
            position: getBodyOffset('Mars', -1, 1),
            velocity: { dq: 0, dr: 0 },
          },
        ],
        targetBody: '',
        homeBody: 'Mars',
        escapeWins: false,
      },
    ],
  },
} satisfies Record<string, ScenarioDefinition>;

// Union of all scenario keys, derived from the object above.
export type ScenarioKey = keyof typeof SCENARIOS_INTERNAL;

export const SCENARIO_DISPLAY_ORDER = [
  'biplanetary',
  'duel',
  'blockade',
  'grandTour',
  'escape',
  'evacuation',
  'convoy',
  'fleetAction',
  'interplanetaryWar',
] as const satisfies readonly ScenarioKey[];

// Lunar Evacuation stays defined for replay, simulation, and agent coverage,
// but is hidden from player-facing scenario pickers while balance work continues.
export const LOBBY_SCENARIO_DISPLAY_ORDER = [
  'biplanetary',
  'duel',
  'blockade',
  'grandTour',
  'escape',
  'convoy',
  'fleetAction',
  'interplanetaryWar',
] as const satisfies readonly ScenarioKey[];

// Runtime type guard for validating untrusted scenario strings.
export const isValidScenario = (key: string): key is ScenarioKey =>
  Object.hasOwn(SCENARIOS_INTERNAL, key);

// Public reference — typed with concrete keys so SCENARIOS.biplanetary etc. work,
// but also indexable with ScenarioKey.
export const SCENARIOS: { readonly [K in ScenarioKey]: ScenarioDefinition } =
  SCENARIOS_INTERNAL;
