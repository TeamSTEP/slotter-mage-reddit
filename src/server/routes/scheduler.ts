import { Hono } from 'hono';
import type { TaskRequest, TaskResponse } from '@devvit/web/server';
import { applyPendingDamage } from '../core/raid';

export const scheduler = new Hono();

scheduler.post('/apply-damage', async (c) => {
  await c.req.json<TaskRequest>();
  await applyPendingDamage();
  return c.json<TaskResponse>({ status: 'ok' }, 200);
});
