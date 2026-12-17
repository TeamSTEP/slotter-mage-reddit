import { Hono } from 'hono';
import type {
  ApiError,
  CarryOverRequest,
  RunFinishRequest,
  RunStartRequest,
} from '../../shared/api';
import { getInit, startRun, finishRun, carryOver, skipCarryOver, RaidError } from '../core/raid';

export const api = new Hono();

function errorResponse(
  c: { json: (body: ApiError, status?: number) => Response },
  err: unknown,
): Response {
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
    const body = await c.req.json<RunStartRequest>();
    const data = await startRun(body);
    return c.json(data, 201);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/runs/carry-over', async (c) => {
  try {
    const body = await c.req.json<CarryOverRequest>();
    const data = await carryOver(body.cardId);
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/runs/carry-over/skip', async (c) => {
  try {
    const data = await skipCarryOver();
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});

api.post('/runs/finish', async (c) => {
  try {
    const body = await c.req.json<RunFinishRequest>();
    const data = await finishRun(body);
    return c.json(data);
  } catch (err) {
    return errorResponse(c, err);
  }
});
