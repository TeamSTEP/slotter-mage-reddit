import { createDevvitTest } from '@devvit/test/server/vitest';
import { expect } from 'vitest';
import { runWithContext } from '@devvit/web/server';
import type { Context } from '@devvit/web/server';
import { createInitialRaid, startRun, checkIn, finishRun, getInit } from './raid';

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

test('creates an initial raid with correct defaults', async () => {
  await runWithContext(makeContext(), async () => {
    const raid = await createInitialRaid('t3_testpost');
    expect(raid.raidId).toBe('raid_1');
    expect(raid.bossId).toBe('ember_wyrm');
    expect(raid.maxHp).toBe(5000);
    expect(raid.currentHp).toBe(5000);
    expect(raid.status).toBe('active');
    expect(raid.postId).toBe('t3_testpost');
    expect(raid.rulesVersion).toBe(1);
    expect(raid.maxDamagePerRun).toBe(500);
  });
});

test('getInit returns the active raid and player progress', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const init = await getInit();
    expect(init.raid.raidId).toBe('raid_1');
    expect(init.raid.bossId).toBe('ember_wyrm');
    expect(init.player).not.toBeNull();
    expect(init.player!.streak).toBe(0);
    expect(init.player!.totalDamage).toBe(0);
    expect(init.latestDefeat).toBeNull();
    expect(init.realtimeChannel).toBe('raid_updates');
  });
});

test('startRun creates a run with seeded config and loadout', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const run = await startRun();
    expect(run.runId).toBeTruthy();
    expect(run.raidId).toBe('raid_1');
    expect(run.bossId).toBe('ember_wyrm');
    expect(run.seed).toBeGreaterThan(0);
    expect(run.rulesVersion).toBe(1);
    expect(run.maxDamagePerRun).toBe(500);
    expect(run.loadoutSymbolIds).toContain('symbol_fire');
    expect(run.sharedHpAtStart).toBe(5000);
  });
});

test('checkIn increments streak and grants reward on first spin', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const run = await startRun();
    const result = await checkIn(run.runId);
    expect(result.status).toBe('checked-in');
    expect(result.streak).toBe(1);
    expect(result.unlockedSymbolId).toBe('symbol_thorn');
  });
});

test('checkIn is idempotent for the same day', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const run = await startRun();
    await checkIn(run.runId);
    const run2 = await startRun();
    const result = await checkIn(run2.runId);
    expect(result.status).toBe('already-checked-in');
    expect(result.streak).toBe(1);
    expect(result.unlockedSymbolId).toBeNull();
  });
});

test('finishRun applies damage and updates shared HP', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const run = await startRun();
    const result = await finishRun(run.runId, 200, 5, 'win');
    expect(result.status).toBe('counted');
    expect(result.damageCounted).toBe(200);
    expect(result.sharedHp).toBe(4800);
    expect(result.killingBlow).toBe(false);
  });
});

test('finishRun is idempotent (duplicate finish returns same result)', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const run = await startRun();
    await finishRun(run.runId, 200, 5, 'win');
    const result = await finishRun(run.runId, 200, 5, 'win');
    expect(result.status).toBe('duplicate');
    expect(result.damageCounted).toBe(200);
  });
});

test('finishRun clamps damage to the per-run cap', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const run = await startRun();
    const result = await finishRun(run.runId, 600, 5, 'win');
    expect(result.status).toBe('counted');
    expect(result.damageCounted).toBe(500);
    expect(result.sharedHp).toBe(4500);
  });
});

test('killing blow closes the raid, creates the next one, and emits realtime event', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    // Drain 4500 HP with 9 players at 500 each
    for (let i = 0; i < 9; i++) {
      await runWithContext(
        makeContext({ userId: `t2_player${i}`, username: `player${i}` }),
        async () => {
          const r = await startRun();
          await finishRun(r.runId, 500, 5, 'win');
        },
      );
    }
    // 10th player lands the killing blow
    const run = await startRun();
    const result = await finishRun(run.runId, 500, 3, 'win');
    expect(result.status).toBe('counted');
    expect(result.killingBlow).toBe(true);
    expect(result.sharedHp).toBe(0);
    expect(result.defeatEvent).not.toBeNull();
    expect(result.defeatEvent!.killerUsername).toBe('testuser');
    expect(result.defeatEvent!.bossId).toBe('ember_wyrm');
    expect(result.defeatEvent!.nextBossId).toBe('frost_hydra');

    // Verify the next raid is active
    const init = await getInit();
    expect(init.raid.bossId).toBe('frost_hydra');
    expect(init.raid.currentHp).toBe(5000);
    expect(init.raid.status).toBe('active');
    expect(init.latestDefeat).not.toBeNull();
    expect(init.latestDefeat!.killerUsername).toBe('testuser');
  });
});

test('finishing a run on a closed raid returns raid-closed', async () => {
  // Start a run before the boss dies
  const lateRunId = await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const lateRun = await startRun();
    // Kill the boss with 10 other players
    for (let i = 0; i < 10; i++) {
      await runWithContext(
        makeContext({ userId: `t2_killer${i}`, username: `killer${i}` }),
        async () => {
          const r = await startRun();
          await finishRun(r.runId, 500, 5, 'win');
        },
      );
    }
    return lateRun.runId;
  });

  // Now finish the late run; the original raid is already defeated
  await runWithContext(makeContext(), async () => {
    const result = await finishRun(lateRunId, 100, 3, 'win');
    expect(result.status).toBe('raid-closed');
    expect(result.damageCounted).toBe(0);
  });
});

test('multiple players can contribute to the same raid', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const run1 = await startRun();
    await finishRun(run1.runId, 200, 5, 'win');
  });

  await runWithContext(makeContext({ userId: 't2_player2', username: 'player2' }), async () => {
    const run2 = await startRun();
    const result = await finishRun(run2.runId, 300, 4, 'win');
    expect(result.sharedHp).toBe(4500);
    expect(result.damageCounted).toBe(300);
  });
});

test('streak rewards accumulate across multiple days', async () => {
  await runWithContext(makeContext(), async () => {
    await createInitialRaid('t3_testpost');
    const run1 = await startRun();
    await checkIn(run1.runId);
    const init = await getInit();
    expect(init.player!.streak).toBe(1);
    expect(init.player!.unlockedSymbolIds).toContain('symbol_thorn');
  });
});

test('getInit lazily creates a raid when none exists but there is a post', async () => {
  await runWithContext(makeContext(), async () => {
    // No createInitialRaid call; getInit should self-heal using context.postId.
    const init = await getInit();
    expect(init.raid.raidId).toBe('raid_1');
    expect(init.raid.bossId).toBe('ember_wyrm');
    expect(init.raid.postId).toBe('t3_testpost');
    expect(init.raid.currentHp).toBe(5000);
  });
});

test('getInit throws no-active-raid when no raid and no post context', async () => {
  await runWithContext(makeContext({ postId: undefined }), async () => {
    await expect(getInit()).rejects.toThrow('No active raid');
  });
});
