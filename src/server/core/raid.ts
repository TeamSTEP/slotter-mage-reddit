import { context, redis, realtime, reddit } from '@devvit/web/server';
import type {
  BossDefeatedEvent,
  CheckInResponse,
  InitResponse,
  PlayerProgress,
  RaidSnapshot,
  RunFinishResponse,
  RunStartResponse,
  ShareRunResponse,
  CarryoverClaimResponse,
  FlairSyncResponse,
} from '../../shared/api';

const MS_PER_DAY = 86_400_000;
const DAY_DURATION_MS = 12 * 60 * 60 * 1000;
const RAID_DURATION_MS = 3 * MS_PER_DAY;
const RULES_VERSION = 1;
const MAX_DAMAGE_PER_RUN = 500;
const RAID_MAX_HP = 5000;
const BASE_LOADOUT = ['symbol_fire', 'symbol_leaf', 'symbol_drop'];
const STREAK_REWARDS = ['symbol_thorn', 'symbol_blaze', 'symbol_frost', 'symbol_venom'];
const REALTIME_CHANNEL = 'raid_updates';

export class RaidError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RaidError';
  }
}

type RunRecord = {
  runId: string;
  raidId: string;
  dayId: string;
  userId: string;
  username: string;
  postId: string;
  bossId: string;
  seed: number;
  rulesVersion: number;
  maxDamagePerRun: number;
  loadoutSymbolIds: string[];
  sharedHpAtStart: number;
  status: 'started' | 'finished';
  checkedIn: boolean;
  damage: number | null;
  turns: number | null;
  outcome: 'win' | 'loss' | null;
  damageCounted: number;
  killingBlow: boolean;
  commentId: string | null;
};

const keys = {
  activeRaid: 'raid:active',
  raid: (id: string) => `raid:${id}`,
  nextSeq: 'raid:seq',
  latestDefeat: 'raid:latestDefeat',
  run: (id: string) => `run:${id}`,
  player: (userId: string) => `player:${userId}`,
  dayStreak: (userId: string, dayId: string) => `streak:${userId}:${dayId}`,
};

