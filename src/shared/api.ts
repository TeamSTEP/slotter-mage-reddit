export type ApiError = {
  error: string;
  code: string;
};

export type BossDefeatedEvent = {
  eventId: string;
  raidId: string;
  bossId: string;
  killerUsername: string;
  killerDamage: number;
  nextRaidId: string;
  nextBossId: string;
  defeatedAt: string;
};

export type RaidSnapshot = {
  raidId: string;
  dayId: string;
  bossId: string;
  seed: number;
  status: 'active' | 'defeated' | 'expired';
  maxHp: number;
  currentHp: number;
  postId: string;
  deadlineAt: string;
  dayResetAt: string;
  rulesVersion: number;
  maxDamagePerRun: number;
};

export type PlayerProgress = {
  streak: number;
  contributedToday: boolean;
  totalDamage: number;
  unlockedSymbolIds: string[];
  carryoverSymbolId: string | null;
  carryoverEligible: boolean;
  carryoverClaimed: boolean;
  flairTier: string | null;
};

export type InitResponse = {
  raid: RaidSnapshot;
  player: PlayerProgress | null;
  latestDefeat: BossDefeatedEvent | null;
  realtimeChannel: string;
};

export type RunConfig = {
  runId: string;
  raidId: string;
  dayId: string;
  bossId: string;
  seed: number;
  rulesVersion: number;
  maxDamagePerRun: number;
  loadoutSymbolIds: string[];
  sharedHpAtStart: number;
};

export type RunStartResponse = RunConfig;

export type CheckInResponse = {
  runId: string;
  status: 'checked-in' | 'already-checked-in';
  streak: number;
  unlockedSymbolId: string | null;
};

export type RunFinishRequest = {
  runId: string;
  damage: number;
  turns: number;
  outcome: 'win' | 'loss';
};

export type RunFinishResponse = {
  runId: string;
  raidId: string;
  status: 'counted' | 'already-counted' | 'duplicate' | 'raid-closed';
  damageCounted: number;
  sharedHp: number;
  killingBlow: boolean;
  defeatEvent: BossDefeatedEvent | null;
};

export type ShareRunResponse = {
  runId: string;
  status: 'shared' | 'already-shared';
  commentId: string;
};

export type CarryoverClaimRequest = {
  symbolId: string;
};

export type CarryoverClaimResponse = {
  status: 'claimed' | 'already-claimed';
  symbolId: string;
};

export type FlairSyncResponse = {
  status: 'synced';
  tier: string;
};

// Unity -> host events (carried over window.devvitBridge.send).
export type FirstSpinEvent = {
  runId: string;
};

export type RunFinishedEvent = {
  runId: string;
  damage: number;
  turns: number;
  outcome: 'win' | 'loss';
};
