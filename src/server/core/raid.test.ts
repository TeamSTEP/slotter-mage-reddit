import { createDevvitTest } from '@devvit/test/server/vitest';
import { expect } from 'vitest';
import { runWithContext, redis } from '@devvit/web/server';
import type { Context } from '@devvit/web/server';
import type { RunOutcome } from '../../shared/api';
import {
  createInitialRaid,
  startRun,
  finishRun,
  getInit,
  applyPendingDamage,
  resetRaidData,
} from './raid';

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

const RAID_UID_PATTERN = /^raid_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test('creates an initial raid with a generated UID and unseeded defaults', async () => {
  await runWithContext(makeContext(), async () => {
    const raid = await createInitialRaid('t3_testpost', 'testsub');
    expect(raid.raidId).toMatch(RAID_UID_PATTERN);
    expect(raid.bossId).toBe('');
    expect(raid.currentHp).toBe(5000);
    expect(raid.currentShield).toBe(1000);
    expect(raid.initialHp).toBe(5000);
    expect(raid.initialShield).toBe(1000);
    expect(raid.status).toBe('active');
    expect(raid.postId).toBe('t3_testpost');
    expect(raid.subredditName).toBe('testsub');
    expect(raid.seeded).toBe(false);

    const secondRaid = await createInitialRaid('t3_testpost', 'testsub');
    expect(secondRaid.raidId).toMatch(RAID_UID_PATTERN);
    expect(secondRaid.raidId).not.toBe(raid.raidId);
  });
});

test('getInit returns the active raid, player state, profile info, maxTurns, and next apply time', async () => {
  await runWithContext(
    makeContext({ snoovatar: 'https://i.redd.it/snoovatar/avatars/test.png' }),
    async () => {
      const created = await createInitialRaid('t3_testpost', 'testsub');
      const init = await getInit();
      expect(init.raid.raidId).toBe(created.raidId);
      expect(init.raid.bossId).toBe('');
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
    expect(run.bossId).toBe('');
    expect(run.currentHp).toBe(5000);
    expect(run.currentShield).toBe(1000);
    expect(run.startHand).toEqual([]);
    expect(run.bonusHand).toEqual([]);
    expect(run.streak).toBe(0);
  });
});

test('startRun seeds a fresh raid once with game-declared bossId, HP, maxShield, and startingShield', async () => {
  await runWithContext(makeContext(), async () => {
    const raid = await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun({
      bossId: 'ice_junky',
      maxHp: 120,
      maxShield: 50,
      startingShield: 20,
    });
    expect(run.bossId).toBe('ice_junky');
    expect(run.currentHp).toBe(120);
    expect(run.currentShield).toBe(20);

    const init = await getInit();
    expect(init.raid.raidId).toBe(raid.raidId);
    expect(init.raid.bossId).toBe('ice_junky');
    expect(init.raid.initialHp).toBe(120);
    expect(init.raid.currentHp).toBe(120);
    expect(init.raid.initialShield).toBe(50);
    expect(init.raid.currentShield).toBe(20);
    expect(init.raid.seeded).toBe(true);

    // Subsequent runs must not re-seed an already seeded raid.
    const nextRun = await startRun({
      bossId: 'other_boss',
      maxHp: 999,
      maxShield: 999,
      startingShield: 999,
    });
    expect(nextRun.bossId).toBe('ice_junky');
    expect(nextRun.currentHp).toBe(120);
    expect(nextRun.currentShield).toBe(20);
  });
});

test('startRun supports zero startingShield and clamps out-of-range startingShield', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const zeroShieldRun = await startRun({
      bossId: 'dungeon_rat',
      maxHp: 200,
      maxShield: 40,
      startingShield: 0,
    });
    expect(zeroShieldRun.currentShield).toBe(0);
    const afterZero = await getInit();
    expect(afterZero.raid.initialShield).toBe(40);
    expect(afterZero.raid.currentShield).toBe(0);

    await createInitialRaid('t3_testpost', 'testsub');
    const clampedRun = await startRun({
      bossId: 'plague_doctor',
      maxHp: 300,
      maxShield: 60,
      startingShield: 250,
    });
    expect(clampedRun.currentShield).toBe(60);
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

test('finishRun keeps the first run’s shield damage when HP damage ties', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const first = await startRun({ maxHp: 500, maxShield: 100 });
    await finish(first.runId, 50, 'enemy-dead', [], [], 20);
    const second = await startRun();
    expect((await finish(second.runId, 50, 'enemy-dead', [], [], 70)).bestDamage).toBe(50);

    await applyPendingDamage();
    const { raid, player } = await getInit();
    expect(raid.currentHp).toBe(450);
    expect(raid.currentShield).toBe(80);
    expect(player?.totalDamage).toBe(100);
  });
});

