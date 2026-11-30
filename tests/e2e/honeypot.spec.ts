import { withE2eDatabase } from './database';
import { expect, test } from '@playwright/test';

test('SEC-50/SEC-49: keyboard users skip the honeypot and a bot-filled value is trapped', async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ 'X-Forwarded-For': '198.51.100.240' });
  await page.goto('/login');

  const honeypot = page.locator('#website');
  await expect(honeypot).toHaveAttribute('name', 'website');
  await expect(honeypot).toHaveAttribute('tabindex', '-1');
  await expect(honeypot).toHaveAttribute('autocomplete', 'off');
  await expect(honeypot.locator('xpath=..')).toHaveAttribute('aria-hidden', 'true');
  expect(
    await honeypot.evaluate((element) => getComputedStyle(element.parentElement!).display),
  ).not.toBe('none');

  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Login')).toBeFocused();
  await expect(honeypot).not.toBeFocused();

  await honeypot.evaluate((element) => {
    const input = element as HTMLInputElement;
    input.value = 'filled-by-bot';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.getByLabel('Login').fill('employee1');
  await page.getByLabel('Reversed characters').fill('TEST-SOLVED');
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page.getByRole('alert')).toHaveText('Login lub hasło niepoprawne');
  await withE2eDatabase(async (client) => {
    const attempts = await client.query(
      `SELECT kind, outcome, login_normalized FROM login_attempts
        WHERE ip_key = $1 ORDER BY sequence DESC LIMIT 1`,
      ['198.51.100.240'],
    );
    expect(attempts.rows[0]).toEqual({
      kind: 'HONEYPOT',
      outcome: 'FAILED',
      login_normalized: null,
    });
    const events = await client.query(
      `SELECT type, severity FROM security_events
        WHERE ip_key = $1 AND type = 'HONEYPOT_TRIGGERED'`,
      ['198.51.100.240'],
    );
    expect(events.rows[0]).toEqual({ type: 'HONEYPOT_TRIGGERED', severity: 'WARNING' });
  });
});
