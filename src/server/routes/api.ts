import { Hono } from 'hono';
import { context } from '@devvit/web/server';
import type { ApiError } from '../../shared/api';
import {
  getInit,
  startRun,
  checkIn,
  finishRun,
  shareRun,
  claimCarryover,
  syncFlair,
  RaidError,
} from '../core/raid';

export const api = new Hono();

function errorResponse(c: { json: (body: ApiError, status?: number) => Response }, err: unknown): Response {
  if (err instanceof RaidError) {
    const status = err.code === 'unauthenticated' ? 401 : 400;
    return c.json({ error: err.message, code: err.code }, status);
  }
  console.error('Unexpected API error:', err);
  return c.json({ error: 'Internal server error', code: 'internal' }, 500);
}

api.get('/init', async (c) => {
  try {
    const data = await getInit();
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/runs/start', async (c) => {
  try {
    const data = await startRun();
    return c.json(data, 201);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/runs/spin', async (c) => {
  try {
    const body = await c.req.json<{ runId: string }>();
    const data = await checkIn(body.runId);
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/runs/finish', async (c) => {
  try {
    const body = await c.req.json<{
      runId: string;
      damage: number;
      turns: number;
      outcome: 'win' | 'loss';
    }>();
    const data = await finishRun(body.runId, body.damage, body.turns, body.outcome);
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/runs/share', async (c) => {
  try {
    const body = await c.req.json<{ runId: string }>();
    const data = await shareRun(body.runId);
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/rewards/carryover', async (c) => {
  try {
    const body = await c.req.json<{ symbolId: string }>();
    const data = await claimCarryover(body.symbolId);
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/player/flair', async (c) => {
  try {
    const data = await syncFlair();
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});

// Keep the legacy counter endpoints for backward compat during migration
api.post('/increment', async (c) => {
  const { redis } = await import('@devvit/web/server');
  const count = await redis.incrBy('count', 1);
  return c.json({ count, postId: context.postId, type: 'increment' });
});

api.post('/decrement', async (c) => {
  const { redis } = await import('@devvit/web/server');
  const count = await redis.incrBy('count', -1);
  return c.json({ count, postId: context.postId, type: 'decrement' });
});
