import { z } from 'zod';

/**
 * Whether `name` is an IANA time zone name this process knows: it starts with a letter (an offset
 * such as +02:00 is no zone name) and Intl accepts it. The Temporal server reads its own zone
 * database and can still refuse a name that passes (ReconciliationScheduleService answers 400).
 */
export function isTimeZone(name: string): boolean {
  if (!/^[A-Za-z]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** A time of day as HH:mm, 00:00 to 23:59. */
export const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * PUT /reconciliation/schedule: the whole setting. Strict: an unknown key (a cronSchedule, an
 * autoCorrect, a tenantId) is a 400, since a scheduled run's config is fixed in code
 * (reconciliation-schedule.ts) and the tenant comes from the authenticated user.
 */
export const UpdateReconciliationScheduleSchema = z
  .object({
    enabled: z.boolean(),
    startOrphanCleanups: z.boolean(),
    timeOfDay: z.string().regex(TIME_OF_DAY_PATTERN, {
      message: 'timeOfDay is a time of day as HH:mm, 00:00 to 23:59',
    }),
    timeZone: z
      .string()
      .min(1, { message: 'timeZone is an IANA time zone name, such as Europe/Helsinki or UTC' })
      .max(64)
      .refine(isTimeZone, {
        message: 'timeZone is an IANA time zone name, such as Europe/Helsinki or UTC',
      }),
    notifyOnDrift: z.boolean(),
    notifyEmail: z.string().email().max(320).optional(),
    maxDriftsBeforeAlert: z.number().int().min(0).max(10000),
    criticalDriftAlertThreshold: z.number().int().min(0).max(10000),
  })
  .strict();

export type UpdateReconciliationScheduleDto = z.infer<typeof UpdateReconciliationScheduleSchema>;
