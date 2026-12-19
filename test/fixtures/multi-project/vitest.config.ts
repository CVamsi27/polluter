import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'shared',
          include: ['shared/*.test.ts'],
          isolate: false,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'isolated',
          include: ['isolated/*.test.ts'],
          isolate: true,
          fileParallelism: false,
        },
      },
    ],
  },
});
