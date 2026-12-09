import { z } from 'zod';
import { DEFAULT_PAGE_SIZE } from '@infrastructure/config/defaults';

/** At most this many removals in one decision. */
export const MAX_BASELINE_REMOVALS = 200;

/**
 * POST /movers/baseline-verification/:identityId/decide: the findings to remove, each named as
 * the check stored it (system, type, the id the target answered), and the check time of the list
 * they come from; every other finding of the identity is kept. Actor and tenant come from the authenticated user, never the body.
 */
export const DecideBaselineVerificationSchema = z
  .object({
    remove: z
      .array(
        z
          .object({
            system: z.string().min(1).max(100),
            type: z.enum(['group', 'role', 'license']),
            nativeId: z.string().min(1).max(1024),
          })
          .strict(),
      )
      .max(MAX_BASELINE_REMOVALS),
    /**
     * When the list the admin decided on was checked (the record's `checkedAt`): a later check
     * replaced the findings when it differs, and the decision is refused (409).
     */
    checkedAt: z
      .string()
      .datetime({ offset: true, message: 'checkedAt must be an ISO 8601 date-time' })
      .transform((value) => new Date(value)),
    comment: z.string().trim().max(500).optional(),
  })
  .strict();

export type DecideBaselineVerificationDto = z.infer<typeof DecideBaselineVerificationSchema>;

/** GET /movers/baseline-verification?status=&page=&limit= */
export const ListBaselineVerificationsQuerySchema = z.object({
  status: z.enum(['pending-review', 'incomplete', 'skipped', 'removing', 'verified']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(DEFAULT_PAGE_SIZE),
});

/** POST /movers/baseline-verification/run: no body fields. */
export const RunBaselineCheckSchema = z.object({}).strict();
