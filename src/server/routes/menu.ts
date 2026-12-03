import { Hono } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { createPost } from '../core/post';
import { createInitialRaid, resetRaidData } from '../core/raid';
import { getRaidTuning } from '../core/config';

export const menu = new Hono();

menu.post('/post-create', async (c) => {
  try {
    const post = await createPost();
    await createInitialRaid(post.id, context.subredditName ?? '');

    return c.json<UiResponse>(
      {
        navigateTo: `https://reddit.com/r/${context.subredditName}/comments/${post.id}`,
      },
      200,
    );
  } catch (error) {
    console.error(`Error creating post: ${error}`);
    return c.json<UiResponse>(
      {
        showToast: 'Failed to create post',
      },
      400,
    );
  }
});

menu.post('/reset-raid', async (c) => {
  try {
    await resetRaidData();
    return c.json<UiResponse>(
      {
        showToast: 'Raid data cleared. Reload the post to start a fresh raid.',
      },
      200,
    );
  } catch (error) {
    console.error(`Error resetting raid data: ${error}`);
    return c.json<UiResponse>(
      {
        showToast: 'Failed to reset raid data',
      },
      400,
    );
  }
});

menu.post('/raid-tuning', async (c) => {
  try {
    const tuning = await getRaidTuning();
    return c.json<UiResponse>(
      {
        showForm: {
          name: 'raidTuningForm',
          form: {
            title: 'Raid tuning',
            description:
              'How often pending damage is committed to the boss, and the per-turn score bonus.',
            fields: [
              {
                type: 'number',
                name: 'syncIntervalSeconds',
                label: 'Damage sync interval (seconds)',
                helpText: 'Minimum 60 seconds (scheduler runs every minute).',
                defaultValue: Math.round(tuning.syncIntervalMs / 1000),
                required: true,
              },
              {
                type: 'number',
                name: 'turnBonusPoints',
                label: 'Turn bonus points',
                helpText: 'Points awarded per turn saved (fewer turns = higher bonus).',
                defaultValue: tuning.turnBonusPoints,
                required: true,
              },
            ],
          },
        },
      },
      200,
    );
  } catch (error) {
    console.error(`Error loading raid tuning: ${error}`);
    return c.json<UiResponse>({ showToast: 'Failed to load raid tuning' }, 400);
  }
});
