import { randomUUID } from 'node:crypto';
import { T1, T3 } from '@devvit/shared-types/tid.js';
import { context, redis, realtime, reddit } from '@devvit/web/server';
import type {
  BossDefeatedEvent,
  InitResponse,
  PlayerState,
  RaidSnapshot,
  RunFinishRequest,
  RunFinishResponse,
  RunOutcome,
  RunStartRequest,
  RunStartResponse,
} from '../../shared/api';

const MS_PER_DAY = 86_400_000;
// Damage is aggregated over this window, then applied by the scheduler.
const ONE_HOUR_MS = 60 * 60 * 1000;
const DAMAGE_WINDOW_MS = ONE_HOUR_MS;
const TOP_RANKS = 5;
// Fallback initial values, used only when the game has not yet seeded the boss.
const DEFAULT_HP = 5000;
const DEFAULT_SHIELD = 1000;
const REALTIME_CHANNEL = 'raid_updates';
const MAX_TURNS = 15;
const FINISHED_OUTCOMES: readonly RunOutcome[] = ['player-dead', 'enemy-dead', 'turn-limit'];

function isRunOutcome(v: unknown): v is RunOutcome {
  return FINISHED_OUTCOMES.some((o) => o === v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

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
  userId: string;
  username: string;
  status: 'started' | 'finished';
  finalDamage: number;
  outcome: RunOutcome | null;
  startHand: string[];
  bonusHand: string[];
};

const keys = {
  activeRaid: 'raid:active',
  raid: (id: string) => `raid:${id}`,
  latestDefeat: 'raid:latestDefeat',
  run: (id: string) => `run:${id}`,
  player: (userId: string) => `player:${userId}`,
  pending: (raidId: string) => `raid:${raidId}:pending`,
  statusComment: (postId: string) => `raid:${postId}:statusComment`,
};

function utcDayId(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function nextWindowBoundary(now: Date): Date {
  return new Date(Math.ceil(now.getTime() / DAMAGE_WINDOW_MS) * DAMAGE_WINDOW_MS);
}

// Human-readable label for the damage window that just closed, e.g. "18:00-19:00 UTC".
function formatClosedWindow(now: Date): string {
  const end = Math.floor(now.getTime() / DAMAGE_WINDOW_MS) * DAMAGE_WINDOW_MS;
  const start = end - DAMAGE_WINDOW_MS;
  const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  return `${hhmm(start)}-${hhmm(end)} UTC`;
}

async function readRaid(raidId: string): Promise<RaidSnapshot | null> {
  const raw = await redis.get(keys.raid(raidId));
  if (!raw) return null;
  const parsed = JSON.parse(raw) as Partial<RaidSnapshot> & { maxHp?: number; maxShield?: number };
  return normalizeRaid(raidId, parsed);
}

// Older deployments persisted a raid without initialHp/initialShield/currentShield
// or seeded. Normalize any missing/legacy fields so the client never sees undefined.
function normalizeRaid(
  raidId: string,
  r: Partial<RaidSnapshot> & { maxHp?: number; maxShield?: number },
): RaidSnapshot {
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return {
    raidId: r.raidId ?? raidId,
    bossId: typeof r.bossId === 'string' ? r.bossId : '',
    currentHp: num(r.currentHp, DEFAULT_HP),
    currentShield: num(r.currentShield, DEFAULT_SHIELD),
    initialHp: num(r.initialHp, num(r.maxHp, DEFAULT_HP)),
    initialShield: num(r.initialShield, num(r.maxShield, DEFAULT_SHIELD)),
    status: r.status === 'defeated' ? 'defeated' : 'active',
    postId: r.postId ?? '',
    subredditName: r.subredditName ?? '',
    lastAppliedAt: r.lastAppliedAt ?? new Date().toISOString(),
    seeded: r.seeded ?? true,
  };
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

const EMPTY_PLAYER: PlayerState = {
  streak: 0,
  lastRunDay: null,
  startHand: [],
  bonusHand: [],
  totalDamage: 0,
};

async function readPlayer(userId: string): Promise<PlayerState> {
  const raw = await redis.get(keys.player(userId));
  return raw ? (JSON.parse(raw) as PlayerState) : { ...EMPTY_PLAYER };
}

async function writePlayer(userId: string, player: PlayerState): Promise<void> {
  await redis.set(keys.player(userId), JSON.stringify(player));
}

function generateRaidId(): string {
  return `raid_${randomUUID()}`;
}

function buildRaidSnapshot(postId: string, subredditName: string, raidId: string): RaidSnapshot {
  return {
    raidId,
    bossId: '',
    currentHp: DEFAULT_HP,
    currentShield: DEFAULT_SHIELD,
    initialHp: DEFAULT_HP,
    initialShield: DEFAULT_SHIELD,
    status: 'active',
    postId,
    subredditName,
    lastAppliedAt: new Date().toISOString(),
    seeded: false,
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

// Self-heals the redeploy case where the onAppInstall trigger never re-fires:
// if no raid exists yet but we are inside a post, create one for that post.
async function getOrCreateActiveRaid(): Promise<RaidSnapshot> {
  try {
    return await getActiveRaid();
  } catch (err) {
    if (err instanceof RaidError && err.code === 'no-active-raid' && context.postId) {
      return await createInitialRaid(context.postId, context.subredditName ?? '');
    }
    throw err;
  }
}

export async function getInit(): Promise<InitResponse> {
  const raid = await getOrCreateActiveRaid();
  const userId = context.userId;
  const username = context.username ?? '';
  let snoovatar: string | null = context.snoovatar || null;
  if (!snoovatar && username) {
    try {
      snoovatar = (await reddit.getSnoovatarUrl(username)) || null;
    } catch {
      snoovatar = null;
    }
  }
  const player = userId ? await readPlayer(userId) : null;
  const latestDefeatRaw = await redis.get(keys.latestDefeat);
  const latestDefeat = latestDefeatRaw
    ? (JSON.parse(latestDefeatRaw) as BossDefeatedEvent)
    : null;

  // Current-window damage board: everyone who dealt damage to this raid, top 5 by HP damage.
  const pendingRaw = await redis.hGetAll(keys.pending(raid.raidId));
  const board = Object.entries(pendingRaw).map(([, raw]) => {
    const entry = JSON.parse(raw) as { damage: number; username: string };
    return { username: entry.username, damage: entry.damage };
  });
  const top5 = [...board].sort((a, b) => b.damage - a.damage).slice(0, TOP_RANKS);

  return {
    raid,
    player,
    username,
    snoovatar,
    maxTurns: MAX_TURNS,
    latestDefeat,
    realtimeChannel: REALTIME_CHANNEL,
    nextApplyAt: nextWindowBoundary(new Date()).toISOString(),
    damageBoard: { participants: board.length, top5 },
  };
}

export async function startRun(body: RunStartRequest = {}): Promise<RunStartResponse> {
  const userId = context.userId;
  const username = context.username;
  if (!userId || !username) {
    throw new RaidError('unauthenticated', 'You must be signed in to play');
  }

  const raid = await getOrCreateActiveRaid();
  if (raid.status !== 'active') {
    throw new RaidError('raid-closed', 'This raid has ended');
  }

  // The game declares the boss's identity and initial HP/shield; seed a fresh raid once.
  if (!raid.seeded && body.maxHp != null && Number.isFinite(body.maxHp) && body.maxHp > 0) {
    const bossId = typeof body.bossId === 'string' ? body.bossId.trim() : '';
    const maxShield =
      body.maxShield != null && Number.isFinite(body.maxShield)
        ? Math.max(0, body.maxShield)
        : 0;
    const startingShield =
      body.startingShield != null && Number.isFinite(body.startingShield)
        ? Math.min(maxShield, Math.max(0, body.startingShield))
        : maxShield;

    if (bossId) {
      raid.bossId = bossId;
    }
    raid.initialHp = body.maxHp;
    raid.currentHp = body.maxHp;
    raid.initialShield = maxShield;
    raid.currentShield = startingShield;
    raid.seeded = true;
    await writeRaid(raid);
  }

  const player = await readPlayer(userId);
  const streak = effectiveStreak(player, new Date());
  const runId = `run_${randomUUID()}`;
  const run: RunRecord = {
    runId,
    raidId: raid.raidId,
    userId,
    username,
    status: 'started',
    finalDamage: 0,
    outcome: null,
    startHand: player.startHand,
    bonusHand: player.bonusHand,
  };
  await writeRun(run);

  return {
    runId,
    bossId: raid.bossId,
    currentHp: raid.currentHp,
    currentShield: raid.currentShield,
    startHand: player.startHand,
    bonusHand: player.bonusHand,
    streak,
  };
}

function requireCompletedRunResult(body: RunFinishRequest): void {
  if (
    !body ||
    typeof body.runId !== 'string' ||
    !body.runId ||
    typeof body.damage !== 'number' ||
    typeof body.shieldDamage !== 'number' ||
    !isRunOutcome(body.outcome) ||
    !isStringArray(body.startHand) ||
    !isStringArray(body.bonusHand)
  ) {
    throw new RaidError('run-not-finished', 'Run is not finished or the game sent no result data');
  }
}

function validateRunDamage(hpDamage: number, shieldDamage: number): void {
  if (!Number.isFinite(hpDamage) || hpDamage < 0) {
    throw new RaidError('invalid-damage', 'Damage must be a non-negative finite number');
  }
  if (!Number.isFinite(shieldDamage) || shieldDamage < 0) {
    throw new RaidError('invalid-damage', 'Shield damage must be a non-negative finite number');
  }
}

async function updateWindowBestByHpDamage(
  raidId: string,
  userId: string,
  username: string,
  submittedHpDamage: number,
  shieldDamage: number,
): Promise<number> {
  const pendingKey = keys.pending(raidId);
  const currentRaw = await redis.hGet(pendingKey, userId);
  const currentBest: { damage: number } | null = currentRaw ? JSON.parse(currentRaw) : null;
  if (!currentBest || submittedHpDamage > currentBest.damage) {
    await redis.hSet(pendingKey, {
      [userId]: JSON.stringify({ damage: submittedHpDamage, shieldDamage, username }),
    });
    return submittedHpDamage;
  }
  return currentBest.damage;
}

// Streak = completed consecutive days beyond the first. A first run or a run
// after a missed day leaves the streak at 0; only a run on the day after the
// previous one increments it. startRun returns this effective value so a
// returning player sees their streak (and reward pick) on that day's first run.
function effectiveStreak(player: PlayerState, now: Date): number {
  const today = utcDayId(now);
  if (player.lastRunDay === today) {
    return player.streak;
  }
  const yesterday = utcDayId(new Date(now.getTime() - MS_PER_DAY));
  return player.lastRunDay === yesterday ? player.streak + 1 : 0;
}

function updatePlayerAfterRun(
  player: PlayerState,
  { damage, startHand, bonusHand }: RunFinishRequest,
  now: Date,
): PlayerState {
  const today = utcDayId(now);
  const streak = effectiveStreak(player, now);
  const previousBonus = player.bonusHand ?? [];
  return {
    ...player,
    streak,
    lastRunDay: today,
    totalDamage: player.totalDamage + damage,
    startHand,
    bonusHand: normalizeBonusHand(
      previousBonus,
      bonusHand,
      Math.max(streak, countValidIds(previousBonus)),
    ),
  };
}

// TODO: is this needed if the game client handles the hand pooling? Or better for security to keep it server-side?
function countValidIds(ids: string[] | undefined): number {
  if (!ids) {
    return 0;
  }

  let count = 0;
  for (const id of ids) {
    if (id) {
      count++;
    }
  }
  return count;
}

// The client claims streak rewards, but the server owns the invariant: a player
// never owns more bonus cards than their current streak allows, existing cards
// are never dropped by a malformed payload, and duplicate ids are ignored.
function normalizeBonusHand(
  previous: string[] | undefined,
  submitted: string[],
  maxOwned: number,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (ids: string[] | undefined) => {
    if (!ids) {
      return;
    }

    for (const id of ids) {
      if (id && !seen.has(id) && result.length < maxOwned) {
        seen.add(id);
        result.push(id);
      }
    }
  };

  add(previous);
  add(submitted);
  return result;
}

export async function finishRun(body: RunFinishRequest): Promise<RunFinishResponse> {
  const userId = context.userId;
  const username = context.username;
  if (!userId || !username) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }

  requireCompletedRunResult(body);

  const run = await readRun(body.runId);
  if (!run || run.userId !== userId) {
    throw new RaidError('run-not-found', 'Run not found or not yours');
  }
  if (run.status === 'finished') {
    const raid = await readRaid(run.raidId);
    const currentPlayer = await readPlayer(userId);
    return {
      runId: body.runId,
      status: 'duplicate',
      bestDamage: run.finalDamage,
      currentHp: raid?.currentHp ?? 0,
      currentShield: raid?.currentShield ?? 0,
      streak: currentPlayer.streak,
      totalDamage: currentPlayer.totalDamage,
    };
  }

  const { damage: submittedHpDamage, shieldDamage, outcome, startHand } = body;
  validateRunDamage(submittedHpDamage, shieldDamage);

  const raid = await readRaid(run.raidId);
  if (!raid) {
    throw new RaidError('raid-missing', 'Raid not found');
  }
  if (raid.status !== 'active') {
    run.status = 'finished';
    run.finalDamage = submittedHpDamage;
    run.outcome = outcome;
    await writeRun(run);
    const currentPlayer = await readPlayer(userId);
    return {
      runId: body.runId,
      status: 'raid-closed',
      bestDamage: 0,
      currentHp: raid.currentHp,
      currentShield: raid.currentShield,
      streak: currentPlayer.streak,
      totalDamage: currentPlayer.totalDamage,
    };
  }

  const windowBestHpDamage = await updateWindowBestByHpDamage(
    raid.raidId,
    userId,
    username,
    submittedHpDamage,
    shieldDamage,
  );

  const player = await readPlayer(userId);
  const updatedPlayer = updatePlayerAfterRun(player, body, new Date());
  await writePlayer(userId, updatedPlayer);

  run.status = 'finished';
  run.finalDamage = submittedHpDamage;
  run.outcome = outcome;
  run.startHand = startHand;
  run.bonusHand = updatedPlayer.bonusHand;
  await writeRun(run);

  return {
    runId: body.runId,
    status: 'recorded',
    bestDamage: windowBestHpDamage,
    currentHp: raid.currentHp,
    currentShield: raid.currentShield,
    streak: updatedPlayer.streak,
    totalDamage: updatedPlayer.totalDamage,
  };
}

// The pinned status comment is created once per post and then edited in place,
// so the subreddit gets one rolling leaderboard instead of a new comment per hour.
async function upsertStatusComment(postId: string, text: string): Promise<void> {
  const redisId = keys.statusComment(postId);
  const existingId = await redis.get(redisId);

  if (existingId) {
    try {
      const comment = await reddit.getCommentById(T1(existingId));
      await comment.edit({ text });
      return;
    } catch (err) {
      // Deleted by a moderator or lost with the post: fall through and repost.
      console.warn('[statusComment] edit failed, creating a replacement:', err);
    }
  }

  const comment = await reddit.submitComment({ id: T3(postId), text, runAs: 'APP' });
  await redis.set(redisId, comment.id);
  try {
    await comment.distinguish(true);
  } catch (err) {
    console.error('[statusComment] could not sticky the comment:', err);
  }
}

// Refresh an existing status comment without ever creating one, so an empty
// hour on a brand-new raid does not leave a "no damage" comment behind.
async function clearStatusComment(postId: string, text: string): Promise<void> {
  const redisId = keys.statusComment(postId);
  const existingId = await redis.get(redisId);
  if (!existingId) return;
  try {
    const comment = await reddit.getCommentById(T1(existingId));
    await comment.edit({ text });
  } catch (err) {
    console.warn('[statusComment] could not clear the comment:', err);
    await redis.del(redisId);
  }
}

// Hourly scheduler job: sum every player's best damage in the window for the
// active raid, apply HP and shield damage independently, announce a kill and
// generate a fresh raid UID when defeated, and write the closed window's
// top-5 into the post's pinned status comment. Skips entirely if no damage
// was recorded.
export async function applyPendingDamage(): Promise<{ applied: boolean }> {
  let raid: RaidSnapshot;
  try {
    raid = await getActiveRaid();
  } catch {
    return { applied: false };
  }

  const pendingKey = keys.pending(raid.raidId);
  if (raid.status !== 'active') {
    await redis.del(pendingKey);
    return { applied: false };
  }

  const pendingRaw = await redis.hGetAll(pendingKey);
  const entries = Object.entries(pendingRaw).map(([userId, raw]) => {
    const parsed = JSON.parse(raw) as { damage: number; shieldDamage: number; username: string };
    return { userId, damage: parsed.damage, shieldDamage: parsed.shieldDamage, username: parsed.username };
  });
  const windowLabel = formatClosedWindow(new Date());
  if (entries.length === 0) {
    // Refresh only an existing comment: a brand-new raid must not open with a
    // "no damage" remark pinned to the post.
    await clearStatusComment(raid.postId, `No damage was dealt ${windowLabel}.`);
    return { applied: false };
  }

  const totalDamage = entries.reduce((sum, e) => sum + e.damage, 0);
  const totalShieldDamage = entries.reduce((sum, e) => sum + e.shieldDamage, 0);
  raid.currentShield = Math.max(0, raid.currentShield - totalShieldDamage);
  raid.currentHp = Math.max(0, raid.currentHp - totalDamage);
  raid.lastAppliedAt = new Date().toISOString();

  let defeatEvent: BossDefeatedEvent | null = null;
  if (raid.currentHp <= 0) {
    raid.status = 'defeated';
    const nextRaid = buildRaidSnapshot(raid.postId, raid.subredditName, generateRaidId());
    await persistNewRaid(nextRaid);
    defeatEvent = {
      eventId: `evt_${randomUUID()}`,
      raidId: raid.raidId,
      bossId: raid.bossId,
      nextRaidId: nextRaid.raidId,
      defeatedAt: new Date().toISOString(),
    };
    await redis.set(keys.latestDefeat, JSON.stringify(defeatEvent));
  }
  await writeRaid(raid);

  // Top-5 recognition comment, edited in place as the pinned leaderboard.
  const top5 = entries.sort((a, b) => b.damage - a.damage).slice(0, TOP_RANKS);
  const lines = top5.map((e, i) => `${i + 1}. u/${e.username} — ${e.damage} dmg`);
  try {
    await upsertStatusComment(
      raid.postId,
      `Top damage dealers ${windowLabel}:\n\n${lines.join('\n')}`,
    );
  } catch (err) {
    console.error('[applyPendingDamage] comment failed:', err);
  }

  // Custom flair for the top contributors.
  if (raid.subredditName) {
    for (const [i, entry] of top5.entries()) {
      try {
        await reddit.setUserFlair({
          subredditName: raid.subredditName,
          username: entry.username,
          text: `Top ${i + 1}`,
        });
      } catch (err) {
        console.error(`[applyPendingDamage] flair failed for ${entry.username}:`, err);
      }
    }
  }

  await redis.del(pendingKey);

  if (defeatEvent) {
    await realtime.send(REALTIME_CHANNEL, defeatEvent);
  }

  return { applied: true };
}

export async function createInitialRaid(postId: string, subredditName: string): Promise<RaidSnapshot> {
  const snapshot = buildRaidSnapshot(postId, subredditName, generateRaidId());
  await persistNewRaid(snapshot);
  return snapshot;
}

// Devvit Redis cannot list keys, so a full flush is impossible. Clear every key
// the app knows about: the active raid and its pending damage, the pinned status
// comment, the defeat banner, and the calling moderator's player state. The next
// getInit() inside a post self-heals a fresh raid via getOrCreateActiveRaid().
export async function resetRaidData(): Promise<void> {
  const activeId = await redis.get(keys.activeRaid);
  const toDelete = [keys.activeRaid, keys.latestDefeat];
  const raid = activeId ? await readRaid(activeId) : null;
  if (activeId) {
    toDelete.push(keys.raid(activeId), keys.pending(activeId));
  }
  if (raid?.postId) {
    const redisId = keys.statusComment(raid.postId);
    const commentId = await redis.get(redisId);
    if (commentId) {
      try {
        const comment = await reddit.getCommentById(T1(commentId));
        await comment.delete();
      } catch (err) {
        console.warn('[resetRaidData] status comment cleanup failed:', err);
      }
    }
    toDelete.push(redisId);
  }
  if (context.userId) {
    toDelete.push(keys.player(context.userId));
  }
  await redis.del(...toDelete);
}
