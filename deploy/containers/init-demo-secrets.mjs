import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, readFileSync, writeFileSync } from 'node:fs';

function ensureFile(filename, contents) {
  try {
    writeFileSync(filename, contents, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

const random = () => randomBytes(32).toString('hex');
const roles = ['POSTGRES_PASSWORD', 'SECUREDESK_MIGRATOR_PASSWORD', 'SECUREDESK_APP_PASSWORD'];
const bootstrap = '/postgres-secrets/roles.env';
ensureFile(bootstrap, roles.map((key) => `${key}=${random()}\n`).join(''));
// PostgreSQL runs as UID/GID 70 and mounts only the bootstrap volume.
chownSync('/postgres-secrets', -1, 70);
chownSync(bootstrap, -1, 70);
chmodSync('/postgres-secrets', 0o750);
chmodSync(bootstrap, 0o640);
const [postgres, migrator, app] = readFileSync(bootstrap, 'utf8')
  .trim()
  .split('\n')
  .map((line) => line.split('=')[1]);
if (![postgres, migrator, app].every((value) => /^[a-f0-9]{64}$/.test(value ?? ''))) {
  throw new Error('Invalid Compose PostgreSQL role configuration.');
}

ensureFile(
  '/migrator-secrets/database.env',
  `DATABASE_MIGRATOR_URL=postgresql://securedesk_migrator:${migrator}@postgres:5432/securedesk\n`,
);
const keys = ['CSRF_SECRET', 'TOTP_ENCRYPTION_KEY', 'CAPTCHA_HMAC_SECRET', 'AUDIT_SUBJECT_PEPPER'];
ensureFile(
  '/app-secrets/application.env',
  `DATABASE_URL=postgresql://securedesk_app:${app}@postgres:5432/securedesk\n` +
    keys.map((key) => `${key}=${randomBytes(32).toString('base64')}\n`).join(''),
);
