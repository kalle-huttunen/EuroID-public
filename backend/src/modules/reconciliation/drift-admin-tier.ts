/**
 * A drift correction writes the drift's identity's state to its account in the target system: a
 * MISSING_USER creates the account, a FIELD_MISMATCH provisions it again and a STATUS_MISMATCH
 * enables it while the Hub says ACTIVE (DriftCorrectionService). For a linked admin identity that
 * grants to one of its target accounts, which the admin tier rule allows only to a role that may
 * create its tier (review finding 4, 2026-12-01). The drifts' identities are checked before any
 * correction: by the drift's userId and, as the correction falls back to it, its userEmail. A
 * drift that is not found is left to the correction, which answers or reports it.
 */
import type { AdminTierRequester } from '../identity/admin-tier-change-check.service';
import type { AdminTierTargetsService } from '../identity/admin-tier-targets.service';
import type { DriftService } from './drift.service';

export async function assertMayCorrectDrifts(
  drifts: Pick<DriftService, 'getDriftById'>,
  adminTier: Pick<AdminTierTargetsService, 'assertMayChangeNamed'>,
  driftIds: string[],
  requester: AdminTierRequester | undefined,
  route: 'correct' | 'bulk-correct',
): Promise<void> {
  const operation = `POST /reconciliation/drifts/${route === 'correct' ? ':id/correct' : route}`;
  const entries = [];
  for (const id of new Set(driftIds)) {
    const drift = await drifts.getDriftById(id);
    if (!drift) continue;
    entries.push({
      entry: `drift ${id}`,
      identityId: drift.userId,
      ...(drift.userEmail ? { email: drift.userEmail } : {}),
    });
  }
  await adminTier.assertMayChangeNamed(entries, requester, operation);
}
