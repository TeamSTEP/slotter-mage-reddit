import { createDevvitTest } from '@devvit/test/server/vitest';
import { expect } from 'vitest';
import { runWithContext, redis } from '@devvit/web/server';
import type { Context } from '@devvit/web/server';
import type { RunOutcome } from '../../shared/api';
import { createInitialRaid, startRun, finishRun, getInit, applyPendingDamage } from './raid';

const test = createDevvitTest();

function makeContext(overrides: Partial<Context> = {}): Context {
  return {
    postId: 't3_testpost',
    subredditName: 'testsub',
    subredditId: 't5_testsub',
    userId: 't2_testuser',
    username: 'testuser',
    metadata: {},
    ...overrides,
  } as Context;
}

function finish(
  runId: string,
  damage: number,
  outcome: RunOutcome = 'enemy-dead',
  startHand: string[] = [],
  bonusHand: string[] = [],
  shieldDamage = 0,
) {
  return finishRun({ runId, damage, shieldDamage, outcome, startHand, bonusHand });
}

test('creates an initial raid with unseeded defaults', async () => {
  await runWithContext(makeContext(), async () => {
    const raid = await createInitialRaid('t3_testpost', 'testsub');
    expect(raid.raidId).toBe('raid_1');
    expect(raid.bossId).toBe('ember_wyrm');
    expect(raid.currentHp).toBe(5000);
    expect(raid.currentShield).toBe(1000);
    expect(raid.initialHp).toBe(5000);
    expect(raid.initialShield).toBe(1000);
    expect(raid.status).toBe('active');
    expect(raid.postId).toBe('t3_testpost');
    expect(raid.subredditName).toBe('testsub');
    expect(raid.seeded).toBe(false);
  });
});

test('getInit returns the active raid, player state, profile info, maxTurns, and next apply time', async () => {
  await runWithContext(
    makeContext({ snoovatar: 'https://i.redd.it/snoovatar/avatars/test.png' }),
    async () => {
      await createInitialRaid('t3_testpost', 'testsub');
      const init = await getInit();
      expect(init.raid.raidId).toBe('raid_1');
      expect(init.raid.bossId).toBe('ember_wyrm');
      expect(init.player).not.toBeNull();
      expect(init.player!.streak).toBe(0);
      expect(init.player!.startHand).toEqual([]);
      expect(init.player!.bonusHand).toEqual([]);
      expect(init.username).toBe('testuser');
      expect(init.snoovatar).toBe('https://i.redd.it/snoovatar/avatars/test.png');
      expect(init.maxTurns).toBe(15);
      expect(init.latestDefeat).toBeNull();
      expect(init.realtimeChannel).toBe('raid_updates');
      expect(init.nextApplyAt).toBeTruthy();
    },
  );
});

test('startRun returns a run with boss state and injected hands', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    expect(run.runId).toBeTruthy();
    expect(run.raidId).toBe('raid_1');
    expect(run.bossId).toBe('ember_wyrm');
    expect(run.currentHp).toBe(5000);
    expect(run.currentShield).toBe(1000);
    expect(run.startHand).toEqual([]);
    expect(run.bonusHand).toEqual([]);
    expect(run.streak).toBe(0);
  });
});

test('startRun seeds a fresh raid with the game-declared boss values', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun({ maxHp: 120, maxShield: 40 });
    expect(run.currentHp).toBe(120);
    expect(run.currentShield).toBe(40);
    const init = await getInit();
    expect(init.raid.initialHp).toBe(120);
    expect(init.raid.initialShield).toBe(40);
    expect(init.raid.seeded).toBe(true);
  });
});

test('finishRun records damage and keeps the best per player in the window', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run1 = await startRun();
    const r1 = await finish(run1.runId, 200);
    expect(r1.status).toBe('recorded');
    expect(r1.bestDamage).toBe(200);

    // Same player replays with a lower score; best is still 200.
    const run2 = await startRun();
    const r2 = await finish(run2.runId, 100);
    expect(r2.bestDamage).toBe(200);
  });
});

test('finishRun is idempotent (duplicate returns recorded result)', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    await finish(run.runId, 200);
    const result = await finish(run.runId, 999);
    expect(result.status).toBe('duplicate');
    expect(result.bestDamage).toBe(200);
  });
});

