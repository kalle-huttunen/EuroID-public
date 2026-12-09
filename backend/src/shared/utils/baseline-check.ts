/**
 * The rules of the check of a backfilled access baseline, as pure functions. Workflow code
 * imports this module (Temporal bundles it into the workflow sandbox), so it imports nothing but
 * the pure entitlement delta, the system names and types.
 *
 * The managed set: an entitlement is managed when an ACTIVE policy can produce it. Candidates of
 * the check are what some active policy grants and the profile's policies do not
 * (unjustifiedGrants), so an entitlement no active policy grants is never a candidate, and every
 * later step answers a subset of the candidates.
 */
import {
  computeEntitlementDelta,
  MOVER_OPERATION_TYPES,
  moverConnectorOf,
  operationsForSystem,
  type EntitlementOperation,
  type RequestGrant,
} from './entitlement-delta';
import { sameSystem } from './normalize-system-name';
import type { MoverConnector } from '../types/mover';
import type {
  BaselineCandidate,
  BaselineFinding,
  BaselineSystemPlan,
  BaselineUnchecked,
  FindingRef,
} from '../types/baseline-check';

/** The grantable 'add' operations the justified ones lack: a filtered copy of `grantable`. */
export function unjustifiedGrants<T extends EntitlementOperation>(
  grantable: T[],
  justified: T[],
): T[] {
  return computeEntitlementDelta(grantable, justified).toRemove;
}

/**
 * Whether two entitlement ids name one entitlement: the same after trimming, in lower case and
 * without the spaces around commas. The rule of sameDn (connectors/ad-connector/ad-utils.ts),
 * written again because workflow code must not import a connector module. Used only towards
 * fewer findings: a GUID in another case, or a DN spaced another way, is the same entitlement.
 */
export function sameEntitlementId(a: string, b: string): boolean {
  const norm = (id: string) =>
    id
      .trim()
      .toLowerCase()
      .replace(/\s*,\s*/g, ',');
  return norm(a) === norm(b);
}

/** The operations of `ops` the connector of `system` changes, as candidates. */
function forConnector(
  ops: EntitlementOperation[],
  system: string,
  connector: MoverConnector,
): BaselineCandidate[] {
  const types = MOVER_OPERATION_TYPES[connector];
  return operationsForSystem(ops, system)
    .filter((op) => types.includes(op.type))
    .map((op) => ({
      type: op.type,
      targetId: op.targetId,
      ...(op.sourcePolicy !== undefined ? { sourcePolicy: op.sourcePolicy } : {}),
    }));
}

const sameCandidate = (a: BaselineCandidate, b: BaselineCandidate) =>
  a.type === b.type && sameEntitlementId(a.targetId, b.targetId);

/**
 * What the check asks `system` about. Both lists keep the kinds the system's connector changes
 * (MOVER_OPERATION_TYPES). `justified` holds the 'add' operations only: an explicit removal
 * justifies nothing. A candidate that a justified entry of its type names (sameEntitlementId) is
 * dropped, so a group one policy justifies for `entra-id` is no candidate because another policy
 * grants it for `all` or spells it in another case. A candidate two policies grant appears once.
 * A system the mover does not change answers no connector and nothing to ask.
 */
export function candidatesFor(
  unjustified: EntitlementOperation[],
  justified: EntitlementOperation[],
  system: string,
): {
  connector: MoverConnector | null;
  candidates: BaselineCandidate[];
  justified: BaselineCandidate[];
} {
  const connector = moverConnectorOf(system);
  if (!connector) return { connector: null, candidates: [], justified: [] };
  const justifiedHere = forConnector(
    justified.filter((op) => op.action === 'add'),
    system,
    connector,
  );
  const candidates: BaselineCandidate[] = [];
  for (const candidate of forConnector(unjustified, system, connector)) {
    if (justifiedHere.some((j) => sameCandidate(j, candidate))) continue;
    if (candidates.some((c) => sameCandidate(c, candidate))) continue;
    candidates.push(candidate);
  }
  return { connector, candidates, justified: justifiedHere };
}

/**
 * The findings without those a justified entry of the finding's system names, by type and by the
 * finding's native id or display name (sameEntitlementId). A policy may name the group by display
 * name while another names it by object id: the read answers the object id and the name, and
 * either one justified spelling keeps the finding off the list.
 */
export function withoutJustifiedFindings(
  findings: BaselineFinding[],
  systems: BaselineSystemPlan[],
): BaselineFinding[] {
  return findings.filter(
    (f) =>
      !systems.some(
        (plan) =>
          sameSystem(plan.system, f.system) &&
          plan.justified.some(
            (j) =>
              j.type === f.type &&
              (sameEntitlementId(j.targetId, f.nativeId) ||
                (f.name !== undefined && sameEntitlementId(j.targetId, f.name))),
          ),
      ),
  );
}

/**
 * The findings without those an active access request grants: same type, a system that is the
 * finding's (sameSystem), and the request's native id equal (sameEntitlementId) to the finding's
 * native id or the policy's id. A request names the native id while a policy may name the
 * display name, so the read's native id catches what withoutRequestGrants could not.
 */
export function withoutGrantedFindings(
  findings: BaselineFinding[],
  grants: RequestGrant[],
): BaselineFinding[] {
  return findings.filter(
    (f) =>
      !grants.some(
        (g) =>
          g.type === f.type &&
          sameSystem(g.system, f.system) &&
          (sameEntitlementId(g.nativeId, f.nativeId) || sameEntitlementId(g.nativeId, f.targetId)),
      ),
  );
}

/** Whether `ref` names the finding: one system, one type, one native id. */
const names = (ref: FindingRef, f: BaselineFinding) =>
  sameSystem(ref.system, f.system) &&
  ref.type === f.type &&
  sameEntitlementId(ref.nativeId, f.nativeId);

/** The findings no kept entry names. */
export function openFindings(findings: BaselineFinding[], kept: FindingRef[]): BaselineFinding[] {
  return findings.filter((f) => !kept.some((ref) => names(ref, f)));
}

/**
 * pending-review while a finding is open; else incomplete while something could not be read;
 * else verified. Verified covers access beyond the profile only.
 */
export function checkStatus(
  findings: BaselineFinding[],
  unchecked: BaselineUnchecked[],
  kept: FindingRef[],
): 'verified' | 'pending-review' | 'incomplete' {
  if (openFindings(findings, kept).length > 0) return 'pending-review';
  if (unchecked.length > 0) return 'incomplete';
  return 'verified';
}

/**
 * The fresh findings an approved entry names. A decision made on a stale list never removes
 * what has since become justified, and never removes what the person did not see.
 */
export function removalsToApply(
  approved: FindingRef[],
  fresh: BaselineFinding[],
): BaselineFinding[] {
  return fresh.filter((f) => approved.some((ref) => names(ref, f)));
}
