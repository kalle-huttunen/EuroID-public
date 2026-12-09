/**
 * The timeline and audit entries of a mover run's linked admin step (recordLinkedAdminOutcome),
 * built from its results without I/O. Per system result, or per tier:
 *
 * | Result | Person's timeline | Admin identity's timeline | Audit action |
 * |---|---|---|---|
 * | updated | "Privileged access removed: <system>" (success) | same | PRIVILEGED_ACCESS_REMOVED, info |
 * | failed | "Privileged access not removed: <system>" (error) | same | PRIVILEGED_ACCESS_NOT_REMOVED, error |
 * | not-supported | "Privileged access not removed: <system>" (warning) | none | PRIVILEGED_ACCESS_NOT_REMOVED, warning |
 * | no-account, the target says the account is gone | "Privileged access: no account in <system>" (warning) | same | PRIVILEGED_ACCOUNT_NOT_FOUND, warning |
 * | no-account, planned | "Privileged access: no account in <system>" (info) | none | none |
 * | newly justified | "Privileged access not granted: <tier> admin account" (warning) | none | PRIVILEGED_ACCESS_NOT_GRANTED, warning |
 * | tier no longer justified, account exists | "Admin account without policy access: <tier>" (info) | none | none |
 *
 * Every timeline entry takes the next value of one counter, the admin identity's copy included
 * (the timeline keeps one entry per event id and type, so a shared id would drop the copy); the
 * audit entries count apart. Reasons go through maskEmails; entries name identities by id only.
 */
import type {
  MoverLinkedAdminResult,
  MoverLinkedAdminSystemResult,
  MoverPolicyOperation,
  MoverTrigger,
} from '@shared/types/mover';
import type { LogAuditEvent } from '../modules/audit/audit.service';
import type { AuditSeverity } from '../modules/audit/schemas/audit-event.schema';
import type { RecordEventDto } from '../modules/identity/user-event.service';
import type { TimelineEventSeverity } from '../modules/identity/schemas/user-event.schema';
import { maskEmails } from './deprovision-failure';

export interface LinkedAdminRun {
  identityId: string;
  workflowId: string;
  runId: string;
  trigger: MoverTrigger;
}

export type LinkedAdminTimelineEntry = Omit<RecordEventDto, 'actor'>;
export type LinkedAdminAuditEntry = Omit<LogAuditEvent, 'actor' | 'tenantId'>;

/** One entry before numbering: where it goes and what it says. */
interface Note {
  title: string;
  severity: TimelineEventSeverity;
  type: RecordEventDto['type'];
  description: string;
  system?: string;
  /** Also on the admin identity's own timeline. */
  onAdmin: boolean;
  audit?: {
    action: string;
    severity: AuditSeverity;
    resourceId: string;
    entitlementIds: string[];
    reason?: string;
  };
}

const ids = (list: string[]) => list.join(', ');

const accountOf = (r: MoverLinkedAdminResult) =>
  `${r.adminTier} admin account${r.adminIdentityId ? ` (identity ${r.adminIdentityId})` : ''}`;

function systemNote(
  run: LinkedAdminRun,
  r: MoverLinkedAdminResult,
  s: MoverLinkedAdminSystemResult,
): Note {
  const reason = s.reason === undefined ? undefined : maskEmails(s.reason);
  const adminOrPerson = r.adminIdentityId ?? run.identityId;
  const base = { system: s.system, type: 'USER_PROVISIONED' as const };
  if (s.outcome === 'updated') {
    return {
      ...base,
      title: `Privileged access removed: ${s.system}`,
      severity: 'success',
      description: `${accountOf(r)}: removed ${ids(s.removed)}`,
      onAdmin: true,
      audit: {
        action: 'PRIVILEGED_ACCESS_REMOVED',
        severity: 'info',
        resourceId: adminOrPerson,
        entitlementIds: s.removed,
      },
    };
  }
  if (s.outcome === 'no-account') {
    const gone = s.accountGone === true;
    return {
      ...base,
      title: `Privileged access: no account in ${s.system}`,
      severity: gone ? 'warning' : 'info',
      description: gone
        ? `${accountOf(r)}: ${reason} (nothing left to remove: ${ids(s.removed)})`
        : `${accountOf(r)}: ${reason} (not removed: ${ids(s.removed)})`,
      onAdmin: gone && !!r.adminIdentityId,
      ...(gone
        ? {
            audit: {
              action: 'PRIVILEGED_ACCOUNT_NOT_FOUND',
              severity: 'warning' as const,
              resourceId: adminOrPerson,
              entitlementIds: s.removed,
              ...(reason !== undefined ? { reason } : {}),
            },
          }
        : {}),
    };
  }
  // failed, not-supported (and not-attempted, which the step does not produce: as failed)
  const unsupported = s.outcome === 'not-supported';
  return {
    ...base,
    title: `Privileged access not removed: ${s.system}`,
    severity: unsupported ? 'warning' : 'error',
    description: `${accountOf(r)}: ${reason ?? 'not removed'} (not removed: ${ids(s.removed)})`,
    onAdmin: !unsupported && !!r.adminIdentityId,
    audit: {
      action: 'PRIVILEGED_ACCESS_NOT_REMOVED',
      severity: unsupported ? 'warning' : 'error',
      resourceId: adminOrPerson,
      entitlementIds: s.removed,
      ...(reason !== undefined ? { reason } : {}),
    },
  };
}

