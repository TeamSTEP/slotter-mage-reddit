import { Hono } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { setRaidTuning } from '../core/config';

type RaidTuningFormValues = {
  syncIntervalSeconds?: unknown;
  turnBonusPoints?: unknown;
};

function toNumber(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export const forms = new Hono();

forms.post('/raid-tuning-submit', async (c) => {
  const values = await c.req.json<RaidTuningFormValues>();

  const syncIntervalSeconds = toNumber(values.syncIntervalSeconds);
  const turnBonusPoints = toNumber(values.turnBonusPoints);

  try {
    const tuning = await setRaidTuning({
      ...(syncIntervalSeconds != null
        ? { syncIntervalMs: syncIntervalSeconds * 1000 }
        : {}),
      ...(turnBonusPoints != null ? { turnBonusPoints } : {}),
    });

    return c.json<UiResponse>(
      {
        showToast: `Raid tuning updated: sync ${Math.round(tuning.syncIntervalMs / 1000)}s, ${tuning.turnBonusPoints} pts/turn saved.`,
      },
      200,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update raid tuning';
    return c.json<UiResponse>({ showToast: message }, 400);
  }
});
