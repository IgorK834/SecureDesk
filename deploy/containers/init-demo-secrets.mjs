import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const keys = ['CSRF_SECRET', 'TOTP_ENCRYPTION_KEY', 'CAPTCHA_HMAC_SECRET', 'AUDIT_SUBJECT_PEPPER'];
const contents = keys.map((key) => `${key}=${randomBytes(32).toString('base64')}\n`).join('');
try {
  writeFileSync('/data/demo-secrets.env', contents, { mode: 0o600, flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
