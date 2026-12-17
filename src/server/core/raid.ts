import { randomUUID } from 'node:crypto';
import { T1, T3 } from '@devvit/shared-types/tid.js';
import { context, redis, realtime, reddit } from '@devvit/web/server';
import type {
  BossDefeatedEvent,
  CarryOverResponse,
  DamageBoardEntry,
  InitResponse,
  LastBlowInfo,
  PlayerState,
  RaidSnapshot,
  RunFinishRequest,
  RunFinishResponse,
  RunOutcome,
  RunStartRequest,
  RunStartResponse,
} from '../../shared/api';
import { getRaidTuning, resetRaidTuning } from './config';
import { createPost } from './post';
import {
  REWARD_CATALOG,
  countDistinctCardIds,
  dedupeCardIds,
  normalizeCardId,
  resolveCardId,
} from './reward-catalog';

const MS_PER_DAY = 86_400_000;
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
  turnsUsed: number;
  /** Reward catalog version captured at run start; finishes are reconciled against it. */
  catalogVersion?: string;
};

type WindowEntry = {
  username: string;
  snoovatar: string | null;
  bestHp: number;
  bestShield: number;
  bestTurns: number;
};

type LedgerEntry = {
  username: string;
  snoovatar: string | null;
  hpDamage: number;
  shieldDamage: number;
  bestTurns: number;
};

const keys = {
  activeRaid: 'raid:active',
  raid: (id: string) => `raid:${id}`,
  postRaid: (postId: string) => `raid:post:${postId}`,
  latestDefeat: 'raid:latestDefeat',
  pendingFinalize: 'raid:pendingFinalize',
  run: (id: string) => `run:${id}`,
  player: (userId: string) => `player:${userId}`,
  pending: (raidId: string) => `raid:${raidId}:pending`,
  ledger: (raidId: string) => `raid:${raidId}:ledger`,
  statusComment: (postId: string) => `raid:${postId}:statusComment`,
};

function utcDayId(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function computeNextApplyAt(lastAppliedAt: string, syncIntervalMs: number, now: Date): Date {
  const base = Date.parse(lastAppliedAt);
  if (!Number.isFinite(base)) {
    return new Date(now.getTime() + syncIntervalMs);
  }
  return new Date(base + syncIntervalMs);
}

function sanitizeTurnsUsed(turnsUsed: unknown): number {
  if (typeof turnsUsed !== 'number' || !Number.isFinite(turnsUsed) || turnsUsed <= 0) {
    return MAX_TURNS;
  }
  return Math.min(MAX_TURNS, Math.max(1, Math.round(turnsUsed)));
}

function computeScore(totalDamage: number, bestTurns: number, turnBonusPoints: number): number {
  const clampedTurns = Math.min(MAX_TURNS, Math.max(1, bestTurns));
  const savedTurns = Math.max(0, MAX_TURNS - clampedTurns);
  return totalDamage + savedTurns * turnBonusPoints;
}

function parseWindowEntry(raw: string): WindowEntry {
  const parsed = JSON.parse(raw) as Partial<WindowEntry> & {
    damage?: number;
    shieldDamage?: number;
  };
  const bestHp =
    typeof parsed.bestHp === 'number'
      ? parsed.bestHp
      : typeof parsed.damage === 'number'
        ? parsed.damage
        : 0;
  const bestShield =
    typeof parsed.bestShield === 'number'
      ? parsed.bestShield
      : typeof parsed.shieldDamage === 'number'
        ? parsed.shieldDamage
        : 0;
  return {
    username: typeof parsed.username === 'string' ? parsed.username : '',
    snoovatar: typeof parsed.snoovatar === 'string' ? parsed.snoovatar : null,
    bestHp,
    bestShield,
    bestTurns: typeof parsed.bestTurns === 'number' ? parsed.bestTurns : MAX_TURNS,
  };
}

function parseLedgerEntry(raw: string): LedgerEntry {
  const parsed = JSON.parse(raw) as Partial<LedgerEntry>;
  return {
    username: typeof parsed.username === 'string' ? parsed.username : '',
    snoovatar: typeof parsed.snoovatar === 'string' ? parsed.snoovatar : null,
    hpDamage: typeof parsed.hpDamage === 'number' ? parsed.hpDamage : 0,
    shieldDamage: typeof parsed.shieldDamage === 'number' ? parsed.shieldDamage : 0,
    bestTurns: typeof parsed.bestTurns === 'number' ? parsed.bestTurns : MAX_TURNS,
  };
}

async function resolveSnoovatar(username: string): Promise<string | null> {
  if (context.snoovatar) return context.snoovatar;
  if (!username) return null;
  try {
    return (await reddit.getSnoovatarUrl(username)) || null;
  } catch {
    return null;
  }
}

async function readRaid(raidId: string): Promise<RaidSnapshot | null> {
  const raw = await redis.get(keys.raid(raidId));
  if (!raw) return null;
  const parsed = JSON.parse(raw) as Partial<RaidSnapshot> & { maxHp?: number; maxShield?: number };
  return normalizeRaid(raidId, parsed);
}

// Older deployments persisted a raid without the archive/pending fields.
// Normalize any missing/legacy fields so callers never see undefined.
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
    pendingHp: num(r.pendingHp, 0),
    pendingShield: num(r.pendingShield, 0),
    status: r.status === 'defeated' ? 'defeated' : 'active',
    postId: r.postId ?? '',
    subredditName: r.subredditName ?? '',
    lastAppliedAt: r.lastAppliedAt ?? new Date().toISOString(),
    seeded: r.seeded ?? true,
    defeatedAt: typeof r.defeatedAt === 'string' ? r.defeatedAt : null,
    lastBlow: r.lastBlow ?? null,
    nextPostId: typeof r.nextPostId === 'string' ? r.nextPostId : null,
    prevPostId: typeof r.prevPostId === 'string' ? r.prevPostId : null,
    finalizePending: Boolean(r.finalizePending),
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
  lastRaidId: null,
};

