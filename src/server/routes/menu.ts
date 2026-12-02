import { Hono } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { createPost } from '../core/post';
import { createInitialRaid, resetRaidData } from '../core/raid';

export const menu = new Hono();

menu.post('/post-create', async (c) => {
  try {
    const post = await createPost();
    await createInitialRaid(post.id, context.subredditName ?? '');

    return c.json<UiResponse>(
      {
        navigateTo: `https://reddit.com/r/${context.subredditName}/comments/${post.id}`,
      },
      200
    );
  } catch (error) {
    console.error(`Error creating post: ${error}`);
    return c.json<UiResponse>(
      {
        showToast: 'Failed to create post',
      },
      400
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
      200
    );
  } catch (error) {
    console.error(`Error resetting raid data: ${error}`);
    return c.json<UiResponse>(
      {
        showToast: 'Failed to reset raid data',
      },
      400
    );
  }
});
