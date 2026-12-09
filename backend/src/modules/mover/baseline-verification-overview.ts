/**
 * The overview of the backfilled baseline check for one tenant (BaselineVerificationStore
 * overview): how many live identities still carry the marker, the records per status, and one
 * page of records with each identity's display name and email. Without a status the page holds
 * the records that are not verified and whose identity still carries the marker. The caller runs
 * it in the tenant's context.
 */
import type { Model } from 'mongoose';
import type {
  BaselineFinding,
  BaselineUnchecked,
  BaselineVerificationStatus,
  BaselineVerifiedAs,
  FindingRef,
} from '@shared/types/baseline-check';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import type {
  BaselineDecision,
  BaselineLastRemoval,
  BaselineVerificationDocument,
} from './schemas/baseline-verification.schema';

export interface BaselineOverviewItem {
  identityId: string;
  displayName: string;
  email?: string;
  status: BaselineVerificationStatus;
  reason?: string;
  findings: BaselineFinding[];
  unchecked: BaselineUnchecked[];
  kept: FindingRef[];
  checkedAt: Date;
  backfilledAt?: Date;
  lastRemoval?: BaselineLastRemoval;
  decision?: BaselineDecision;
  verifiedAs?: BaselineVerifiedAs;
}

export interface BaselineOverview {
  /** Live identities whose baseline still carries `accessBaseline.backfilledAt`. */
  unverified: number;
  /** Records per status (statuses without a record are left out). */
  counts: Partial<Record<BaselineVerificationStatus, number>>;
  items: BaselineOverviewItem[];
  /** Records the query matches, over every page. */
  total: number;
}

type Row = Omit<BaselineOverviewItem, 'displayName' | 'email'>;

export async function baselineOverview(
  model: Model<BaselineVerificationDocument>,
  identityModel: Model<IdentityDocument>,
  tenantId: string,
  query: {
    status?: BaselineVerificationStatus;
    page: number;
    limit: number;
    names: (ids: string[]) => Promise<Map<string, { displayName: string; email?: string }>>;
  },
): Promise<BaselineOverview> {
  const unverified = await identityModel
    .countDocuments({ tenantId, 'accessBaseline.backfilledAt': { $exists: true }, deletedAt: null })
    .exec();
  const grouped = (await model
    .aggregate([{ $match: { tenantId } }, { $group: { _id: '$status', n: { $sum: 1 } } }])
    .exec()) as Array<{ _id: BaselineVerificationStatus; n: number }>;
  const counts = Object.fromEntries(grouped.map((g) => [g._id, g.n]));

  const stillMarked = [
    {
      $lookup: {
        from: identityModel.collection.collectionName,
        let: { identity: { $toObjectId: '$identityId' } },
        pipeline: [
          {
            $match: {
              $expr: { $and: [{ $eq: ['$_id', '$$identity'] }, { $eq: ['$tenantId', tenantId] }] },
              'accessBaseline.backfilledAt': { $exists: true },
              deletedAt: null,
            },
          },
          { $project: { _id: 1 } },
        ],
        as: 'marked',
      },
    },
    { $match: { 'marked.0': { $exists: true } } },
  ];
  const [page] = (await model
    .aggregate([
      { $match: { tenantId, status: query.status ?? { $ne: 'verified' } } },
      ...(query.status ? [] : stillMarked),
      { $sort: { checkedAt: -1, _id: 1 } },
      {
        $facet: {
          items: [
            { $skip: (query.page - 1) * query.limit },
            { $limit: query.limit },
            {
              $project: {
                marked: 0,
                _id: 0,
                __v: 0,
                tenantId: 0,
                runId: 0,
                createdAt: 0,
                updatedAt: 0,
              },
            },
          ],
          total: [{ $count: 'n' }],
        },
      },
    ])
    .exec()) as Array<{ items: Row[]; total: Array<{ n: number }> }>;
  const rows = page?.items ?? [];
  const names = await query.names(rows.map((r) => r.identityId));
  return {
    unverified,
    counts,
    items: rows.map((row) => ({
      ...row,
      displayName: names.get(row.identityId)?.displayName ?? row.identityId,
      ...(names.get(row.identityId)?.email ? { email: names.get(row.identityId)?.email } : {}),
    })),
    total: page?.total[0]?.n ?? 0,
  };
}
