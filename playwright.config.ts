import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const root = path.resolve(import.meta.dirname);
const isolatedRun = process.env.SECUREDESK_E2E_DIR;
const runtimeDir = path.resolve(isolatedRun ?? path.join(root, '.local', 'e2e'));
const alertFile = path.join(runtimeDir, 'alerts', 'security-alerts.jsonl');
process.env.ALERT_FILE_PATH = alertFile;
if (process.env.DATABASE_TEST_TEMPLATE !== 'securedesk_template') {
  throw new Error('Start Playwright with the PostgreSQL test runner.');
}
const commonEnv = {
  ...process.env,
  APP_ORIGIN: 'http://localhost:4200',
  AUDIT_ANCHOR_PATH: process.env.DATABASE_TEST_ANCHOR_PATH ?? '',
  ALERT_FILE_PATH: alertFile,
  LOKI_PUSH_URL: '',
  CANARYTOKENS_WEBHOOK_SECRET: '',
  CSRF_SECRET: 'e2e-only-csrf-secret-with-at-least-32-bytes',
  TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString('base64'),
  COOKIE_SECURE: 'false',
  // The Angular dev proxy appends its loopback hop to the synthetic browser address.
  TRUST_PROXY: 'true',
  TRUSTED_PROXY_HOPS: '2',
  CAPTCHA_LOGIN_PROVIDER: 'internal',
  CAPTCHA_PASSWORD_CHANGE_PROVIDER: 'turnstile',
  CAPTCHA_HMAC_SECRET: 'e2e-only-internal-captcha-hmac-secret',
  CAPTCHA_TEST_MODE: 'true',
  TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
  CAPTCHA_EXPECTED_HOSTNAME: 'localhost',
  TURNSTILE_VERIFY_URL: 'http://127.0.0.1:3100/siteverify',
  CANARY_ALERTS_ENABLED: 'false',
  ALERT_WEBHOOK_URL: '',
};

export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './tests/e2e/global-setup.ts',
  outputDir: isolatedRun ? path.join(isolatedRun, 'playwright') : './.local/playwright',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    [
      'html',
      {
        outputFolder: isolatedRun
          ? path.join(isolatedRun, 'playwright-report')
          : '.local/playwright-report',
        open: 'never',
      },
    ],
  ],
  use: {
    baseURL: 'http://localhost:4200',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
  },
  webServer: [
    {
      command: 'node --experimental-strip-types tests/e2e/turnstile-stub.ts',
      cwd: root,
      url: 'http://127.0.0.1:3100/health',
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: 'npm run dev -w apps/backend',
      cwd: root,
      env: { ...commonEnv, NODE_ENV: 'development' },
      url: 'http://localhost:3000/api/health',
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: 'npm run start -w apps/frontend',
      cwd: root,
      env: commonEnv,
      url: 'http://localhost:4200',
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
