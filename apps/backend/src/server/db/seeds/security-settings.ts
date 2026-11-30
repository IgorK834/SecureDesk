import type { AppTransaction } from '../connection';
import { securitySettings } from '../schema';

/**
 * Creates the single settings row with the variant-2 defaults. An existing row is left alone,
 * so a re-run never undoes a change an administrator made.
 */
export async function seedSecuritySettings(tx: AppTransaction): Promise<void> {
  await tx
    .insert(securitySettings)
    .values({
      id: 1,
      minPasswordLength: 12,
      rejectPersonalDataInPassword: false,
      passwordMaxAgeDays: null,
      sessionIdleTimeoutMinutes: 15,
      maxFailedLoginAttempts: 5,
      ipFailedAttemptLimit: 20,
      sprayingDistinctLoginThreshold: 8,
      securityEventRetentionDays: 90,
    })
    .onConflictDoNothing();
}
