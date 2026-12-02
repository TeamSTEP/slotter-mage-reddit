import { randomUUID } from 'node:crypto';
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
};

function utcDayId(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function nextWindowBoundary(now: Date): Date {
  return new Date(Math.ceil(now.getTime() / DAMAGE_WINDOW_MS) * DAMAGE_WINDOW_MS);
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
    streak: player.streak,
  };
}

export async function finishRun(body: RunFinishRequest): Promise<RunFinishResponse> {
  const userId = context.userId;
  const username = context.username;
  if (!userId || !username) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }

  // A run only counts as finished when the game reports a real end state with
  // complete data. Reject anything else without touching the run, so it stays
  // 'started' and nothing is recorded.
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

  const run = await readRun(body.runId);
  if (!run || run.userId !== userId) {
    throw new RaidError('run-not-found', 'Run not found or not yours');
  }
  if (run.status === 'finished') {
    const raid = await readRaid(run.raidId);
    return {
      runId: body.runId,
      status: 'duplicate',
      bestDamage: run.finalDamage,
      currentHp: raid?.currentHp ?? 0,
      currentShield: raid?.currentShield ?? 0,
    };
  }

  const damage = body.damage;
  const shieldDamage = body.shieldDamage;
  if (!Number.isFinite(damage) || damage < 0) {
    throw new RaidError('invalid-damage', 'Damage must be a non-negative finite number');
  }
  if (!Number.isFinite(shieldDamage) || shieldDamage < 0) {
    throw new RaidError('invalid-damage', 'Shield damage must be a non-negative finite number');
  }

  const raid = await readRaid(run.raidId);
  if (!raid) {
    throw new RaidError('raid-missing', 'Raid not found');
  }
  if (raid.status !== 'active') {
    run.status = 'finished';
    run.finalDamage = damage;
    run.outcome = body.outcome;
    await writeRun(run);
    return {
      runId: body.runId,
      status: 'raid-closed',
      bestDamage: 0,
      currentHp: raid.currentHp,
      currentShield: raid.currentShield,
    };
  }

  // Keep the player's best damage in the current window (replays can improve it).
  const pendingKey = keys.pending(raid.raidId);
  const currentRaw = await redis.hGet(pendingKey, userId);
  const current = currentRaw
    ? (JSON.parse(currentRaw) as { damage: number; shieldDamage: number; username: string })
    : null;
  let bestDamage: number;
  if (!current || damage > current.damage) {
    bestDamage = damage;
    await redis.hSet(pendingKey, {
      [userId]: JSON.stringify({ damage, shieldDamage, username }),
    });
  } else {
    bestDamage = current.damage;
  }

  // Streak: consecutive daily runs.
  const player = await readPlayer(userId);
  const today = utcDayId(new Date());
  const yesterday = utcDayId(new Date(Date.now() - MS_PER_DAY));
  if (player.lastRunDay !== today) {
    player.streak = player.lastRunDay === yesterday ? player.streak + 1 : 1;
    player.lastRunDay = today;
  }
  player.totalDamage += damage;
  player.startHand = body.startHand;
  player.bonusHand = body.bonusHand;
  await writePlayer(userId, player);

  run.status = 'finished';
  run.finalDamage = damage;
  run.outcome = body.outcome;
  run.startHand = body.startHand;
  run.bonusHand = body.bonusHand;
  await writeRun(run);

  return {
    runId: body.runId,
    status: 'recorded',
    bestDamage,
    currentHp: raid.currentHp,
    currentShield: raid.currentShield,
  };
}

// Hourly scheduler job: sum every player's best damage in the window for the
// active raid, apply HP and shield damage independently, announce a kill and
// generate a fresh raid UID when defeated, and post the top-5 comment.
// Skips entirely if no damage was recorded.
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
  if (entries.length === 0) {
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

  // Top-5 recognition comment.
  const top5 = entries.sort((a, b) => b.damage - a.damage).slice(0, TOP_RANKS);
  const lines = top5.map((e, i) => `${i + 1}. u/${e.username} — ${e.damage} dmg`);
  try {
    await reddit.submitComment({
      id: raid.postId as `t3_${string}`,
      text: `Top damage dealers this hour:\n\n${lines.join('\n')}`,
      runAs: 'APP',
    });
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
// the app knows about: the active raid and its pending damage, the defeat
// banner, and the calling moderator's player state. The next getInit() inside a
// post self-heals a fresh raid via getOrCreateActiveRaid().
export async function resetRaidData(): Promise<void> {
  const activeId = await redis.get(keys.activeRaid);
  const toDelete = [keys.activeRaid, keys.latestDefeat];
  if (activeId) {
    toDelete.push(keys.raid(activeId), keys.pending(activeId));
  }
  if (context.userId) {
    toDelete.push(keys.player(context.userId));
  }
  await redis.del(...toDelete);
}