function utcDayId(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function isoPlus(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

async function readRaid(raidId: string): Promise<RaidSnapshot | null> {
  const raw = await redis.get(keys.raid(raidId));
  return raw ? (JSON.parse(raw) as RaidSnapshot) : null;
}

async function writeRaid(raid: RaidSnapshot): Promise<void> {
  await redis.set(keys.raid(raid.raidId), JSON.stringify(raid));
}

async function readRun(runId: string): Promise<RunRecord | null> {
  const raw = await redis.get(keys.run(runId));
  return raw ? (JSON.parse(raw) as RunRecord) : null;
}

async function writeRun(run: RunRecord): Promise<void> {
  await redis.set(keys.run(run.runId), JSON.stringify(run));
}

const EMPTY_PLAYER: PlayerProgress = {
  streak: 0,
  contributedToday: false,
  totalDamage: 0,
  unlockedSymbolIds: [],
  carryoverSymbolId: null,
  carryoverEligible: false,
  carryoverClaimed: false,
  flairTier: null,
};

async function readPlayer(userId: string): Promise<PlayerProgress> {
  const raw = await redis.get(keys.player(userId));
  return raw ? (JSON.parse(raw) as PlayerProgress) : { ...EMPTY_PLAYER };
}

async function writePlayer(userId: string, player: PlayerProgress): Promise<void> {
  await redis.set(keys.player(userId), JSON.stringify(player));
}

function bossIdForSequence(seq: number): string {
  const bosses = ['ember_wyrm', 'frost_hydra', 'thorn_colossus', 'void_stalker'];
  return bosses[(seq - 1) % bosses.length] ?? 'ember_wyrm';
}

function seedForRaid(raidId: string, dayId: string): number {
  let hash = 0x811c9dc5;
  const input = `${raidId}:${dayId}`;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return Math.abs(hash) % 2_000_000_000;
}

async function nextRaidSequence(): Promise<number> {
  return redis.incrBy(keys.nextSeq, 1);
}

function buildRaidSnapshot(postId: string, seq: number): RaidSnapshot {
  const raidId = `raid_${seq}`;
  const dayId = utcDayId(new Date());
  return {
    raidId,
    dayId,
    bossId: bossIdForSequence(seq),
    seed: seedForRaid(raidId, dayId),
    status: 'active',
    maxHp: RAID_MAX_HP,
    currentHp: RAID_MAX_HP,
    postId,
    deadlineAt: isoPlus(RAID_DURATION_MS),
    dayResetAt: isoPlus(DAY_DURATION_MS),
    rulesVersion: RULES_VERSION,
    maxDamagePerRun: MAX_DAMAGE_PER_RUN,
  };
}

async function persistNewRaid(snapshot: RaidSnapshot): Promise<void> {
  await writeRaid(snapshot);
  await redis.set(keys.activeRaid, snapshot.raidId);
}

async function getActiveRaid(): Promise<RaidSnapshot> {
  const activeId = await redis.get(keys.activeRaid);
  if (!activeId) {
    throw new RaidError('no-active-raid', 'No active raid. A moderator must create a post first.');
  }
  const raid = await readRaid(activeId);
  if (!raid) {
    throw new RaidError('raid-missing', `Active raid ${activeId} not found`);
  }
  return raid;
}

// Self-heals the common case where the app is already installed and the
// onAppInstall trigger never re-fires on upgrade: if no raid exists yet but we
// are inside a post, create one for that post.
async function getOrCreateActiveRaid(): Promise<RaidSnapshot> {
  try {
    return await getActiveRaid();
  } catch (err) {
    if (err instanceof RaidError && err.code === 'no-active-raid' && context.postId) {
      return await createInitialRaid(context.postId);
    }
    throw err;
  }
}

export async function getInit(): Promise<InitResponse> {
  const raid = await getOrCreateActiveRaid();
  const userId = context.userId;
  const player = userId ? await readPlayer(userId) : null;
  const latestDefeatRaw = await redis.get(keys.latestDefeat);
  const latestDefeat = latestDefeatRaw
    ? (JSON.parse(latestDefeatRaw) as BossDefeatedEvent)
    : null;

  const today = utcDayId(new Date());
  if (raid.dayId !== today) {
    raid.dayId = today;
    raid.seed = seedForRaid(raid.raidId, today);
    raid.dayResetAt = isoPlus(DAY_DURATION_MS);
    await writeRaid(raid);
  }

  return { raid, player, latestDefeat, realtimeChannel: REALTIME_CHANNEL };
}

export async function startRun(): Promise<RunStartResponse> {
  const userId = context.userId;
  const username = context.username;
  if (!userId || !username) {
    throw new RaidError('unauthenticated', 'You must be signed in to play');
  }

  const raid = await getActiveRaid();
  if (raid.status !== 'active') {
    throw new RaidError('raid-closed', 'This raid has ended');
  }

  const player = await readPlayer(userId);
  const loadout = [...BASE_LOADOUT, ...player.unlockedSymbolIds];
  if (player.carryoverSymbolId && !loadout.includes(player.carryoverSymbolId)) {
    loadout.push(player.carryoverSymbolId);
  }

  const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const run: RunRecord = {
    runId,
    raidId: raid.raidId,
    dayId: raid.dayId,
    userId,
    username,
    postId: raid.postId,
    bossId: raid.bossId,
    seed: raid.seed,
    rulesVersion: raid.rulesVersion,
    maxDamagePerRun: raid.maxDamagePerRun,
    loadoutSymbolIds: loadout,
    sharedHpAtStart: raid.currentHp,
    status: 'started',
    checkedIn: false,
    damage: null,
    turns: null,
    outcome: null,
    damageCounted: 0,
    killingBlow: false,
    commentId: null,
  };
  await writeRun(run);

  return {
    runId,
    raidId: raid.raidId,
    dayId: raid.dayId,
    bossId: raid.bossId,
    seed: raid.seed,
    rulesVersion: raid.rulesVersion,
    maxDamagePerRun: raid.maxDamagePerRun,
    loadoutSymbolIds: loadout,
    sharedHpAtStart: raid.currentHp,
  };
}

export async function checkIn(runId: string): Promise<CheckInResponse> {
  const userId = context.userId;
  if (!userId) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }
  const run = await readRun(runId);
  if (!run || run.userId !== userId) {
    throw new RaidError('run-not-found', 'Run not found or not yours');
  }
  if (run.status !== 'started') {
    throw new RaidError('run-finished', 'Run already finished');
  }

  const streakKey = keys.dayStreak(userId, run.dayId);
  const alreadyCheckedIn = await redis.get(streakKey);
  if (alreadyCheckedIn) {
    return {
      runId,
      status: 'already-checked-in',
      streak: parseInt(alreadyCheckedIn, 10),
      unlockedSymbolId: null,
    };
  }

  const player = await readPlayer(userId);
  const newStreak = player.streak + 1;
  player.streak = newStreak;
  const rewardIndex = Math.min(newStreak - 1, STREAK_REWARDS.length - 1);
  const unlockedSymbolId = STREAK_REWARDS[rewardIndex];
  if (unlockedSymbolId && !player.unlockedSymbolIds.includes(unlockedSymbolId)) {
    player.unlockedSymbolIds.push(unlockedSymbolId);
  }
  await writePlayer(userId, player);
  await redis.set(streakKey, String(newStreak));

  run.checkedIn = true;
  await writeRun(run);

  return { runId, status: 'checked-in', streak: newStreak, unlockedSymbolId: unlockedSymbolId ?? null };
}

export async function finishRun(
  runId: string,
  damage: number,
  turns: number,
  outcome: 'win' | 'loss',
): Promise<RunFinishResponse> {
  const userId = context.userId;
  const username = context.username;
  if (!userId || !username) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }

  const run = await readRun(runId);
  if (!run || run.userId !== userId) {
    throw new RaidError('run-not-found', 'Run not found or not yours');
  }
  if (run.status === 'finished') {
    const raid = await readRaid(run.raidId);
    return {
      runId,
      raidId: run.raidId,
      status: 'duplicate',
      damageCounted: run.damageCounted,
      sharedHp: raid?.currentHp ?? 0,
      killingBlow: run.killingBlow,
      defeatEvent: null,
    };
  }

  if (!Number.isFinite(damage) || damage < 0) {
    throw new RaidError('invalid-damage', 'Damage must be a non-negative finite number');
  }

  const raid = await readRaid(run.raidId);
  if (!raid) {
    throw new RaidError('raid-missing', 'Raid not found');
  }

  if (raid.status !== 'active') {
    run.status = 'finished';
    run.damage = damage;
    run.turns = turns;
    run.outcome = outcome;
    run.damageCounted = 0;
    await writeRun(run);
    return {
      runId,
      raidId: run.raidId,
      status: 'raid-closed',
      damageCounted: 0,
      sharedHp: raid.currentHp,
      killingBlow: false,
      defeatEvent: null,
    };
  }

  const damageCounted = Math.min(damage, run.maxDamagePerRun, raid.currentHp);
  const newHp = Math.max(0, raid.currentHp - damageCounted);
  const killingBlow = newHp === 0 && raid.currentHp > 0;

  raid.currentHp = newHp;
  let defeatEvent: BossDefeatedEvent | null = null;

  if (killingBlow) {
    raid.status = 'defeated';
    await writeRaid(raid);

    const nextSeq = await nextRaidSequence();
    const nextRaid = buildRaidSnapshot(raid.postId, nextSeq);
    await persistNewRaid(nextRaid);

    defeatEvent = {
      eventId: `evt_${runId}`,
      raidId: raid.raidId,
      bossId: raid.bossId,
      killerUsername: username,
      killerDamage: damageCounted,
      nextRaidId: nextRaid.raidId,
      nextBossId: nextRaid.bossId,
      defeatedAt: new Date().toISOString(),
    };
    await redis.set(keys.latestDefeat, JSON.stringify(defeatEvent));
  } else {
    await writeRaid(raid);
  }

  const player = await readPlayer(userId);
  player.totalDamage += damageCounted;
  player.contributedToday = true;
  await writePlayer(userId, player);

  run.status = 'finished';
  run.damage = damage;
  run.turns = turns;
  run.outcome = outcome;
  run.damageCounted = damageCounted;
  run.killingBlow = killingBlow;
  await writeRun(run);

  if (defeatEvent) {
    await realtime.send(REALTIME_CHANNEL, defeatEvent);
  }

  return {
    runId,
    raidId: run.raidId,
    status: 'counted',
    damageCounted,
    sharedHp: newHp,
    killingBlow,
    defeatEvent,
  };
}