test('finishRun rejects a run that is not over or has no game data, leaving it unfinished', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    const bad: unknown[] = [
      {},
      { runId: run.runId },
      { runId: run.runId, damage: 50, shieldDamage: 0, startHand: [], bonusHand: [] },
      { runId: run.runId, damage: 50, shieldDamage: 0, outcome: 'in-progress', startHand: [], bonusHand: [] },
      { runId: run.runId, damage: 50, shieldDamage: 0, outcome: 'enemy-dead' },
    ];
    for (const body of bad) {
      // @ts-expect-error deliberately malformed payload from the game client
      await expect(finishRun(body)).rejects.toMatchObject({ code: 'run-not-finished' });
    }
    // Nothing recorded, and the run can still be finished properly afterwards.
    expect((await getInit()).damageBoard.participants).toBe(0);
    const ok = await finish(run.runId, 50);
    expect(ok.status).toBe('recorded');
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

test('finishRun returns the submitted score on a duplicate, not the window best', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const first = await startRun();
    await finish(first.runId, 200);
    const second = await startRun();
    expect((await finish(second.runId, 100)).bestDamage).toBe(200);

    const duplicate = await finish(second.runId, 999);
    expect(duplicate).toMatchObject({ status: 'duplicate', bestDamage: 100 });
    const { damageBoard, player } = await getInit();
    expect(damageBoard.top5).toEqual([{ username: 'testuser', damage: 200 }]);
    expect(player?.totalDamage).toBe(300);
  });
});

test('finishRun marks a late run finished without crediting damage or player progress', async () => {
  await runWithContext(makeContext(), async () => {
    const raid = await createInitialRaid('t3_testpost', 'testsub');
    const winning = await startRun({ maxHp: 50 });
    const late = await startRun();
    await finish(winning.runId, 50);
    await applyPendingDamage();
    const before = await getInit();
    expect(before.raid.raidId).not.toBe(raid.raidId);

    const closed = await finish(late.runId, 25, 'turn-limit', ['late']);
    expect(closed).toEqual({
      runId: late.runId,
      status: 'raid-closed',
      bestDamage: 0,
      currentHp: 0,
      currentShield: 0,
      streak: before.player!.streak,
      totalDamage: before.player!.totalDamage,
    });
    expect(await redis.hGetAll(`raid:${raid.raidId}:pending`)).toEqual({});
    const after = await getInit();
    expect(after.player).toEqual(before.player);
    expect(after.damageBoard.participants).toBe(0);
    expect(await finish(late.runId, 999)).toMatchObject({ status: 'duplicate', bestDamage: 25 });
  });
});

test('finishRun does not start a streak on the first run of a day', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    expect(run.streak).toBe(0);
    await finish(run.runId, 100);
    let init = await getInit();
    expect(init.player!.streak).toBe(0);

    // Second run the same day keeps the streak at 0.
    const run2 = await startRun();
    expect(run2.streak).toBe(0);
    await finish(run2.runId, 100);
    init = await getInit();
    expect(init.player!.streak).toBe(0);
  });
});

test('streak becomes 1 on the second consecutive day and is offered at run start', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await redis.set(
      'player:t2_testuser',
      JSON.stringify({
        streak: 0,
        lastRunDay: yesterday,
        startHand: [],
        bonusHand: [],
        totalDamage: 0,
      }),
    );

    const run = await startRun();
    // startRun reports the streak the player will have after this run, so the
    // reward picker can appear on the returning day.
    expect(run.streak).toBe(1);
    await finish(run.runId, 100);
    const init = await getInit();
    expect(init.player!.streak).toBe(1);
  });
});

test('streak resets to 0 after a missed day', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    await redis.set(
      'player:t2_testuser',
      JSON.stringify({
        streak: 4,
        lastRunDay: twoDaysAgo,
        startHand: [],
        bonusHand: [],
        totalDamage: 0,
      }),
    );

    const run = await startRun();
    expect(run.streak).toBe(0);
    await finish(run.runId, 100);
    const init = await getInit();
    expect(init.player!.streak).toBe(0);
  });
});

test('finishRun returns the updated streak and lifetime damage', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    const result = await finish(run.runId, 150);
    expect(result.streak).toBe(0);
    expect(result.totalDamage).toBe(150);

    const duplicate = await finish(run.runId, 999);
    expect(duplicate).toMatchObject({
      status: 'duplicate',
      streak: 0,
      totalDamage: 150,
    });
  });
});

test('finishRun dedupes and caps the submitted bonus hand', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await redis.set(
      'player:t2_testuser',
      JSON.stringify({
        streak: 2,
        lastRunDay: yesterday,
        startHand: [],
        bonusHand: ['sym_a'],
        totalDamage: 10,
      }),
    );

    const run = await startRun();
    const result = await finish(run.runId, 100, 'enemy-dead', [], [
      'sym_a',
      'sym_a',
      'sym_b',
      'sym_c',
      'sym_d',
    ]);
    expect(result.streak).toBe(3);
    expect(result.totalDamage).toBe(110);

    const init = await getInit();
    // Three are allowed for a streak of 3; the duplicate and the fourth are dropped.
    expect(init.player!.bonusHand).toEqual(['sym_a', 'sym_b', 'sym_c']);
  });
});

