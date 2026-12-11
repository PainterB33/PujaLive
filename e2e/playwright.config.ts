import { defineConfig } from '@playwright/test';

/**
 * E2E against a running PujaLive instance (RNF-013, §9): the CI job boots
 * Postgres + the compiled backend (which also serves the built SPA) and then
 * runs this suite. Locally: `docker compose up`, `npm run seed`, then
 * `npm --prefix e2e test`.
 */
export default defineConfig({
  testDir: './tests',
  timeout: 180_000,
  expect: { timeout: 15_000 },
  // One worker: all specs share the same database and auction state.
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
    trace: 'retain-on-failure',
  },
});