export async function shareRun(runId: string): Promise<ShareRunResponse> {
  const userId = context.userId;
  if (!userId) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }
  const run = await readRun(runId);
  if (!run || run.userId !== userId) {
    throw new RaidError('run-not-found', 'Run not found or not yours');
  }
  if (run.status !== 'finished') {
    throw new RaidError('run-not-finished', 'Finish the run before sharing');
  }
  if (run.commentId) {
    return { runId, status: 'already-shared', commentId: run.commentId };
  }

  const comment = await reddit.submitComment({
    id: run.postId as `t3_${string}`,
    text: `I dealt ${run.damageCounted} damage to ${run.bossId} in ${run.turns} turns!`,
    runAs: 'USER',
  });

  run.commentId = comment.id;
  await writeRun(run);
  return { runId, status: 'shared', commentId: comment.id };
}

export async function claimCarryover(symbolId: string): Promise<CarryoverClaimResponse> {
  const userId = context.userId;
  if (!userId) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }
  const player = await readPlayer(userId);
  if (!player.carryoverEligible) {
    throw new RaidError('not-eligible', 'You are not eligible for a carryover reward');
  }
  if (player.carryoverClaimed) {
    return { status: 'already-claimed', symbolId: player.carryoverSymbolId ?? symbolId };
  }
  if (!player.unlockedSymbolIds.includes(symbolId) && !BASE_LOADOUT.includes(symbolId)) {
    throw new RaidError('invalid-symbol', 'That symbol is not in your collection');
  }
  player.carryoverSymbolId = symbolId;
  player.carryoverClaimed = true;
  await writePlayer(userId, player);
  return { status: 'claimed', symbolId };
}

export async function syncFlair(): Promise<FlairSyncResponse> {
  const userId = context.userId;
  const username = context.username;
  const subredditName = context.subredditName;
  if (!userId || !username || !subredditName) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }
  const player = await readPlayer(userId);
  const tier = `streak_${player.streak}`;
  player.flairTier = tier;
  await writePlayer(userId, player);

  await reddit.setUserFlair({
    subredditName,
    username,
    text: `${player.streak} day streak`,
  });

  return { status: 'synced', tier };
}

export async function createInitialRaid(postId: string): Promise<RaidSnapshot> {
  const seq = await nextRaidSequence();
  const snapshot = buildRaidSnapshot(postId, seq);
  await persistNewRaid(snapshot);
  return snapshot;
}