async function readPlayer(userId: string): Promise<PlayerState> {
  const raw = await redis.get(keys.player(userId));
  if (!raw) {
    return { ...EMPTY_PLAYER };
  }

  const parsed = JSON.parse(raw) as Partial<PlayerState>;
  return {
    streak: typeof parsed.streak === 'number' ? parsed.streak : 0,
    lastRunDay: typeof parsed.lastRunDay === 'string' ? parsed.lastRunDay : null,
    startHand: Array.isArray(parsed.startHand) ? parsed.startHand : [],
    bonusHand: dedupeCardIds(Array.isArray(parsed.bonusHand) ? parsed.bonusHand : []),
    totalDamage: typeof parsed.totalDamage === 'number' ? parsed.totalDamage : 0,
    lastRaidId: typeof parsed.lastRaidId === 'string' ? parsed.lastRaidId : null,
  };
}

async function writePlayer(userId: string, player: PlayerState): Promise<void> {
  await redis.set(keys.player(userId), JSON.stringify(player));
}

function generateRaidId(): string {
  return `raid_${randomUUID()}`;
}

function buildRaidSnapshot(
  postId: string,
  subredditName: string,
  raidId: string,
  prevPostId: string | null = null,
): RaidSnapshot {
  return {
    raidId,
    bossId: '',
    currentHp: DEFAULT_HP,
    currentShield: DEFAULT_SHIELD,
    initialHp: DEFAULT_HP,
    initialShield: DEFAULT_SHIELD,
    pendingHp: 0,
    pendingShield: 0,
    status: 'active',
    postId,
    subredditName,
    lastAppliedAt: new Date().toISOString(),
    seeded: false,
    defeatedAt: null,
    lastBlow: null,
    nextPostId: null,
    prevPostId,
    finalizePending: false,
  };
}

