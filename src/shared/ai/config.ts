export type AIDifficulty = 'easy' | 'normal' | 'hard';

// AI scoring configuration applied by `src/shared/ai/scoring.ts` and
// phase-specific AI modules. Shared defaults live in `BASE_AI_CONFIG`;
// each difficulty overrides only the knobs that actually differentiate tiers.
export interface AIDifficultyConfig {
  multiplier: number;

  // Escape
  escapeDistWeight: number;
  escapeSpeedWeight: number;
  escapeLandedPenalty: number;

  // Navigation
  navDistWeight: number;
  navTargetLandingBonus: number;
  navBaseLandingBonus: number;
  navWrongBodyPenalty: number;
  navStayLandedPenalty: number;
  navVelocityAlignWeight: number;
  navOvershootPenalty: number;
  navOvershootRange: number;
  navBrakingPenalty: number;
  navFinalApproachWeight: number;
  navImminentLandingBonus: number;
  navImminentLandingRange: number;

  // Gravity danger & deferred look-ahead
  gravityDangerPadding: number;
  gravityDangerSpeedPenalty: number;
  gravityRiskPenalty: number;
  gravityEscapeWeight: number;
  gravityNavWeight: number;
  gravityCombatProximity: number;

  // Combat positioning
  combatClosingWeight: number;
  combatCloseBonus: number;
  combatCloseRange: number;
  combatImprovementWeight: number;
  combatVelocityPenalty: number;
  combatVelocityMatchRange: number;
  combatSpeedManageRange: number;
  combatSpeedThreshold: number;
  combatSpeedDiffPenalty: number;
  combatStayLandedPenalty: number;

  // Interception
  interceptCloseRange: number;
  interceptCloseWeight: number;
  interceptCloseBonus: number;
  interceptImprovementWeight: number;
  interceptVelocityPenalty: number;
  interceptFarWeight: number;
  interceptFarBonus: number;
  interceptAssignedPenalty: number;

  // Objective + combat
  objectiveStrongWeight: number;
  objectiveWeakWeight: number;

  // Fuel seeking
  fuelSeekLandingBonus: number;
  fuelDriftBonus: number;
  fuelOverloadPenalty: number;

  // Ordnance filtering & doctrine
  torpedoRange: number;
  mineRange: number;
  ordnanceSkipChance: number;
  nukeStrengthRange: number;
  nukeMinReachProbability: number;
  willCommitNukes: boolean;

  // Map boundary avoidance
  boundaryAvoidanceThreshold: number;
  boundaryAvoidanceSeverityMultiplier: number;
  boundaryVelocityThreshold: number;
  boundaryVelocityPenalty: number;

  // Behavioral quirks & targeting
  easyRandomBurnProbability: number;
  distributeInterceptTargets: boolean;
  targetDistPenalty: number;
  targetModPenalty: number;
  targetDisabledBonus: number;
  nukeThreatBase: number;
  nukeThreatWeight: number;
  nukeThreatRange: number;
  minRollThreshold: number;
  singleAttackOnly: boolean;

  // Fleet & logistics doctrine
  maxDreadnaughts: number;
  maxTorches: number;
  allowsOrbitalBases: boolean;
  maxLogisticsTransfersPerTurn: number;
}

