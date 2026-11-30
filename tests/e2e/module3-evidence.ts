import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser, Page } from '@playwright/test';
import { expect } from '@playwright/test';

import { e2eDatabaseUrl, withE2eDatabase } from './database';

export function disposableDatabase(): string {
  const directory = process.env.SECUREDESK_E2E_DIR;
  if (!directory) throw new Error('Module 3 evidence requires an isolated test run.');
  const physical = realpathSync(directory);
  const underTemp = [tmpdir(), '/tmp'].some((root) => {
    const relative = path.relative(realpathSync(root), physical);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  });
  if (!underTemp) {
    throw new Error(
      'The evidence database must be in a disposable directory under the system temp path.',
    );
  }
  return e2eDatabaseUrl('DATABASE_MIGRATOR_URL');
}

export async function auditTableFragment(): Promise<string> {
  disposableDatabase();
  return withE2eDatabase(async (client) => {
    const { rows } = await client.query(
      'SELECT seq, action, outcome, left(entry_hash, 12) AS hash FROM audit_log ORDER BY seq DESC LIMIT 6',
    );
    return [
      'Seq  Action  Outcome  Entry hash prefix',
      ...rows.map((row) => Object.values(row).join('  ')),
    ].join('\n');
  });
}

export async function captureText(browser: Browser, title: string, content: string, file: string) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  try {
    await page.setContent(`<style>
      body { margin: 24px; background: #11151d; color: #f1f4f9; font: 20px system-ui; }
      section { padding: 22px; border: 1px solid #50637d; border-radius: 10px; }
      h1 { margin: 0 0 18px; font-size: 24px; }
      pre { white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; font: 17px/1.5 monospace; margin: 0; }
      </style><section><h1></h1><pre></pre></section>`);
    await page.locator('h1').evaluate((element, value) => {
      element.textContent = value;
    }, title);
    await page.locator('pre').evaluate((element, value) => {
      element.textContent = value;
    }, content);
    await page.locator('section').screenshot({ path: file });
  } finally {
    await page.close();
  }
}

export async function captureAuditRows(page: Page, file: string) {
  const filters = page.locator('form.filters');
  await filters.scrollIntoViewIfNeeded();
  const table = page.getByRole('table', { name: /audit/i }).or(page.getByRole('table')).first();
  await expect(table).toBeVisible();
  const start = (await filters.boundingBox())!;
  const end = (await table.boundingBox())!;
  await page.screenshot({
    path: file,
    clip: {
      x: start.x,
      y: start.y,
      width: start.width,
      height: Math.min(end.y + end.height - start.y, page.viewportSize()!.height - start.y),
    },
  });
}

/** The only edit is to an existing, synthetic browser sign-in in this disposable fixture. */
export async function withChangedFixtureRow(
  run: (row: { seq: number; id: string }) => Promise<void>,
): Promise<void> {
  disposableDatabase();
  await withE2eDatabase(async (client) => {
    const {
      rows: [row],
    } = await client.query<{ seq: number; id: string; description: string }>(
      "SELECT seq::integer, id, description FROM audit_log WHERE action = 'AUTH_LOGIN_SUCCESS' ORDER BY seq DESC LIMIT 1",
    );
    if (!row) throw new Error('Missing browser sign-in fixture.');
    const trigger = 'ALTER TABLE audit_log';
    async function setDescription(value: string) {
      await client.query('BEGIN');
      try {
        await client.query(trigger + ' DISABLE TRIGGER audit_log_no_update_or_delete');
        await client.query('UPDATE audit_log SET description = $1 WHERE seq = $2', [
          value,
          row.seq,
        ]);
        await client.query(trigger + ' ENABLE TRIGGER audit_log_no_update_or_delete');
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    await setDescription('Changed browser fixture');
    try {
      await run(row);
    } finally {
      await setDescription(row.description);
      const result = await client.query('SELECT description FROM audit_log WHERE seq = $1', [
        row.seq,
      ]);
      expect(result.rows[0]?.description).toBe(row.description);
    }
  });
}
