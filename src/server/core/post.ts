import { reddit } from '@devvit/web/server';

// TODO: make new game posts per boss
export const createPost = async () => {
  return await reddit.submitCustomPost({
    title: 'Slotter Mage',
  });
};
