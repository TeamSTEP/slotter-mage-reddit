import { reddit } from '@devvit/web/server';

export const createPost = async (title = 'Slotter Mage') => {
  return await reddit.submitCustomPost({
    title,
  });
};