test('finishRun updates streak on the first run of a day', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    await finish(run.runId, 100);
    let init = await getInit();
    expect(init.player!.streak).toBe(1);

    // Second run the same day receives the persisted streak and does not increment it.
    const run2 = await startRun();
    expect(run2.streak).toBe(1);
    await finish(run2.runId, 100);
    init = await getInit();
    expect(init.player!.streak).toBe(1);
  });
});

test('finishRun persists the game-emitted hands', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    await finish(run.runId, 100, 'enemy-dead', ['symbol_fire', 'symbol_leaf'], ['symbol_thorn']);
    const init = await getInit();
    expect(init.player!.startHand).toEqual(['symbol_fire', 'symbol_leaf']);
    expect(init.player!.bonusHand).toEqual(['symbol_thorn']);
  });
});

test('applyPendingDamage skips when there is no pending damage', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const result = await applyPendingDamage();
    expect(result.applied).toBe(false);
  });
});

test('applyPendingDamage subtracts HP and shield damage independently', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ maxHp: 5000, maxShield: 1000 });
    const run = await startRun();
    await finish(run.runId, 300, 'enemy-dead', [], [], 200);

    const result = await applyPendingDamage();
    expect(result.applied).toBe(true);

    const init = await getInit();
    // 300 HP damage and 200 shield damage applied to their own pools.
    expect(init.raid.currentHp).toBe(4700);
    expect(init.raid.currentShield).toBe(800);
  });
});

test('applyPendingDamage sums all players and defeats the boss, then rotates', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ maxHp: 5000, maxShield: 1000 });
    const run = await startRun();
    await finish(run.runId, 7000, 'enemy-dead');

    const result = await applyPendingDamage();
    expect(result.applied).toBe(true);

    const init = await getInit();
    // Boss defeated and rotated to the next boss with a fresh (unseeded) raid.
    expect(init.raid.bossId).toBe('frost_hydra');
    expect(init.raid.seeded).toBe(false);
    expect(init.latestDefeat).not.toBeNull();
    expect(init.latestDefeat!.bossId).toBe('ember_wyrm');
    expect(init.latestDefeat!.nextBossId).toBe('frost_hydra');
  });
});

test('multiple players each contribute their best damage', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ maxHp: 5000, maxShield: 1000 });
    const run1 = await startRun();
    await finish(run1.runId, 200);
  });
  await runWithContext(makeContext({ userId: 't2_player2', username: 'player2' }), async () => {
    const run2 = await startRun();
    await finish(run2.runId, 300);
  });

  await runWithContext(makeContext(), async () => {
    await applyPendingDamage();
    const init = await getInit();
    // 200 + 300 = 500 HP damage; shield untouched.
    expect(init.raid.currentHp).toBe(4500);
    expect(init.raid.currentShield).toBe(1000);
  });
});

test('getInit lazily creates a raid when none exists but there is a post', async () => {
  await runWithContext(makeContext(), async () => {
    const init = await getInit();
    expect(init.raid.raidId).toBe('raid_1');
    expect(init.raid.bossId).toBe('ember_wyrm');
    expect(init.raid.postId).toBe('t3_testpost');
  });
});

test('getInit throws no-active-raid when no raid and no post context', async () => {
  await runWithContext(makeContext({ postId: undefined }), async () => {
    await expect(getInit()).rejects.toThrow('No active raid');
  });
});

test('getInit reports the current damage board (participants + top 5)', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    await finish(run.runId, 300, 'enemy-dead', [], [], 100);

    const init = await getInit();
    expect(init.damageBoard.participants).toBe(1);
    expect(init.damageBoard.top5).toHaveLength(1);
    expect(init.damageBoard.top5[0]!.username).toBe('testuser');
    expect(init.damageBoard.top5[0]!.damage).toBe(300);
  });
});

test('normalizes a legacy raid schema (missing initialHp/shield) on read', async () => {
  await runWithContext(makeContext(), async () => {
    // Write a pre-refactor raid shape directly: has maxHp, no shield/initial fields.
    await redis.set(
      'raid:legacy',
      JSON.stringify({
        raidId: 'legacy',
        bossId: 'ember_wyrm',
        currentHp: 4940,
        maxHp: 5000,
        status: 'active',
        postId: 't3_testpost',
        subredditName: 'testsub',
      }),
    );
    await redis.set('raid:active', 'legacy');

    const init = await getInit();
    expect(init.raid.currentHp).toBe(4940);
    expect(init.raid.initialHp).toBe(5000);
    expect(init.raid.currentShield).toBe(1000);
    expect(init.raid.initialShield).toBe(1000);
  });
});
