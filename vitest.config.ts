import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // The only wall-clock deadline in the suite. Waits inside tests have none and fail
    // once the server goes idle (test/support/idle.ts), so this only bounds real git
    // work: the longest tests run six Ticket lifecycles in a row, which took over 30 s
    // on a loaded machine during a full parallel run.
    testTimeout: 120_000,
  },
});
