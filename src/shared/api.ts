export type ApiError = {
  error: string;
  code: string;
};

export type BossDefeatedEvent = {
  eventId: string;
  raidId: string;
  bossId: string;
  nextRaidId: string | null;
  nextPostId: string | null;
  defeatedAt: string;
};

export type LastBlowInfo = {
  userId: string;
  username: string;
  snoovatar: string | null;
  damage: number;
  turnsUsed: number;
  at: string;
};

export type RaidSnapshot = {
  raidId: string;
  bossId: string;
  // Committed state, updated on sync ticks and on early lethal settlement.
  currentHp: number;
  currentShield: number;
  initialHp: number;
  initialShield: number;
  // Pending damage accumulated in the current window (not yet committed to currentHp/Shield).
  pendingHp: number;
  pendingShield: number;
  status: 'active' | 'defeated';
  postId: string;
  subredditName: string;
  lastAppliedAt: string;
  seeded: boolean;
  defeatedAt: string | null;
  lastBlow: LastBlowInfo | null;
  nextPostId: string | null;
  prevPostId: string | null;
  finalizePending: boolean;
};

export type RaidTuning = {
  syncIntervalMs: number;
  turnBonusPoints: number;
};

export type PlayerState = {
  streak: number;
  lastRunDay: string | null;
  startHand: string[];
  bonusHand: string[];
  totalDamage: number;
  /** The raid the player last started a run in; used to detect a raid transition for carry-over. */
  lastRaidId: string | null;
};

export type DamageBoardEntry = {
  username: string;
  snoovatar: string | null;
  hpDamage: number;
  shieldDamage: number;
  damage: number;
  bestTurns: number;
  score: number;
};

export type InitResponse = {
  raid: RaidSnapshot;
  player: PlayerState | null;
  username: string;
  snoovatar: string | null;
  maxTurns: number;
  latestDefeat: BossDefeatedEvent | null;
  /** Post of the newest active raid when it differs from the viewed raid; otherwise null. */
  latestPostId: string | null;
  realtimeChannel: string;
  nextApplyAt: string;
  tuning: RaidTuning;
  damageBoard: {
    participants: number;
    top5: DamageBoardEntry[];
    all: DamageBoardEntry[];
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
  /** Reward catalog version the game build was exported with (see reward-catalog). */
  catalogVersion?: string;
};

export type RunStartResponse = {
  runId: string;
  bossId: string;
  currentHp: number;
  currentShield: number;
  startHand: string[];
  bonusHand: string[];
  streak: number;
  /** Present when the player must choose one bonus card to carry over before the run starts. */
  carryOver?: { cards: string[] };
};

export type CarryOverRequest = {
  cardId: string;
};

export type CarryOverResponse = {
  bonusHand: string[];
};

/** Unity -> host: no offered carry-over card could be resolved; start without one. */
export type CarryOverSkippedEvent = Record<string, never>;

export type RunOutcome = 'player-dead' | 'enemy-dead' | 'turn-limit';

export type RunFinishRequest = {
  runId: string;
  damage: number;
  shieldDamage: number;
  outcome: RunOutcome;
  // The Unity game omits startHand; the server falls back to the hand snapshotted
  // on the RunRecord at run start when this field is absent.
  startHand?: string[];
  bonusHand: string[];
  turnsUsed?: number;
  /** Reward catalog version the game build was exported with. */
  catalogVersion?: string;
};

export type RunFinishResponse = {
  runId: string;
  status: 'recorded' | 'duplicate' | 'raid-closed';
  bestDamage: number;
  currentHp: number;
  currentShield: number;
  pendingHp: number;
  pendingShield: number;
  raidStatus: 'active' | 'defeated';
  killedBoss: boolean;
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
  /** Reward catalog version this game build was exported with. */
  catalogVersion?: string;
};

export type RunFinishedEvent = {
  runId: string;
  damage: number;
  shieldDamage: number;
  outcome: RunOutcome;
  // Unity omits this field; the server falls back to the stored run snapshot.
  startHand?: string[];
  bonusHand: string[];
  turnsUsed?: number;
  /** Reward catalog version this game build was exported with. */
  catalogVersion?: string;
};

// Unity -> host: the player left the run-end screen. The host should close the
// game view and render the run results.
export type ExitRequestedEvent = {
  runId: string;
  damage: number;
  shieldDamage: number;
  outcome: RunOutcome;
};

// Host -> Unity: ask the player to choose one bonus card to carry over.
export type CarryOverPromptPayload = {
  cards: string[];
  streak: number;
};

// Unity -> host: the player chose which bonus card to keep.
export type CarryOverSelectedEvent = {
  cardId: string;
};
