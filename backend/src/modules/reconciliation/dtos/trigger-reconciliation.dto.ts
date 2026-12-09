import { createZodDto } from '@anatine/zod-nestjs';
import { z } from 'zod';

export const TriggerReconciliationSchema = z.object({
  targetSystems: z.array(z.string().trim().min(1)).min(1),
});

export class TriggerReconciliationDto extends createZodDto(TriggerReconciliationSchema) {}
