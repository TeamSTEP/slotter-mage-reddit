import { createDevvitTest } from '@devvit/test/server/vitest';
import { expect } from 'vitest';
import { runWithContext } from '@devvit/web/server';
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
) {
  return finishRun({ runId, damage, outcome, startHand, bonusHand });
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

test('getInit returns the active raid, player state, and next apply time', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    const init = await getInit();
    expect(init.raid.raidId).toBe('raid_1');
    expect(init.raid.bossId).toBe('ember_wyrm');
    expect(init.player).not.toBeNull();
    expect(init.player!.streak).toBe(0);
    expect(init.player!.startHand).toEqual([]);
    expect(init.player!.bonusHand).toEqual([]);
    expect(init.latestDefeat).toBeNull();
    expect(init.realtimeChannel).toBe('raid_updates');
    expect(init.nextApplyAt).toBeTruthy();
  });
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

    // Second run the same day does not increment the streak.
    const run2 = await startRun();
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

test('applyPendingDamage applies damage to shield first, then HP', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    // Seed to a known state.
    await startRun({ maxHp: 5000, maxShield: 1000 });
    const run = await startRun();
    await finish(run.runId, 300);

    const result = await applyPendingDamage();
    expect(result.applied).toBe(true);

    const init = await getInit();
    // 300 damage absorbed by the 1000 shield; HP untouched.
    expect(init.raid.currentShield).toBe(700);
    expect(init.raid.currentHp).toBe(5000);
  });
});

test('applyPendingDamage spills past shield into HP', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost', 'testsub');
    await startRun({ maxHp: 5000, maxShield: 1000 });
    const run = await startRun();
    await finish(run.runId, 1500);

    await applyPendingDamage();

    const init = await getInit();
    // 1000 to shield, 500 to HP.
    expect(init.raid.currentShield).toBe(0);
    expect(init.raid.currentHp).toBe(4500);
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
    // 200 + 300 = 500 damage, all absorbed by the 1000 shield.
    expect(init.raid.currentShield).toBe(500);
    expect(init.raid.currentHp).toBe(5000);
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
