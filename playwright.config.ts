import { defineConfig } from '@playwright/test';

const realDatabase = process.env.BEJO_REAL_DATABASE_TEST === '1';

export default defineConfig({
  testDir: './tests/browser',
  testMatch: realDatabase ? '**/database.spec.ts' : '**/robustness.spec.ts',
  fullyParallel: false,
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:3100', browserName: 'chromium', trace: realDatabase ? 'off' : 'retain-on-failure' },
  webServer: {
    command: 'npm run dev',
    url: 'http://127.0.0.1:3100',
    reuseExistingServer: false,
    env: {
      NODE_ENV: 'development', PORT: '3100', APP_URL: 'http://127.0.0.1:3100',
      POCKETBASE_UPSTREAM: 'http://127.0.0.1:8090', VITE_POCKETBASE_URL: 'http://127.0.0.1:8090',
      PUBLIC_SITE: 'false', ...(realDatabase ? {} : {
        PB_ADMIN_EMAIL: '', PB_ADMIN_PASSWORD: '',
        PB_SYNC_EMAIL: '', PB_SYNC_PASSWORD: '', DEV_PASSWORD_HASH: '',
      }),
    },
  },
});