const BASE_AI_CONFIG: Readonly<AIDifficultyConfig> = {
  multiplier: 1.0,
  escapeDistWeight: 10,
  escapeSpeedWeight: 5,
  escapeLandedPenalty: 100,
  navDistWeight: 20,
  navTargetLandingBonus: 1000,
  navBaseLandingBonus: 500,
  navWrongBodyPenalty: 30,
  navStayLandedPenalty: 50,
  navVelocityAlignWeight: 2,
  navOvershootPenalty: 15,
  navOvershootRange: 8,
  navBrakingPenalty: 25,
  navFinalApproachWeight: 22,
  navImminentLandingBonus: 120,
  navImminentLandingRange: 1,
  gravityDangerPadding: 5,
  gravityDangerSpeedPenalty: 15,
  gravityRiskPenalty: -20,
  gravityEscapeWeight: 4,
  gravityNavWeight: 6,
  gravityCombatProximity: 5,
  combatClosingWeight: 3,
  combatCloseBonus: 40,
  combatCloseRange: 3,
  combatImprovementWeight: 5,
  combatVelocityPenalty: 2,
  combatVelocityMatchRange: 6,
  combatSpeedManageRange: 5,
  combatSpeedThreshold: 5,
  combatSpeedDiffPenalty: 3,
  combatStayLandedPenalty: 80,
  interceptCloseRange: 5,
  interceptCloseWeight: 4,
  interceptCloseBonus: 60,
  interceptImprovementWeight: 6,
  interceptVelocityPenalty: 5,
  interceptFarWeight: 3,
  interceptFarBonus: 50,
  interceptAssignedPenalty: 2,
  objectiveStrongWeight: 1.5,
  objectiveWeakWeight: 0.5,
  fuelSeekLandingBonus: 800,
  fuelDriftBonus: 0.5,
  fuelOverloadPenalty: 1,
  boundaryAvoidanceThreshold: 5,
  boundaryAvoidanceSeverityMultiplier: 25,
  boundaryVelocityThreshold: 8,
  boundaryVelocityPenalty: 20,
  easyRandomBurnProbability: 0,
  distributeInterceptTargets: false,
  torpedoRange: 8,
  mineRange: 4,
  ordnanceSkipChance: 0,
  nukeStrengthRange: 6,
  nukeMinReachProbability: 0,
  targetDistPenalty: 2,
  targetModPenalty: 3,
  targetDisabledBonus: 5,
  nukeThreatBase: 18,
  nukeThreatWeight: 8,
  nukeThreatRange: 6,
  minRollThreshold: 3,
  singleAttackOnly: false,
  maxDreadnaughts: 0,
  maxTorches: 0,
  allowsOrbitalBases: false,
  willCommitNukes: false,
  maxLogisticsTransfersPerTurn: 2,
};

export const AI_CONFIG: Readonly<
  Record<AIDifficulty, Readonly<AIDifficultyConfig>>
> = {
  easy: {
    ...BASE_AI_CONFIG,
    multiplier: 0.7,
    navFinalApproachWeight: 18,
    navImminentLandingBonus: 90,
    combatClosingWeight: 1.5,
    combatCloseBonus: 15,
    combatImprovementWeight: 3,
    easyRandomBurnProbability: 0.25,
    torpedoRange: 5,
    ordnanceSkipChance: 0.35,
    minRollThreshold: 4,
    singleAttackOnly: true,
    maxLogisticsTransfersPerTurn: 1,
  },
  normal: {
    ...BASE_AI_CONFIG,
    // Keep Normal visibly less decisive than Hard without reopening seat inversion.
    combatClosingWeight: 2,
    combatCloseBonus: 25,
    combatImprovementWeight: 3,
    combatVelocityPenalty: 1,
    fuelOverloadPenalty: 5,
    torpedoRange: 6,
    ordnanceSkipChance: 0.2,
    maxTorches: 1,
  },
  hard: {
    ...BASE_AI_CONFIG,
    multiplier: 1.5,
    navFinalApproachWeight: 28,
    navImminentLandingBonus: 160,
    combatImprovementWeight: 6,
    distributeInterceptTargets: true,
    torpedoRange: 10,
    mineRange: 6,
    nukeMinReachProbability: 0.28,
    targetDistPenalty: 1,
    targetModPenalty: 2,
    minRollThreshold: 0,
    maxDreadnaughts: 1,
    maxTorches: 1,
    allowsOrbitalBases: true,
    willCommitNukes: true,
    maxLogisticsTransfersPerTurn: 3,
  },
};

export const resolveAIConfig = (
  difficulty: AIDifficulty,
  overrides?: Partial<AIDifficultyConfig>,
): Readonly<AIDifficultyConfig> => {
  const base = AI_CONFIG[difficulty];
  return overrides ? { ...base, ...overrides } : base;
};