async function persistNewRaid(snapshot: RaidSnapshot): Promise<void> {
  await writeRaid(snapshot);
  if (snapshot.postId) {
    await redis.set(keys.postRaid(snapshot.postId), snapshot.raidId);
  }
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

// Resolve the raid bound to the current post when present so historical posts
// show their own archived raid rather than the newest active raid. Falls back
// to the active raid when no per-post mapping exists yet (legacy posts), and
// self-heals a fresh raid inside a post when no active raid exists at all.
async function resolveRaidForContext(): Promise<RaidSnapshot> {
  if (context.postId) {
    const mappedId = await redis.get(keys.postRaid(context.postId));
    if (mappedId) {
      const mapped = await readRaid(mappedId);
      if (mapped) return mapped;
    }
  }
  try {
    const active = await getActiveRaid();
    if (context.postId && active.postId === context.postId) {
      await redis.set(keys.postRaid(context.postId), active.raidId);
    }
    return active;
  } catch (err) {
    if (err instanceof RaidError && err.code === 'no-active-raid' && context.postId) {
      return await createInitialRaid(context.postId, context.subredditName ?? '');
    }
    throw err;
  }
}

async function readPendingTotals(
  raidId: string,
): Promise<{ pendingHp: number; pendingShield: number; entries: Record<string, WindowEntry> }> {
  const raw = await redis.hGetAll(keys.pending(raidId));
  let pendingHp = 0;
  let pendingShield = 0;
  const entries: Record<string, WindowEntry> = {};
  for (const [userId, val] of Object.entries(raw)) {
    const entry = parseWindowEntry(val);
    entries[userId] = entry;
    pendingHp += entry.bestHp;
    pendingShield += entry.bestShield;
  }
  return { pendingHp, pendingShield, entries };
}

async function buildDamageBoard(
  raidId: string,
  turnBonusPoints: number,
): Promise<DamageBoardEntry[]> {
  const ledgerRaw = await redis.hGetAll(keys.ledger(raidId));
  const board: DamageBoardEntry[] = Object.values(ledgerRaw).map((raw) => {
    const entry = parseLedgerEntry(raw);
    const damage = entry.hpDamage + entry.shieldDamage;
    return {
      username: entry.username,
      snoovatar: entry.snoovatar,
      hpDamage: entry.hpDamage,
      shieldDamage: entry.shieldDamage,
      damage,
      bestTurns: entry.bestTurns,
      score: computeScore(damage, entry.bestTurns, turnBonusPoints),
    };
  });
  return board.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.damage !== a.damage) return b.damage - a.damage;
    return a.bestTurns - b.bestTurns;
  });
}

// Post of the newest active raid, or null when the viewed raid is already the
// newest one or no active raid exists (e.g. after a reset).
async function resolveLatestPostId(viewed: RaidSnapshot): Promise<string | null> {
  const activeId = await redis.get(keys.activeRaid);
  if (!activeId || activeId === viewed.raidId) return null;
  const active = await readRaid(activeId);
  return active?.postId || null;
}

export async function getInit(): Promise<InitResponse> {
  const raid = await resolveRaidForContext();
  const userId = context.userId;
  const username = context.username ?? '';
  const tuning = await getRaidTuning();

  const [snoovatar, player, latestDefeatRaw, pending, all, latestPostId] = await Promise.all([
    resolveSnoovatar(username),
    userId ? readPlayer(userId) : Promise.resolve(null),
    redis.get(keys.latestDefeat),
    readPendingTotals(raid.raidId),
    buildDamageBoard(raid.raidId, tuning.turnBonusPoints),
    resolveLatestPostId(raid),
  ]);

  const latestDefeat = latestDefeatRaw
    ? (JSON.parse(latestDefeatRaw) as BossDefeatedEvent)
    : null;

  const snapshot: RaidSnapshot = {
    ...raid,
    pendingHp: raid.status === 'active' ? pending.pendingHp : 0,
    pendingShield: raid.status === 'active' ? pending.pendingShield : 0,
  };

  return {
    raid: snapshot,
    player,
    username,
    snoovatar,
    maxTurns: MAX_TURNS,
    latestDefeat,
    latestPostId,
    realtimeChannel: REALTIME_CHANNEL,
    nextApplyAt: computeNextApplyAt(raid.lastAppliedAt, tuning.syncIntervalMs, new Date()).toISOString(),
    tuning,
    damageBoard: {
      participants: all.length,
      top5: all.slice(0, TOP_RANKS),
      all,
    },
  };
}

