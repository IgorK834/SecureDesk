import type { AppDb } from '../db/connection';
import { clock } from '../time/clock';
import { clearIpBlock, listIpBlocks } from './attempt-tracker';
import { recordSecurityEvent } from './events';
import { readSecuritySettings } from './settings';

export async function getIpBlocks(db: AppDb) {
  return await listIpBlocks(db, clock.now(), (await readSecuritySettings(db)).ipFailedAttemptLimit);
}

export async function clearAddressBlock(
  db: AppDb,
  ipKey: string,
  actor: { adminId: string; requestId: string },
): Promise<void> {
  await clearIpBlock(db, ipKey, clock.now());
  await recordSecurityEvent(db, {
    type: 'IP_BLOCK_CLEARED_BY_ADMIN',
    requestId: actor.requestId,
    ipKey,
    details: { adminId: actor.adminId, clearedIpKey: ipKey },
  });
}
