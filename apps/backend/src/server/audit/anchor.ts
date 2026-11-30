import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { MEMORY_DB } from '../db/config';
import type { AppDb } from '../db/connection';
import { auditLog } from '../db/schema';
import { logEvent } from '../security/log-event';
import { physicalPath, privateFilePath } from '../security/private-file';
import { clock } from '../time/clock';
import { AUDIT_HASH_PATTERN } from './chain';

const Anchor = z.strictObject({
  seq: z.int().positive(),
  hash: z.string().regex(AUDIT_HASH_PATTERN),
  writtenAt: z.iso.datetime({ precision: 3 }),
});
type HeadAnchor = z.output<typeof Anchor>;
type AnchorRead = { status: 'MISSING' | 'INVALID' } | { status: 'PRESENT'; anchor: HeadAnchor };

export function assertAuditAnchorConfig(): void {
  const configured = process.env.AUDIT_ANCHOR_PATH?.trim();
  if (configured) privateFilePath(configured, 'AUDIT_ANCHOR_PATH');
}

export function configuredAuditAnchorPath(database: string): string | undefined {
  if (database === MEMORY_DB) return undefined;
  const file = path.resolve(database);
  const configured = process.env.AUDIT_ANCHOR_PATH?.trim();
  return (
    configured || path.join(path.dirname(file), 'audit', path.basename(file) + '.head-anchor.json')
  );
}

export function auditAnchorPath(database: string): string | undefined {
  const configured = configuredAuditAnchorPath(database);
  if (!configured) return undefined;
  const file = path.resolve(database);
  const filename = privateFilePath(configured, 'AUDIT_ANCHOR_PATH');
  if (['', '-wal', '-shm'].some((suffix) => filename === physicalPath(file + suffix))) {
    throw new Error('AUDIT_ANCHOR_PATH must be separate from the database.');
  }
  return filename;
}

export function readAnchor(filename: string | undefined): AnchorRead {
  if (!filename) return { status: 'MISSING' };
  let fd: number;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'MISSING' }
      : { status: 'INVALID' };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 1024) return { status: 'INVALID' };
    const buffer = Buffer.alloc(1025);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > 1024) return { status: 'INVALID' };
    const parsed = Anchor.safeParse(JSON.parse(buffer.toString('utf8', 0, length)));
    return parsed.success ? { status: 'PRESENT', anchor: parsed.data } : { status: 'INVALID' };
  } catch {
    return { status: 'INVALID' };
  } finally {
    closeSync(fd);
  }
}

export function readAuditAnchor(database: string): AnchorRead {
  try {
    return readAnchor(auditAnchorPath(database));
  } catch {
    return { status: 'INVALID' };
  }
}

function writeAnchor(filename: string, anchor: HeadAnchor): void {
  const directory = path.dirname(filename);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if ((statSync(directory).mode & 0o777) !== 0o700) {
    throw new Error('The audit anchor directory must have mode 0700.');
  }
  const temporary = path.join(directory, '.' + randomUUID() + '.head-anchor.json');
  try {
    writeFileSync(temporary, JSON.stringify(anchor) + '\n', {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    renameSync(temporary, filename);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Serializes anchor updates with other PostgreSQL writers after the audit commit. */
export async function advanceAuditAnchor(db: AppDb): Promise<void> {
  const filename = db.anchorFile;
  if (!filename) return;
  try {
    await db.transaction(async (tx) => {
      const previous = readAnchor(filename);
      if (previous.status === 'INVALID') throw new Error('Malformed audit anchor.');
      if (previous.status === 'PRESENT') {
        const saved = (
          await tx
            .select({ hash: auditLog.entryHash })
            .from(auditLog)
            .where(eq(auditLog.seq, previous.anchor.seq))
        )[0];
        // Preserve evidence when the database no longer agrees with the anchor.
        if (saved?.hash !== previous.anchor.hash) throw new Error('Audit anchor mismatch.');
      }
      const head = (
        await tx
          .select({ seq: auditLog.seq, hash: auditLog.entryHash })
          .from(auditLog)
          .orderBy(desc(auditLog.seq))
          .limit(1)
      )[0];
      if (head && (previous.status !== 'PRESENT' || head.seq > previous.anchor.seq)) {
        writeAnchor(filename, { ...head, writtenAt: clock.now().toISOString() });
      }
    });
  } catch {
    // The database has already committed. A read can report a stale or missing anchor.
    logEvent('audit.anchor.write_failed', 'system');
  }
}
