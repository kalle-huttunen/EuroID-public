/**
 * The profile a policy is evaluated against: the identity's profile with its contracts. The
 * access baseline is built from it (shared/utils/access-baseline.ts). Pure, so the service
 * (IdentityOnionService.buildProfileWithContractsForPolicy) and the access baseline backfill
 * migration build it alike.
 */
import type { Identity } from './schemas/identity.schema';
import {
  contractValue,
  controlledContractValue,
  type ContractAttribute,
} from './manual-contract-overrides';
import { controlValue } from './attribute-controls';

/**
 * Derive contracts from Identity sources for policy evaluation.
 * Each HR source (or source with title/department) becomes a contract. An attribute control
 * (controls.manualDepartment / manualJobTitle) replaces the value of the primary HR contract and
 * of the contracts holding the same value while it is set, as reconcile does in the profile
 * (controlledContractValue). Else a department or title edited by hand replaces the HR value it
 * overrides (metadata.manualOverrides) until HR sends another one (manual-contract-overrides.ts).
 * `plain` is the identity as a plain object (a hydrated document's toObject()); `hrSourceTags`
 * are its tenant's HR source tags, lower-cased (ReconciliationConfigService.getHrSourceTags).
 */
export function policyProfileOf(
  plain: Identity,
  hrSourceTags: readonly string[],
): Record<string, unknown> {
  const profile = (plain.profile as unknown as Record<string, unknown>) || {};
  const sources = plain.sources || [];
  const primaryHr = plain.metadata?.primaryHrSource;
  const overrides = plain.metadata?.manualOverrides;
  const controls = plain.controls;
  const contracts: Array<{
    id: string;
    title: string;
    department: string;
    isPrimary?: boolean;
    status: string;
  }> = [];
  const hrSources = sources.filter(
    (s) =>
      hrSourceTags.some((hr) => (s.sourceName || '').toLowerCase().includes(hr)) ||
      s.sourceRole === 'primary-hr' ||
      s.sourceRole === 'secondary-hr',
  );
  // The contract the profile takes its department and title from (reconcile's primary)
  const primary =
    hrSources.find((s) => s.sourceName === primaryHr) ??
    hrSources.find((s) => s.contractType === 'primary') ??
    hrSources[0];
  const valueOf = (attribute: ContractAttribute, s: (typeof hrSources)[number]) =>
    controlledContractValue(attribute, s, primary, controlValue(controls, attribute)) ??
    contractValue(attribute, s, profile, overrides);
  for (let i = 0; i < hrSources.length; i++) {
    const s = hrSources[i];
    const title = valueOf('jobTitle', s);
    const dept = valueOf('departmentName', s);
    if (!title && !dept) continue;
    const isPrimary = s.sourceName === primaryHr || s.contractType === 'primary' || i === 0;
    contracts.push({
      id: (s.externalId as string) || `c-${i}`,
      title: String(title || ''),
      department: String(dept || ''),
      isPrimary,
      status: 'ACTIVE',
    });
  }
  return { ...profile, contracts: contracts.length > 0 ? contracts : undefined };
}
