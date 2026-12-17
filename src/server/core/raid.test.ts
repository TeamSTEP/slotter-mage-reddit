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
  carryOver,
  skipCarryOver,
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
  turnsUsed?: number,
) {
  return finishRun({ runId, damage, shieldDamage, outcome, startHand, bonusHand, turnsUsed });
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
      expect(init.tuning.syncIntervalMs).toBeGreaterThan(0);
      expect(init.tuning.turnBonusPoints).toBeGreaterThanOrEqual(0);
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

test('finishRun records total damage (HP + shield) in the board', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    const result = await finish(run.runId, 300, 'enemy-dead', [], [], 100);
    expect(result.status).toBe('recorded');
    expect(result.bestDamage).toBe(400);

    const init = await getInit();
    expect(init.damageBoard.participants).toBe(1);
    expect(init.damageBoard.top5[0]!.damage).toBe(400);
    expect(init.damageBoard.top5[0]!.hpDamage).toBe(300);
    expect(init.damageBoard.top5[0]!.shieldDamage).toBe(100);
  });
});

test('finishRun keeps the best HP and best shield independently, never reverting prior damage', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');

    // First run: 200 HP, 0 shield.
    const run1 = await startRun();
    await finish(run1.runId, 200, 'enemy-dead', [], [], 0);

    // Replay: lower HP but higher shield. HP best stays 200, shield best becomes 70.
    const run2 = await startRun();
    await finish(run2.runId, 100, 'enemy-dead', [], [], 70);

    const init = await getInit();
    expect(init.raid.pendingHp).toBe(200);
    expect(init.raid.pendingShield).toBe(70);
    expect(init.damageBoard.top5[0]!.damage).toBe(270);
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
      { runId: run.runId, damage: 50, shieldDamage: 0, outcome: 'enemy-dead', startHand: [] },
      { runId: run.runId, damage: 50, shieldDamage: 0, outcome: 'enemy-dead', startHand: 'not-an-array', bonusHand: [] },
      { runId: run.runId, damage: 50, shieldDamage: 0, outcome: 'enemy-dead', startHand: [1, 2], bonusHand: [] },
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

test('finishRun does not start a streak on the first run of a day', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    expect(run.streak).toBe(0);
    await finish(run.runId, 100);
    let init = await getInit();
    expect(init.player!.streak).toBe(0);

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

test('finishRun returns the updated streak and lifetime damage (HP + shield)', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    const result = await finish(run.runId, 100, 'enemy-dead', [], [], 50);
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

test('finishRun records a Unity-shaped finish that omits startHand and preserves the stored hand', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await redis.set(
      'player:t2_testuser',
      JSON.stringify({
        streak: 0,
        lastRunDay: yesterday,
        startHand: ['symbol_fire', 'symbol_leaf'],
        bonusHand: [],
        totalDamage: 0,
      }),
    );

    const run = await startRun();
    // The Unity game omits startHand entirely; the server must fall back to the
    // hand snapshotted on the RunRecord at run start.
    const result = await finishRun({
      runId: run.runId,
      damage: 40,
      shieldDamage: 10,
      outcome: 'enemy-dead',
      bonusHand: ['symbol_thorn'],
      turnsUsed: 5,
    });
    expect(result.status).toBe('recorded');

    const init = await getInit();
    expect(init.damageBoard.participants).toBe(1);
    expect(init.player!.startHand).toEqual(['symbol_fire', 'symbol_leaf']);
    expect(init.player!.bonusHand).toEqual(['symbol_thorn']);

    const duplicate = await finishRun({
      runId: run.runId,
      damage: 40,
      shieldDamage: 10,
      outcome: 'enemy-dead',
      bonusHand: ['symbol_thorn'],
    });
    expect(duplicate.status).toBe('duplicate');
  });
});

test('applyPendingDamage skips when there is no pending damage', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const result = await applyPendingDamage({ force: true });
    expect(result.applied).toBe(false);
  });
});

test('applyPendingDamage commits pending HP and shield on a forced sync and keeps the ledger', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ bossId: 'ice_junky', maxHp: 5000, maxShield: 1000, startingShield: 800 });
    const run = await startRun();
    await finish(run.runId, 300, 'enemy-dead', [], [], 200);

    const result = await applyPendingDamage({ force: true });
    expect(result.applied).toBe(true);

    const init = await getInit();
    expect(init.raid.currentHp).toBe(4700);
    expect(init.raid.currentShield).toBe(600);
    expect(init.raid.pendingHp).toBe(0);
    // The cumulative ledger still reports the player's total contribution.
    expect(init.damageBoard.top5[0]!.damage).toBe(500);
  });
});