const justifiedList = (ops: MoverPolicyOperation[]) =>
  ops.map((op) => `${op.targetId} (${op.target})`).join(', ');

function notGrantedNote(run: LinkedAdminRun, r: MoverLinkedAdminResult): Note {
  return {
    type: 'WORKFLOW_COMPLETED',
    title: `Privileged access not granted: ${r.adminTier} admin account`,
    severity: 'warning',
    description:
      `The current profile justifies ${justifiedList(r.notGranted)}. A mover run grants no ` +
      'privileged access.' +
      (r.adminIdentityId
        ? ''
        : ` The person has no ${r.adminTier} admin account, and the mover creates none.`) +
      " [Provision] on the Users page starts the person's onboarding run, which provisions the " +
      'admin account with what the profile justifies.',
    onAdmin: false,
    audit: {
      action: 'PRIVILEGED_ACCESS_NOT_GRANTED',
      severity: 'warning',
      resourceId: run.identityId,
      entitlementIds: r.notGranted.map((op) => op.targetId),
    },
  };
}

function unjustifiedNote(r: MoverLinkedAdminResult): Note {
  return {
    type: 'WORKFLOW_COMPLETED',
    title: `Admin account without policy access: ${r.adminTier}`,
    severity: 'info',
    description:
      `The current profile justifies no ${r.adminTier} privileged access. The admin account ` +
      `(identity ${r.adminIdentityId}) was left in place: it stays disabled outside a ` +
      "privileged session and keeps what was assigned to it outside EuroID's policies. An " +
      'operator offboards it (delete on the admin identity) when it is no longer needed.',
    onAdmin: false,
  };
}

/** The entries of the step's results, numbered (see the file comment). */
export function linkedAdminEntries(
  run: LinkedAdminRun,
  results: MoverLinkedAdminResult[],
): { timeline: LinkedAdminTimelineEntry[]; audit: LinkedAdminAuditEntry[] } {
  const timeline: LinkedAdminTimelineEntry[] = [];
  const audit: LinkedAdminAuditEntry[] = [];
  const eventId = (n: number) => `mover-linked-admin:${run.runId}:${n}`;
  for (const r of results) {
    const notes = [
      ...r.systems.map((s) => systemNote(run, r, s)),
      ...(r.notGranted.length > 0 ? [notGrantedNote(run, r)] : []),
      ...(r.unjustified && r.adminIdentityId ? [unjustifiedNote(r)] : []),
    ];
    const metadata = {
      workflow: 'mover',
      workflowId: run.workflowId,
      adminTier: r.adminTier,
      ...(r.adminIdentityId ? { adminIdentityId: r.adminIdentityId } : {}),
    };
    for (const note of notes) {
      const users = [
        run.identityId,
        ...(note.onAdmin && r.adminIdentityId ? [r.adminIdentityId] : []),
      ];
      for (const userId of users) {
        timeline.push({
          userId,
          type: note.type,
          severity: note.severity,
          title: note.title,
          description: note.description,
          ...(note.system ? { targetSystem: note.system } : {}),
          metadata,
          eventId: eventId(timeline.length),
        });
      }
      if (!note.audit) continue;
      audit.push({
        action: note.audit.action,
        severity: note.audit.severity,
        resourceType: 'identity',
        resourceId: note.audit.resourceId,
        resourceName: note.audit.resourceId,
        ...(note.system ? { targetSystem: note.system } : {}),
        description: `${note.title}. ${note.description} Mover workflow ${run.workflowId}.`,
        payload: {
          metadata: {
            parentIdentityId: run.identityId,
            ...(r.adminIdentityId ? { adminIdentityId: r.adminIdentityId } : {}),
            adminTier: r.adminTier,
            entitlementIds: note.audit.entitlementIds,
            ...(note.audit.reason !== undefined ? { reason: note.audit.reason } : {}),
            workflowId: run.workflowId,
            runId: run.runId,
            trigger: run.trigger,
          },
        },
        eventId: eventId(audit.length),
      });
    }
  }
  return { timeline, audit };
}
