import { afterEach } from 'vitest';
import { cleanTestDatabases } from './postgres';

afterEach(cleanTestDatabases);

// Runs before every test file, so the results do not depend on what a developer's shell has
// loaded from `.env`. `.env.example` sets NODE_ENV=development and COOKIE_SECURE=false, and with
// those two exported hundreds of tests fail: Vitest keeps an existing NODE_ENV instead of using
// 'test', and the cookie name and attributes follow COOKIE_SECURE. A test that needs another value
// sets it itself with `vi.stubEnv`.
//
// Assigned directly, not with `vi.stubEnv`: tests call `vi.unstubAllEnvs()`, which would put the
// shell's value back in the middle of a file.
//
// Through a plain record, because Next's types declare NODE_ENV read-only.
const env: Record<string, string | undefined> = process.env;
env.NODE_ENV = 'test';
env.APP_ORIGIN = 'http://localhost:3000';
env.CSRF_SECRET = 'test-only-csrf-secret-with-at-least-32-bytes';
env.TOTP_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
delete env.E2E_DATABASE_PATH;
delete env.AUDIT_ANCHOR_PATH;
delete env.LOKI_PUSH_URL;
delete env.CANARYTOKENS_WEBHOOK_SECRET;
delete env.AUDIT_VERIFY_INTERVAL_MINUTES;
delete env.ALERT_FILE_PATH;
delete env.COOKIE_SECURE;
