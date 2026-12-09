import type { Model } from 'mongoose';
import type { DriftDocument } from './schemas/drift.schema';

export interface OrphanStatsSummary {
  total: number;
  quarantined: number;
  disabled: number;
  resolved: number;
  withoutCleanup: number;
  bySystem: Record<string, number>;
}

/**
 * Aggregate orphan account statistics across the tenant without row truncation.
 * Counts corrected and ignored orphans as resolved even when disabledAt was previously set.
 */
export async function aggregateOrphanStats(
  driftModel: Model<DriftDocument>,
  tenantId: string,
): Promise<OrphanStatsSummary> {
  const [facet] = await driftModel
    .aggregate<{
      counts: Array<{
        total: number;
        quarantined: number;
        resolved: number;
        disabled: number;
        withoutCleanup: number;
      }>;
      bySystem: Array<{ _id: string; count: number }>;
    }>([
      { $match: { tenantId, type: 'ORPHAN_ACCOUNT' } },
      {
        $facet: {
          counts: [
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                quarantined: { $sum: { $cond: [{ $eq: ['$status', 'quarantined'] }, 1, 0] } },
                resolved: {
                  $sum: { $cond: [{ $in: ['$status', ['corrected', 'ignored']] }, 1, 0] },
                },
                disabled: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $ne: ['$status', 'quarantined'] },
                          { $not: [{ $in: ['$status', ['corrected', 'ignored']] }] },
                          { $ne: [{ $ifNull: ['$orphanDetails.disabledAt', null] }, null] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                withoutCleanup: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $in: ['$status', ['open', 'quarantined']] },
                          { $eq: [{ $ifNull: ['$workflowId', ''] }, ''] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
              },
            },
          ],
          bySystem: [{ $group: { _id: '$targetSystem', count: { $sum: 1 } } }],
        },
      },
    ])
    .exec();

  const c = facet?.counts?.[0];
  const bySystem: Record<string, number> = {};
  for (const row of facet?.bySystem ?? []) {
    if (row._id) bySystem[row._id] = row.count;
  }
  return {
    total: c?.total ?? 0,
    quarantined: c?.quarantined ?? 0,
    disabled: c?.disabled ?? 0,
    resolved: c?.resolved ?? 0,
    withoutCleanup: c?.withoutCleanup ?? 0,
    bySystem,
  };
}