test('finishRun settles the boss immediately when pending HP reaches committed HP and records the last blow', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ bossId: 'ice_junky', maxHp: 100, maxShield: 100 });
    const run = await startRun();
    const result = await finish(run.runId, 100, 'enemy-dead');
    expect(result.status).toBe('recorded');
    expect(result.killedBoss).toBe(true);
    expect(result.raidStatus).toBe('defeated');
    expect(result.currentHp).toBe(0);
    expect(result.pendingHp).toBe(0);

    const init = await getInit();
    expect(init.raid.status).toBe('defeated');
    expect(init.raid.currentHp).toBe(0);
    expect(init.raid.lastBlow).not.toBeNull();
    expect(init.raid.lastBlow!.username).toBe('testuser');
    expect(init.raid.lastBlow!.damage).toBe(100);
  });
});

test('finishRun marks a late run finished without crediting damage or player progress', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const winning = await startRun({ maxHp: 50 });
    const late = await startRun();
    await finish(winning.runId, 50);
    const before = await getInit();
    expect(before.raid.status).toBe('defeated');

    const closed = await finish(late.runId, 25, 'turn-limit', ['late']);
    expect(closed.status).toBe('raid-closed');
    expect(closed.bestDamage).toBe(0);
    expect(closed.streak).toBe(before.player!.streak);
    expect(closed.totalDamage).toBe(before.player!.totalDamage);

    const after = await getInit();
    expect(after.player).toEqual(before.player);
  });
});

test('multiple players each contribute their best damage to the board', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ bossId: 'ice_junky', maxHp: 5000, maxShield: 1000 });
    const run1 = await startRun();
    await finish(run1.runId, 200, 'enemy-dead', [], [], 50);
  });
  await runWithContext(makeContext({ userId: 't2_player2', username: 'player2' }), async () => {
    const run2 = await startRun();
    await finish(run2.runId, 300, 'enemy-dead', [], [], 0);
  });

  await runWithContext(makeContext(), async () => {
    const init = await getInit();
    expect(init.damageBoard.participants).toBe(2);
    expect(init.damageBoard.top5[0]!.username).toBe('player2');
    expect(init.damageBoard.top5[0]!.damage).toBe(300);
    expect(init.damageBoard.top5[1]!.damage).toBe(250);
  });
});

test('resetRaidData clears the active raid, pending damage, ledger, defeat banner, tuning, and caller state', async () => {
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
    await redis.set('raid:config:syncIntervalMs', '60000');

    await resetRaidData();

    expect(await redis.get('raid:active')).toBeUndefined();
    expect(await redis.get(`raid:${created.raidId}`)).toBeUndefined();
    expect(await redis.hGet(`raid:${created.raidId}:pending`, 't2_testuser')).toBeUndefined();
    expect(await redis.hGet(`raid:${created.raidId}:ledger`, 't2_testuser')).toBeUndefined();
    expect(await redis.get('raid:latestDefeat')).toBeUndefined();
    expect(await redis.get('raid:config:syncIntervalMs')).toBeUndefined();
    expect(await redis.get('player:t2_testuser')).toBeUndefined();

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

test('getInit reports the current damage board (participants + top 5) with total damage and score', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const run = await startRun();
    await finish(run.runId, 300, 'enemy-dead', [], [], 100, 5);

    const init = await getInit();
    expect(init.damageBoard.participants).toBe(1);
    expect(init.damageBoard.top5).toHaveLength(1);
    expect(init.damageBoard.top5[0]!.username).toBe('testuser');
    expect(init.damageBoard.top5[0]!.damage).toBe(400);
    expect(init.damageBoard.top5[0]!.bestTurns).toBe(5);
    // 15 - 5 = 10 saved turns * 100 points default.
    expect(init.damageBoard.top5[0]!.score).toBe(400 + 10 * 100);
  });
});