test('finishRun never drops bonus cards the player already owns', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const today = new Date().toISOString().slice(0, 10);
    await redis.set(
      'player:t2_testuser',
      JSON.stringify({
        streak: 1,
        lastRunDay: today,
        startHand: [],
        bonusHand: ['sym_a', 'sym_b', 'sym_c', 'sym_d'],
        totalDamage: 0,
      }),
    );

    const run = await startRun();
    await finish(run.runId, 50, 'enemy-dead', [], []);

    const init = await getInit();
    expect(init.player!.bonusHand).toEqual(['sym_a', 'sym_b', 'sym_c', 'sym_d']);
  });
});

test('finishRun persists the game-emitted hands', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    // Returning player: the streak is 1 during this run, so one bonus card is valid.
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await redis.set(
      'player:t2_testuser',
      JSON.stringify({
        streak: 0,
        lastRunDay: yesterday,
        startHand: [],
        bonusHand: [],
        totalDamage: 0,
      }),
    );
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

test('applyPendingDamage subtracts HP and shield damage independently and injects updated stats into next run', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ bossId: 'ice_junky', maxHp: 5000, maxShield: 1000, startingShield: 800 });
    const run = await startRun();
    await finish(run.runId, 300, 'enemy-dead', [], [], 200);

    const result = await applyPendingDamage();
    expect(result.applied).toBe(true);

    const init = await getInit();
    // 300 HP damage and 200 shield damage applied to their own pools.
    expect(init.raid.currentHp).toBe(4700);
    expect(init.raid.currentShield).toBe(600);

    // Next player starting a run receives the persisted current boss stats.
    const followUpRun = await startRun({
      bossId: 'ice_junky',
      maxHp: 5000,
      maxShield: 1000,
      startingShield: 800,
    });
    expect(followUpRun.bossId).toBe('ice_junky');
    expect(followUpRun.currentHp).toBe(4700);
    expect(followUpRun.currentShield).toBe(600);
  });
});

test('applyPendingDamage sums all players and defeats the boss, rotating to a new UID raid', async () => {
  await runWithContext(makeContext(), async () => {
    const firstRaid = await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ bossId: 'ice_junky', maxHp: 5000, maxShield: 1000 });
    const run = await startRun();
    await finish(run.runId, 7000, 'enemy-dead');

    const result = await applyPendingDamage();
    expect(result.applied).toBe(true);

    const init = await getInit();
    // Boss defeated and rotated to a fresh (unseeded) raid with a new UID.
    expect(init.raid.raidId).toMatch(RAID_UID_PATTERN);
    expect(init.raid.raidId).not.toBe(firstRaid.raidId);
    expect(init.raid.bossId).toBe('');
    expect(init.raid.seeded).toBe(false);
    expect(init.damageBoard.participants).toBe(0);
    expect(init.latestDefeat).not.toBeNull();
    expect(init.latestDefeat!.raidId).toBe(firstRaid.raidId);
    expect(init.latestDefeat!.bossId).toBe('ice_junky');
    expect(init.latestDefeat!.nextRaidId).toBe(init.raid.raidId);
  });
});

test('multiple players each contribute their best damage', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ bossId: 'ice_junky', maxHp: 5000, maxShield: 1000 });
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

test('resetRaidData clears the active raid, pending damage, defeat banner, and caller state', async () => {
  await runWithContext(makeContext(), async () => {
    const created = await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun({
      bossId: 'ice_junky',
      maxHp: 120,
      maxShield: 50,
      startingShield: 20,
    });
    await finish(run.runId, 40, 'enemy-dead', [], [], 10);
    await redis.set('raid:latestDefeat', '{"eventId":"evt_test"}');

    await resetRaidData();

    expect(await redis.get('raid:active')).toBeUndefined();
    expect(await redis.get(`raid:${created.raidId}`)).toBeUndefined();
    expect(await redis.hGet(`raid:${created.raidId}:pending`, 't2_testuser')).toBeUndefined();
    expect(await redis.get('raid:latestDefeat')).toBeUndefined();
    expect(await redis.get('player:t2_testuser')).toBeUndefined();

    // The next init inside a post self-heals a fresh, unseeded raid.
    const init = await getInit();
    expect(init.raid.raidId).not.toBe(created.raidId);
    expect(init.raid.seeded).toBe(false);
    expect(init.player!.streak).toBe(0);
  });
});

test('getInit lazily creates a raid when none exists but there is a post', async () => {
  await runWithContext(makeContext(), async () => {
    const init = await getInit();
    expect(init.raid.raidId).toMatch(RAID_UID_PATTERN);
    expect(init.raid.bossId).toBe('');
    expect(init.raid.seeded).toBe(false);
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