export async function startRun(body: RunStartRequest = {}): Promise<RunStartResponse> {
  const userId = context.userId;
  const username = context.username;
  if (!userId || !username) {
    throw new RaidError('unauthenticated', 'You must be signed in to play');
  }

  const raid = await resolveRaidForContext();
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

  // Carry-over gate: when the player's previous raid is a different, defeated raid,
  // resolve their bonus-hand carry-over before starting the new run.
  if (player.lastRaidId && player.lastRaidId !== raid.raidId) {
    const previousRaid = await readRaid(player.lastRaidId);
    if (previousRaid && previousRaid.status === 'defeated') {
      const eligible =
        streak >= 1 && player.bonusHand.length > 0 && (await hasDamageInRaid(player.lastRaidId, userId));
      if (eligible) {
        return {
          runId: '',
          bossId: raid.bossId,
          currentHp: raid.currentHp,
          currentShield: raid.currentShield,
          startHand: player.startHand,
          bonusHand: player.bonusHand,
          streak,
          carryOver: { cards: player.bonusHand },
        };
      }

      // Broken streak, or no damage dealt to the defeated boss: lose all bonus cards.
      player.bonusHand = [];
    }
  }

  player.lastRaidId = raid.raidId;
  await writePlayer(userId, player);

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
    turnsUsed: MAX_TURNS,
    catalogVersion: typeof body.catalogVersion === 'string' ? body.catalogVersion : REWARD_CATALOG.version,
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
    (body.startHand !== undefined && !isStringArray(body.startHand)) ||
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

// Updates both the current-window independent bests (HP and shield tracked
// separately so a replay never reverts prior damage) and the cumulative
// per-raid ledger (incremented strictly by the monotonic delta).
async function recordDamageContribution(
  raidId: string,
  userId: string,
  username: string,
  snoovatar: string | null,
  hpDamage: number,
  shieldDamage: number,
  turnsUsed: number,
): Promise<{ windowBestTotal: number; pendingHp: number; pendingShield: number }> {
  const pendingKey = keys.pending(raidId);
  const ledgerKey = keys.ledger(raidId);

  const [prevWindowRaw, prevLedgerRaw] = await Promise.all([
    redis.hGet(pendingKey, userId),
    redis.hGet(ledgerKey, userId),
  ]);

  const prevWindow: WindowEntry = prevWindowRaw
    ? parseWindowEntry(prevWindowRaw)
    : { username, snoovatar, bestHp: 0, bestShield: 0, bestTurns: MAX_TURNS };

  const nextBestHp = Math.max(prevWindow.bestHp, hpDamage);
  const nextBestShield = Math.max(prevWindow.bestShield, shieldDamage);
  const hpDelta = nextBestHp - prevWindow.bestHp;
  const shieldDelta = nextBestShield - prevWindow.bestShield;
  const improved = hpDelta > 0 || shieldDelta > 0;

  const nextWindowTurns = improved
    ? Math.min(prevWindow.bestTurns, turnsUsed)
    : prevWindow.bestTurns;

  const nextWindow: WindowEntry = {
    username,
    snoovatar: snoovatar ?? prevWindow.snoovatar,
    bestHp: nextBestHp,
    bestShield: nextBestShield,
    bestTurns: nextWindowTurns,
  };
  await redis.hSet(pendingKey, { [userId]: JSON.stringify(nextWindow) });

  const prevLedger: LedgerEntry = prevLedgerRaw
    ? parseLedgerEntry(prevLedgerRaw)
    : { username, snoovatar, hpDamage: 0, shieldDamage: 0, bestTurns: MAX_TURNS };

  const nextLedger: LedgerEntry = {
    username,
    snoovatar: snoovatar ?? prevLedger.snoovatar,
    hpDamage: prevLedger.hpDamage + hpDelta,
    shieldDamage: prevLedger.shieldDamage + shieldDelta,
    bestTurns: improved ? Math.min(prevLedger.bestTurns, turnsUsed) : prevLedger.bestTurns,
  };
  if (improved || !prevLedgerRaw) {
    await redis.hSet(ledgerKey, { [userId]: JSON.stringify(nextLedger) });
  }

  const { pendingHp, pendingShield } = await readPendingTotals(raidId);
  return {
    windowBestTotal: nextBestHp + nextBestShield,
    pendingHp,
    pendingShield,
  };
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
  { damage, shieldDamage, startHand, bonusHand }: RunFinishRequest & { startHand: string[] },
  now: Date,
): PlayerState {
  const today = utcDayId(now);
  const streak = effectiveStreak(player, now);
  const previousBonus = player.bonusHand ?? [];
  return {
    ...player,
    streak,
    lastRunDay: today,
    totalDamage: player.totalDamage + damage + shieldDamage,
    startHand,
    bonusHand: normalizeBonusHand(
      previousBonus,
      bonusHand,
      Math.max(streak, countDistinctCardIds(previousBonus)),
    ),
  };
}

/**
 * Reconciles a bonus hand against the reward catalog: aliases resolve to their
 * canonical ID, retired IDs are dropped (freeing their slot), and unknown IDs
 * are preserved verbatim-normalized so a legacy or mixed-build hand is never
 * silently destroyed. Duplicates collapse before the cap is applied.
 */
function reconcileBonusHand(ids: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of ids ?? []) {
    const resolved = resolveCardId(raw);
    if (resolved.kind === 'retired') continue;
    const id = resolved.kind === 'known' ? resolved.canonical : resolved.normalized;
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

// The client claims streak rewards, but the server owns the invariant: a player
// never owns more bonus cards than their current streak allows, existing cards
// are never dropped by a malformed payload, and duplicate ids are ignored.
// IDs are compared normalized (trimmed, lower-cased) so casing/whitespace
// variants of the same card never occupy two slots.
function normalizeBonusHand(
  previous: string[] | undefined,
  submitted: string[],
  maxOwned: number,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (ids: readonly string[] | undefined) => {
    for (const id of reconcileBonusHand(ids)) {
      if (!seen.has(id) && result.length < maxOwned) {
        seen.add(id);
        result.push(id);
      }
    }
  };

  add(previous);
  add(submitted);
  return result;
}

// Atomically commit all pending damage and close the raid when pending HP
// reaches or exceeds the boss's remaining committed HP. Uses WATCH/MULTI on
// the raid state key so at most one finishing run wins the killing blow.
async function trySettleLethalRaid(
  raidId: string,
  lastBlow: LastBlowInfo,
): Promise<{ settled: boolean; raid: RaidSnapshot }> {
  const raidKey = keys.raid(raidId);
  const pendingKey = keys.pending(raidId);

  for (let attempt = 0; attempt < 3; attempt++) {
    const tx = await redis.watch(raidKey);
    const current = await readRaid(raidId);
    if (!current || current.status !== 'active') {
      await tx.unwatch();
      return {
        settled: false,
        raid: current ?? buildRaidSnapshot('', '', raidId),
      };
    }

    const { pendingHp, pendingShield } = await readPendingTotals(raidId);
    if (pendingHp < current.currentHp) {
      await tx.unwatch();
      return {
        settled: false,
        raid: { ...current, pendingHp, pendingShield },
      };
    }

    const nowIso = new Date().toISOString();
    const defeated: RaidSnapshot = {
      ...current,
      currentHp: 0,
      currentShield: Math.max(0, current.currentShield - pendingShield),
      pendingHp: 0,
      pendingShield: 0,
      status: 'defeated',
      lastAppliedAt: nowIso,
      defeatedAt: nowIso,
      lastBlow,
      finalizePending: true,
    };

    try {
      await tx.multi();
      await tx.set(raidKey, JSON.stringify(defeated));
      await tx.del(pendingKey);
      await tx.hSet(keys.pendingFinalize, { [raidId]: nowIso });
      const res = await tx.exec();
      if (res === null) {
        continue;
      }

      const defeatEvent: BossDefeatedEvent = {
        eventId: `evt_${randomUUID()}`,
        raidId: defeated.raidId,
        bossId: defeated.bossId,
        nextRaidId: null,
        nextPostId: null,
        defeatedAt: nowIso,
      };
      await redis.set(keys.latestDefeat, JSON.stringify(defeatEvent));
      await realtime.send(REALTIME_CHANNEL, defeatEvent);

      return { settled: true, raid: defeated };
    } catch {
      continue;
    }
  }

  const latest = await readRaid(raidId);
  return {
    settled: false,
    raid: latest ?? buildRaidSnapshot('', '', raidId),
  };
}

// Returns true when the player dealt any damage to the given raid (present in the
// cumulative damage ledger with a non-zero total).
async function hasDamageInRaid(raidId: string, userId: string): Promise<boolean> {
  const raw = await redis.hGet(keys.ledger(raidId), userId);
  if (!raw) {
    return false;
  }

  const entry = parseLedgerEntry(raw);
  return entry.hpDamage + entry.shieldDamage > 0;
}

// Collapses the player's bonus hand to the single chosen card so only that card
// carries into the next raid. Consumes the transition so the follow-up startRun
// does not re-trigger the carry-over prompt.
export async function carryOver(cardId: string): Promise<CarryOverResponse> {
  const userId = context.userId;
  if (!userId) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }
  const normalized = normalizeCardId(cardId);
  if (!normalized) {
    throw new RaidError('invalid-card', 'Card id is required');
  }

  const player = await readPlayer(userId);
  const owned = player.bonusHand.find((id) => normalizeCardId(id) === normalized);
  if (!owned) {
    throw new RaidError('invalid-card', 'Card is not in your bonus hand');
  }

  // Persist the server's stored spelling so the hand stays canonical.
  player.bonusHand = [owned];
  try {
    const raid = await resolveRaidForContext();
    player.lastRaidId = raid.raidId;
  } catch {
    // No active raid context; still collapse the hand.
  }
  await writePlayer(userId, player);

  return { bonusHand: player.bonusHand };
}

/**
 * Consumes a pending defeated-raid transition without keeping a card, for when
 * no offered carry-over card could be resolved (stale prompt / retired cards).
 * Ownership is preserved; only the transition marker advances so the follow-up
 * startRun proceeds into the new raid instead of re-prompting forever.
 */
export async function skipCarryOver(): Promise<CarryOverResponse> {
  const userId = context.userId;
  if (!userId) {
    throw new RaidError('unauthenticated', 'Sign in required');
  }

  const player = await readPlayer(userId);
  try {
    const raid = await resolveRaidForContext();
    player.lastRaidId = raid.raidId;
  } catch {
    // No active raid context; nothing to consume.
  }
  await writePlayer(userId, player);

  return { bonusHand: player.bonusHand };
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
    const [raid, currentPlayer, pending] = await Promise.all([
      readRaid(run.raidId),
      readPlayer(userId),
      readPendingTotals(run.raidId),
    ]);
    return {
      runId: body.runId,
      status: 'duplicate',
      bestDamage: run.finalDamage,
      currentHp: raid?.currentHp ?? 0,
      currentShield: raid?.currentShield ?? 0,
      pendingHp: raid?.status === 'active' ? pending.pendingHp : 0,
      pendingShield: raid?.status === 'active' ? pending.pendingShield : 0,
      raidStatus: raid?.status ?? 'defeated',
      killedBoss: false,
      streak: currentPlayer.streak,
      totalDamage: currentPlayer.totalDamage,
    };
  }

  const { damage: submittedHpDamage, shieldDamage, outcome } = body;
  const startHand = body.startHand ?? run.startHand ?? [];
  validateRunDamage(submittedHpDamage, shieldDamage);
  const turnsUsed = sanitizeTurnsUsed(body.turnsUsed);
  const submittedTotal = submittedHpDamage + shieldDamage;

  const raid = await readRaid(run.raidId);
  if (!raid) {
    throw new RaidError('raid-missing', 'Raid not found');
  }
  if (raid.status !== 'active') {
    run.status = 'finished';
    run.finalDamage = submittedTotal;
    run.outcome = outcome;
    run.turnsUsed = turnsUsed;
    await writeRun(run);
    const currentPlayer = await readPlayer(userId);
    return {
      runId: body.runId,
      status: 'raid-closed',
      bestDamage: 0,
      currentHp: raid.currentHp,
      currentShield: raid.currentShield,
      pendingHp: 0,
      pendingShield: 0,
      raidStatus: 'defeated',
      killedBoss: false,
      streak: currentPlayer.streak,
      totalDamage: currentPlayer.totalDamage,
    };
  }

  const snoovatar = await resolveSnoovatar(username);

  const { windowBestTotal, pendingHp, pendingShield } = await recordDamageContribution(
    raid.raidId,
    userId,
    username,
    snoovatar,
    submittedHpDamage,
    shieldDamage,
    turnsUsed,
  );

  // Credit player progress before attempting lethal settlement so the finisher
  // always keeps their streak and lifetime damage.
  const player = await readPlayer(userId);
  const updatedPlayer = updatePlayerAfterRun(player, { ...body, startHand }, new Date());
  await writePlayer(userId, updatedPlayer);

  run.status = 'finished';
  run.finalDamage = submittedTotal;
  run.outcome = outcome;
  run.startHand = startHand;
  run.bonusHand = updatedPlayer.bonusHand;
  run.turnsUsed = turnsUsed;
  await writeRun(run);

  let finalRaid: RaidSnapshot = { ...raid, pendingHp, pendingShield };
  let killedBoss = false;
  if (pendingHp >= raid.currentHp) {
    const settlement = await trySettleLethalRaid(raid.raidId, {
      userId,
      username,
      snoovatar,
      damage: submittedTotal,
      turnsUsed,
      at: new Date().toISOString(),
    });
    finalRaid = settlement.raid;
    killedBoss = settlement.settled;
  }

  return {
    runId: body.runId,
    status: 'recorded',
    bestDamage: windowBestTotal,
    currentHp: finalRaid.currentHp,
    currentShield: finalRaid.currentShield,
    pendingHp: finalRaid.pendingHp,
    pendingShield: finalRaid.pendingShield,
    raidStatus: finalRaid.status,
    killedBoss,
    streak: updatedPlayer.streak,
    totalDamage: updatedPlayer.totalDamage,
  };
}

