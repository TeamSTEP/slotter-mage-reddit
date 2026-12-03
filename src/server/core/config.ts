import { redis } from '@devvit/web/server';
import type { RaidTuning } from '../../shared/api';

export const DEFAULT_SYNC_INTERVAL_MS = 60 * 60 * 1000;
export const MIN_SYNC_INTERVAL_MS = 60 * 1000;
export const DEFAULT_TURN_BONUS_POINTS = 100;

export const CONFIG_KEYS = {
  syncIntervalMs: 'raid:config:syncIntervalMs',
  turnBonusPoints: 'raid:config:turnBonusPoints',
};

function parsePositiveInt(raw: string | undefined, fallback: number, min: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

export async function getRaidTuning(): Promise<RaidTuning> {
  const [intervalRaw, bonusRaw] = await Promise.all([
    redis.get(CONFIG_KEYS.syncIntervalMs),
    redis.get(CONFIG_KEYS.turnBonusPoints),
  ]);
  return {
    syncIntervalMs: parsePositiveInt(intervalRaw, DEFAULT_SYNC_INTERVAL_MS, MIN_SYNC_INTERVAL_MS),
    turnBonusPoints: parsePositiveInt(bonusRaw, DEFAULT_TURN_BONUS_POINTS, 0),
  };
}

export async function setRaidTuning(next: Partial<RaidTuning>): Promise<RaidTuning> {
  if (next.syncIntervalMs != null) {
    if (!Number.isFinite(next.syncIntervalMs) || next.syncIntervalMs < MIN_SYNC_INTERVAL_MS) {
      throw new Error(`Sync interval must be at least ${MIN_SYNC_INTERVAL_MS / 1000} seconds`);
    }
    await redis.set(CONFIG_KEYS.syncIntervalMs, String(Math.floor(next.syncIntervalMs)));
  }
  if (next.turnBonusPoints != null) {
    if (!Number.isFinite(next.turnBonusPoints) || next.turnBonusPoints < 0) {
      throw new Error('Turn bonus points must be a non-negative number');
    }
    await redis.set(CONFIG_KEYS.turnBonusPoints, String(Math.floor(next.turnBonusPoints)));
  }
  return await getRaidTuning();
}

export async function resetRaidTuning(): Promise<void> {
  await redis.del(CONFIG_KEYS.syncIntervalMs, CONFIG_KEYS.turnBonusPoints);
}