test('normalizes a legacy raid schema (missing initialHp/shield) on read', async () => {
  await runWithContext(makeContext(), async () => {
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

function seedPlayer(player: Record<string, unknown>) {
  return redis.set('player:t2_testuser', JSON.stringify(player));
}

function seedDefeatedRaid(raidId: string) {
  return redis.set(
    `raid:${raidId}`,
    JSON.stringify({
      raidId,
      bossId: 'ice_junky',
      currentHp: 0,
      currentShield: 0,
      initialHp: 100,
      initialShield: 100,
      pendingHp: 0,
      pendingShield: 0,
      status: 'defeated',
      postId: 't3_oldpost',
      subredditName: 'testsub',
      lastAppliedAt: new Date().toISOString(),
      seeded: true,
      defeatedAt: new Date().toISOString(),
      lastBlow: null,
      nextPostId: null,
      prevPostId: null,
      finalizePending: false,
    }),
  );
}

function seedDamageLedger(raidId: string) {
  return redis.hSet(`raid:${raidId}:ledger`, {
    t2_testuser: JSON.stringify({ username: 'testuser', snoovatar: null, hpDamage: 60, shieldDamage: 40, bestTurns: 5 }),
  });
}

test('startRun returns a carry-over prompt when transitioning from a defeated raid with damage and an unbroken streak', async () => {
  await runWithContext(makeContext(), async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await seedPlayer({
      streak: 0,
      lastRunDay: yesterday,
      startHand: [],
      bonusHand: ['sym_a', 'sym_b', 'sym_c'],
      totalDamage: 100,
      lastRaidId: 'raid_old',
    });
    await seedDefeatedRaid('raid_old');
    await seedDamageLedger('raid_old');
    await createInitialRaid('t3_testpost', 'testsub');

    const run = await startRun();
    expect(run.runId).toBe('');
    expect(run.carryOver).toEqual({ cards: ['sym_a', 'sym_b', 'sym_c'] });

    const result = await carryOver('sym_b');
    expect(result.bonusHand).toEqual(['sym_b']);

    const next = await startRun();
    expect(next.carryOver).toBeUndefined();
    expect(next.runId).toBeTruthy();
    expect(next.bonusHand).toEqual(['sym_b']);
  });
});

test('startRun clears the bonus hand when the streak broke at the transition', async () => {
  await runWithContext(makeContext(), async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    await seedPlayer({
      streak: 4,
      lastRunDay: twoDaysAgo,
      startHand: [],
      bonusHand: ['sym_a', 'sym_b'],
      totalDamage: 100,
      lastRaidId: 'raid_old',
    });
    await seedDefeatedRaid('raid_old');
    await seedDamageLedger('raid_old');
    await createInitialRaid('t3_testpost', 'testsub');

    const run = await startRun();
    expect(run.carryOver).toBeUndefined();
    expect(run.runId).toBeTruthy();

    const player = JSON.parse((await redis.get('player:t2_testuser')) as string) as {
      bonusHand: string[];
    };
    expect(player.bonusHand).toEqual([]);
  });
});

test('carryOver accepts a case/whitespace variant and persists the stored spelling', async () => {
  await runWithContext(makeContext(), async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await seedPlayer({
      streak: 0,
      lastRunDay: yesterday,
      startHand: [],
      bonusHand: ['runicbolt', 'frostbite'],
      totalDamage: 100,
      lastRaidId: 'raid_old',
    });
    await seedDefeatedRaid('raid_old');
    await seedDamageLedger('raid_old');
    await createInitialRaid('t3_testpost', 'testsub');

    const run = await startRun();
    expect(run.carryOver).toEqual({ cards: ['runicbolt', 'frostbite'] });

    const result = await carryOver('  RunicBolt ');
    expect(result.bonusHand).toEqual(['runicbolt']);

    const next = await startRun();
    expect(next.carryOver).toBeUndefined();
    expect(next.bonusHand).toEqual(['runicbolt']);
  });
});

test('finishRun collapses case-variant duplicates before applying the cap', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await seedPlayer({
      streak: 2,
      lastRunDay: yesterday,
      startHand: [],
      bonusHand: ['RunicBolt'],
      totalDamage: 0,
    });

    const run = await startRun();
    await finish(run.runId, 10, 'enemy-dead', [], ['runicbolt', 'FROSTBITE', 'stonewall', 'extra_card']);

    const init = await getInit();
    // streak becomes 3; previous(1 distinct) + submitted deduped -> capped at 3, no double slot.
    expect(init.player!.bonusHand).toEqual(['runicbolt', 'frostbite', 'stonewall']);
  });
});

test('skipCarryOver consumes the transition without clearing ownership', async () => {
  await runWithContext(makeContext(), async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await seedPlayer({
      streak: 0,
      lastRunDay: yesterday,
      startHand: [],
      bonusHand: ['runicbolt'],
      totalDamage: 100,
      lastRaidId: 'raid_old',
    });
    await seedDefeatedRaid('raid_old');
    await seedDamageLedger('raid_old');
    await createInitialRaid('t3_testpost', 'testsub');

    const run = await startRun();
    expect(run.carryOver).toEqual({ cards: ['runicbolt'] });

    const skipped = await skipCarryOver();
    expect(skipped.bonusHand).toEqual(['runicbolt']);

    const next = await startRun();
    expect(next.carryOver).toBeUndefined();
    expect(next.runId).toBeTruthy();
    expect(next.bonusHand).toEqual(['runicbolt']);
  });
});

test('startRun clears the bonus hand when the player dealt no damage to the defeated boss', async () => {
  await runWithContext(makeContext(), async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await seedPlayer({
      streak: 0,
      lastRunDay: yesterday,
      startHand: [],
      bonusHand: ['sym_a'],
      totalDamage: 0,
      lastRaidId: 'raid_old',
    });
    await seedDefeatedRaid('raid_old');
    await createInitialRaid('t3_testpost', 'testsub');

    const run = await startRun();
    expect(run.carryOver).toBeUndefined();
    expect(run.runId).toBeTruthy();

    const player = JSON.parse((await redis.get('player:t2_testuser')) as string) as {
      bonusHand: string[];
    };
    expect(player.bonusHand).toEqual([]);
  });
});