// The pinned status comment is created once per post and then edited in place,
// so each post keeps one authoritative leaderboard comment.
async function upsertStatusComment(postId: string, text: string): Promise<string> {
  const redisId = keys.statusComment(postId);
  const existingId = await redis.get(redisId);

  if (existingId) {
    try {
      const comment = await reddit.getCommentById(T1(existingId));
      await comment.edit({ text });
      return existingId;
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
  return comment.id;
}

function formatPlayerLine(entry: DamageBoardEntry, rank: number): string {
  return `${rank}. u/${entry.username} — ${Math.round(entry.damage)} dmg (${entry.bestTurns} turns, ${Math.round(entry.score)} pts)`;
}

function formatFinalComment(
  raid: RaidSnapshot,
  top5: DamageBoardEntry[],
  nextPostUrl: string | null,
): string {
  const bossLabel = raid.bossId || 'Raid Boss';
  const sections: string[] = [`**${bossLabel} defeated!**`];

  if (raid.lastBlow) {
    sections.push(
      `Final blow: u/${raid.lastBlow.username} (${Math.round(raid.lastBlow.damage)} dmg in ${raid.lastBlow.turnsUsed} turns)`,
    );
  }

  if (top5.length > 0) {
    sections.push(
      `Top ${top5.length} raiders:\n\n${top5.map((e, i) => formatPlayerLine(e, i + 1)).join('\n')}`,
    );
  }

  if (nextPostUrl) {
    sections.push(`[Continue to the next raid](${nextPostUrl})`);
  }

  return sections.join('\n\n');
}

// Finalizes any defeated raids queued for post creation + final sticky comment.
// Idempotent: skips post creation when nextPostId is already recorded, so a
// partial failure on one tick completes cleanly on the next tick.
export async function finalizeDefeatedRaids(): Promise<{ finalized: number }> {
  const queued = await redis.hGetAll(keys.pendingFinalize);
  const raidIds = Object.keys(queued);
  if (raidIds.length === 0) {
    return { finalized: 0 };
  }

  const tuning = await getRaidTuning();
  let finalized = 0;

  for (const raidId of raidIds) {
    const raid = await readRaid(raidId);
    if (!raid || raid.status !== 'defeated') {
      await redis.hDel(keys.pendingFinalize, [raidId]);
      continue;
    }

    let nextPostId = raid.nextPostId;
    if (!nextPostId) {
      try {
        const nextPost = await createPost('Slotter Mage — New Raid Boss');
        nextPostId = nextPost.id;
        const nextRaid = buildRaidSnapshot(
          nextPost.id,
          raid.subredditName,
          generateRaidId(),
          raid.postId || null,
        );
        await persistNewRaid(nextRaid);
        raid.nextPostId = nextPostId;
        await writeRaid(raid);

        const defeatEvent: BossDefeatedEvent = {
          eventId: `evt_${randomUUID()}`,
          raidId: raid.raidId,
          bossId: raid.bossId,
          nextRaidId: nextRaid.raidId,
          nextPostId,
          defeatedAt: raid.defeatedAt ?? new Date().toISOString(),
        };
        await redis.set(keys.latestDefeat, JSON.stringify(defeatEvent));
        await realtime.send(REALTIME_CHANNEL, defeatEvent);
      } catch (err) {
        console.error(`[finalizeDefeatedRaids] next post creation failed for ${raidId}:`, err);
        continue;
      }
    }

    const all = await buildDamageBoard(raid.raidId, tuning.turnBonusPoints);
    const top5 = all.slice(0, TOP_RANKS);
    const nextPostUrl =
      nextPostId && raid.subredditName
        ? `https://reddit.com/r/${raid.subredditName}/comments/${nextPostId}`
        : null;

    if (raid.postId) {
      try {
        await upsertStatusComment(raid.postId, formatFinalComment(raid, top5, nextPostUrl));
      } catch (err) {
        console.error(`[finalizeDefeatedRaids] final comment failed for ${raidId}:`, err);
        continue;
      }
    }

    if (raid.subredditName) {
      for (const [i, entry] of top5.entries()) {
        try {
          await reddit.setUserFlair({
            subredditName: raid.subredditName,
            username: entry.username,
            text: `Top ${i + 1}`,
          });
        } catch (err) {
          console.error(`[finalizeDefeatedRaids] flair failed for ${entry.username}:`, err);
        }
      }
    }

    raid.finalizePending = false;
    await writeRaid(raid);
    await redis.hDel(keys.pendingFinalize, [raidId]);
    finalized++;
  }

  return { finalized };
}

// Applies pending window damage to the active raid when due (or forced).
// Non-lethal ticks commit pending HP/shield to the raid and clear the pending
// window while keeping the cumulative raid ledger intact.
export async function applyPendingDamage(
  options: { force?: boolean; now?: Date } = {},
): Promise<{ applied: boolean; finalized: number }> {
  const now = options.now ?? new Date();
  const { finalized } = await finalizeDefeatedRaids();

  let raid: RaidSnapshot;
  try {
    raid = await getActiveRaid();
  } catch {
    return { applied: false, finalized };
  }

  const pendingKey = keys.pending(raid.raidId);
  if (raid.status !== 'active') {
    await redis.del(pendingKey);
    return { applied: false, finalized };
  }

  const tuning = await getRaidTuning();
  const lastAppliedMs = Date.parse(raid.lastAppliedAt);
  if (!options.force && Number.isFinite(lastAppliedMs)) {
    if (now.getTime() - lastAppliedMs < tuning.syncIntervalMs) {
      return { applied: false, finalized };
    }
  }

  const { pendingHp, pendingShield, entries } = await readPendingTotals(raid.raidId);
  if (Object.keys(entries).length === 0) {
    raid.lastAppliedAt = now.toISOString();
    await writeRaid(raid);
    return { applied: false, finalized };
  }

  raid.currentShield = Math.max(0, raid.currentShield - pendingShield);
  raid.currentHp = Math.max(0, raid.currentHp - pendingHp);
  raid.pendingHp = 0;
  raid.pendingShield = 0;
  raid.lastAppliedAt = now.toISOString();

  if (raid.currentHp <= 0) {
    // Normally settled immediately by the killing finishRun; handle defensively
    // in case a manual sync or edge race brings HP to 0.
    raid.status = 'defeated';
    raid.defeatedAt = now.toISOString();
    raid.finalizePending = true;
    await writeRaid(raid);
    await redis.del(pendingKey);
    await redis.hSet(keys.pendingFinalize, { [raid.raidId]: raid.defeatedAt });
    const postFinalized = await finalizeDefeatedRaids();
    return { applied: true, finalized: finalized + postFinalized.finalized };
  }

  await writeRaid(raid);
  await redis.del(pendingKey);

  return { applied: true, finalized };
}

export async function createInitialRaid(postId: string, subredditName: string): Promise<RaidSnapshot> {
  const snapshot = buildRaidSnapshot(postId, subredditName, generateRaidId());
  await persistNewRaid(snapshot);
  return snapshot;
}

// Devvit Redis cannot list keys, so a full flush is impossible. Clear every key
// the app knows about: the active raid, its pending damage, its cumulative
// ledger, its post index, the pinned status comment, the defeat banner,
// queued finalizations, tuning config, and the calling moderator's player state.
export async function resetRaidData(): Promise<void> {
  const activeId = await redis.get(keys.activeRaid);
  const toDelete = [keys.activeRaid, keys.latestDefeat, keys.pendingFinalize];
  const raid = activeId ? await readRaid(activeId) : null;
  if (activeId) {
    toDelete.push(keys.raid(activeId), keys.pending(activeId), keys.ledger(activeId));
  }
  const postIds = new Set<string>();
  if (raid?.postId) postIds.add(raid.postId);
  if (context.postId) postIds.add(context.postId);

  for (const postId of postIds) {
    toDelete.push(keys.postRaid(postId));
    const redisId = keys.statusComment(postId);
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
  await resetRaidTuning();
}
