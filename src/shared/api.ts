export type ApiError = {
  error: string;
  code: string;
};

export type BossDefeatedEvent = {
  eventId: string;
  raidId: string;
  bossId: string;
  nextRaidId: string;
  defeatedAt: string;
};

export type RaidSnapshot = {
  raidId: string;
  bossId: string;
  // Live state, updated hourly by the scheduler. No hardcoded max: the
  // game declares the initial values and the server tracks the rest.
  currentHp: number;
  currentShield: number;
  initialHp: number;
  initialShield: number;
  status: 'active' | 'defeated';
  postId: string;
  subredditName: string;
  lastAppliedAt: string;
  seeded: boolean;
};

export type PlayerState = {
  streak: number;
  lastRunDay: string | null;
  startHand: string[];
  bonusHand: string[];
  totalDamage: number;
};

export type DamageBoardEntry = {
  username: string;
  damage: number;
};

export type InitResponse = {
  raid: RaidSnapshot;
  player: PlayerState | null;
  username: string;
  snoovatar: string | null;
  maxTurns: number;
  latestDefeat: BossDefeatedEvent | null;
  realtimeChannel: string;
  nextApplyAt: string;
  damageBoard: {
    participants: number;
    top5: DamageBoardEntry[];
  };
};

// Host -> Unity payloads (carried over unityInstance.SendMessage).
export type PlayerProfilePayload = {
  username: string;
  snoovatar: string;
  maxTurns: number;
};

export type RunStartRequest = {
  // The game declares the boss's identity and initial HP/shield; the server
  // uses these to seed a fresh raid once. Ignored once the raid is already seeded.
  bossId?: string;
  maxHp?: number;
  maxShield?: number;
  startingShield?: number;
};

export type RunStartResponse = {
  runId: string;
  bossId: string;
  currentHp: number;
  currentShield: number;
  startHand: string[];
  bonusHand: string[];
  streak: number;
};

export type RunOutcome = 'player-dead' | 'enemy-dead' | 'turn-limit';

export type RunFinishRequest = {
  runId: string;
  damage: number;
  shieldDamage: number;
  outcome: RunOutcome;
  startHand: string[];
  bonusHand: string[];
};

export type RunFinishResponse = {
  runId: string;
  status: 'recorded' | 'duplicate' | 'raid-closed';
  bestDamage: number;
  currentHp: number;
  currentShield: number;
  /** Player's streak after this finish. Unchanged for duplicate and raid-closed. */
  streak: number;
  /** Player's lifetime damage after this finish. */
  totalDamage: number;
};

// Unity -> host events (carried over window.devvitBridge.send).
export type ReadyEvent = {
  bossId: string;
  maxHp: number;
  maxShield: number;
  startingShield: number;
};

export type RunFinishedEvent = {
  runId: string;
  damage: number;
  shieldDamage: number;
  outcome: RunOutcome;
  startHand: string[];
  bonusHand: string[];
};

// Unity -> host: the player left the run-end screen. The host should close the
// game view and render the run results.
export type ExitRequestedEvent = {
  runId: string;
  damage: number;
  shieldDamage: number;
  outcome: RunOutcome;
};
