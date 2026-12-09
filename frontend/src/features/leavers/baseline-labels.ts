/** Labels and helpers of the backfilled baseline check on the HR movers tab. */
import type {
  BaselineVerificationStatus,
  IBaselineFinding,
  IBaselineVerificationItem,
} from '../../interfaces';

export const BASELINE_STATUS_LABEL: Record<BaselineVerificationStatus, string> = {
  'pending-review': 'Waiting for a decision',
  incomplete: 'Could not be read',
  skipped: 'Not checked',
  removing: 'Removing',
  verified: 'Verified',
};

export const BASELINE_STATUS_TAG: Record<BaselineVerificationStatus, string> = {
  'pending-review': 'warning',
  incomplete: 'error',
  skipped: 'default',
  removing: 'processing',
  verified: 'success',
};

/** One finding's identity: system, type and the id the target answered. */
export const findingKey = (f: { system: string; type: string; nativeId: string }) =>
  `${f.system}|${f.type}|${f.nativeId}`;

/** "Sales Team (entra)", or the id the policy names when the target gave no name. */
export const findingLabel = (f: IBaselineFinding) => `${f.name ?? f.targetId} (${f.system})`;

/** True when a person kept this finding in an earlier decision. */
export function isKept(item: IBaselineVerificationItem, f: IBaselineFinding): boolean {
  return (item.kept ?? []).some(
    (k) =>
      k.system === f.system &&
      k.type === f.type &&
      k.nativeId.toLowerCase() === f.nativeId.toLowerCase(),
  );
}

/** The findings that still wait for a decision (not kept before). */
export const openFindings = (item: IBaselineVerificationItem) =>
  (item.findings ?? []).filter((f) => !isKept(item, f));
