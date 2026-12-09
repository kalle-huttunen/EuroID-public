import { z } from 'zod';
import { createZodDto } from '@anatine/zod-nestjs';
import { StandardUserSchema } from '@shared/dtos/standard-user.dto';

/**
 * PATCH /identity/:id body. `tenantId` is not accepted (the request context decides the tenant),
 * nor are the actor fields `createdBy` and `updatedBy` (the authenticated user is the actor).
 * `customAttributes` values may be `null` to delete an existing key.
 */
export const UpdateUserSchema = StandardUserSchema.omit({ tenantId: true })
  .omit({ createdBy: true, updatedBy: true })
  .extend({
    customAttributes: z
      .record(
        z.string().max(100),
        z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]),
      )
      .optional()
      .refine((val) => val === undefined || Object.keys(val).length <= 50, {
        message: 'customAttributes cannot exceed 50 keys (IV-7)',
      }),
  })
  .partial();
export class UpdateUserDto extends createZodDto(UpdateUserSchema) {}
