/**
 * Every way an onboarding run starts, and who stands behind it (review finding 2, 2026-12-01).
 *
 * An onboarding run may create admin accounts and grant their roles, so a run a person causes may
 * hold only the admin tiers that person's role may create by hand (admin-tier-roles.ts). The
 * check must not depend on every emitter remembering a field: OnboardingService.triggerOnboarding
 * takes a required OnboardingStartedBy (a person with their roles, or the system with a reason),
 * and this test lists every place that can lead to a start, read from the source:
 * - each emit (emit, emitAndWait, emitWithTransaction) of an event the onboarding handlers act on
 *   (identity.created, identity.updated, identity.provision_requested, identity.correlated,
 *   identity.sources_changed), and each emit whose event type the reader cannot see;
 * - each call of triggerOnboarding;
 * - each call of a function that forwards a caller's request to one of those (FORWARDERS).
 * A place the list does not name, or an entry no place matches any more, fails the test, so a new
 * way to start a run has to be classed here: person-driven (where the roles come from; the call
 * must then pass them) or system-driven (why no person stands behind it).
 *
 * What it reads: the TypeScript source without the type checker. The enclosing function names
 * the place; two calls of the same kind in one function share an entry.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const SRC = path.resolve(__dirname, '../..');

/** The events whose handlers start onboarding (OnboardingEventHandler, SourcesChangedHandler). */
const WATCHED = new Set([
  'IDENTITY_CREATED',
  'IDENTITY_UPDATED',
  'IDENTITY_PROVISION_REQUESTED',
  'IDENTITY_CORRELATED',
  'IDENTITY_SOURCES_CHANGED',
]);
const EMIT_METHODS = new Set(['emit', 'emitAndWait', 'emitWithTransaction']);

/**
 * Functions that pass a caller's request on to a listed emit; their callers are listed too.
 * `update` and `start` count only on the receivers named (IdentityService/the mutation service,
 * the joiner and HR mover executions).
 */
const FORWARDERS = new Set([
  'updateWithChanges',
  'updateControls',
  'pushSourceAndReconcile',
  'emitSourceAddedEvents',
  'linkUncorrelatedToTarget',
  'linkUncorrelatedToTargetFormatted',
  'startCreateRun',
  'startSyncRun',
  'requestOnboarding',
  'adoptOrphanAccount',
]);
const RECEIVER_FORWARDERS = new Map<string, RegExp>([
  ['update', /(identityService|mutation)$/],
  ['start', /execution$/],
]);

type Start =
  /** A person's request or approval: `roles` says where their roles come from. */
  | {
      person: string;
      /** What in the call's arguments carries the roles; default: roles, person or approver. */
      carriedBy?: RegExp;
    }
  /** No person stands behind it: `system` says why. */
  | { system: string }
  /** Passes its caller's request on; its callers are listed. */
  | { forwards: string }
  /** Starts no onboarding run. */
  | { none: string };

/** Every place, as "path under src › enclosing function › call". */
const STARTS: Record<string, Start> = {
  // ── triggerOnboarding ──────────────────────────────────────────────────────────────────
  'modules/onboarding/onboarding.controller.ts › OnboardingController.startWorkflow › triggerOnboarding':
    { person: 'POST /onboarding/start: the token of the caller' },
  'infrastructure/events/handlers/onboarding.handler.ts › OnboardingEventHandler.handleIdentityCreated › triggerOnboarding':
    {
      system:
        'identity.created with triggerWorkflow: no emitter sets it (POST /identity starts its run ' +
        'through identity.provision_requested); only an event stored earlier carries it',
    },
  'infrastructure/events/handlers/onboarding.handler.ts › OnboardingEventHandler.handleIdentityUpdated › triggerOnboarding':
    { person: "identity.updated's requesterRoles; without them the system (SCIM, a stored event)" },
  'infrastructure/events/handlers/onboarding.handler.ts › OnboardingEventHandler.handleProvisionRequested › triggerOnboarding':
    {
      person:
        "identity.provision_requested's requesterRoles (checked before the start) or approver " +
        '(an approved joiner batch: carried, no check before the start); without either the ' +
        'system (an HR joiner the sync starts without a batch)',
    },
  'infrastructure/events/handlers/onboarding.handler.ts › OnboardingEventHandler.handleIdentityCorrelated › triggerOnboarding':
    {
      person: "identity.correlated's requesterRoles (the manual link); without them a stored link",
    },
  'infrastructure/events/handlers/sources-changed.handler.ts › SourcesChangedHandler.handleSourcesChanged › triggerOnboarding':
    {
      person:
        "identity.sources_changed's requesterRoles (an orphan adoption, checked before the " +
        'start); without them the system (a source an HR sync, SCIM or a connector added)',
    },

  // ── emits of the watched events ───────────────────────────────────────────────────────
  'modules/identity/identity-mutation.service.ts › IdentityMutationService.saveOrUpdateReportingCreated › emit:IDENTITY_CREATED':
    { system: 'a minted identity without triggerWorkflow: the handler starts nothing' },
  'modules/identity/identity-mutation.service.ts › IdentityMutationService.create › emitWithTransaction:IDENTITY_CREATED':
    { system: 'triggerWorkflow comes from options, which no caller sets: nothing starts' },
  'modules/identity/identity-mutation.service.ts › IdentityMutationService.create › emit:IDENTITY_CREATED':
    { system: 'triggerWorkflow comes from options, which no caller sets: nothing starts' },
  'modules/connectors/hr-ingestion.service.ts › HrIngestionService.reportCreated › emit:IDENTITY_CREATED':
    { system: 'an HR sync minted the identity; no triggerWorkflow, the joiner flow onboards it' },
  'modules/identity/identity-mutation.service.ts › IdentityMutationService.updateIdentityProfile › emit:IDENTITY_UPDATED':
    { forwards: 'options.requesterRoles of its callers (updateWithChanges, update)' },
  'modules/identity/identity-controls.service.ts › IdentityControlsService.emitProfileChange › emit:IDENTITY_UPDATED':
    { forwards: 'requesterRoles of updateControls' },
  'activities/writeback.activities.ts › WritebackActivities.writebackToIdentity › emit:IDENTITY_UPDATED':
    { none: 'depth 1: the handlers start no run for it' },
  'modules/identity/identity-sync-run.ts › startCreateRun › emitAndWait:IDENTITY_PROVISION_REQUESTED':
    { forwards: 'requesterRoles of POST /identity?triggerWorkflow=true' },
  'modules/identity/identity-sync-run.ts › startSyncRun › startRun': {
    none: 'a local name: startRun is read through its emitAndWait below',
  },
  'modules/identity/identity-sync-run.ts › requestMove › startRun': {
    none: 'identity.move_requested: the mover, no onboarding',
  },
  'modules/identity/identity-sync-run.ts › startRun › emitAndWait:type': {
    forwards:
      "its type: identity.provision_requested from startSyncRun with the edit's requesterRoles, " +
      'identity.move_requested from requestMove',
  },
  'modules/joiners/joiner-execution.service.ts › JoinerExecutionService.requestOnboarding › emitAndWait:IDENTITY_PROVISION_REQUESTED':
    {
      person:
        "approver: the batch's approver and their roles, kept on the joiner event at the " +
        'approval; a joiner of no batch is the system (the HR sync)',
      carriedBy: /approver/,
    },
  'modules/mover/review-exclusion-lift.service.ts › ReviewExclusionLiftService.startOnboarding › emitAndWait:IDENTITY_PROVISION_REQUESTED':
    { person: 'requesterRoles of the lift route (the token of the caller)' },
  'modules/identity/identity-uncorrelated.service.ts › IdentityUncorrelatedService.link › emitAndWait:IDENTITY_CORRELATED':
    { forwards: 'requesterRoles of linkUncorrelatedToTarget(Formatted): the link route' },
  'modules/identity/identity-uncorrelated.service.ts › IdentityUncorrelatedService.createStandalone › emit:IDENTITY_CORRELATED':
    { none: "correlationRule create-standalone: the handler starts runs for 'manual-link' only" },
  'modules/identity/identity-correlation.service.ts › IdentityCorrelationService.ensureIdentityFromUser › emit:IDENTITY_CORRELATED':
    { none: 'an automatic match (correlationRule the rule matched): no run starts' },
  'modules/identity/identity-helpers.ts › emitSourceAddedEvents › emit:IDENTITY_SOURCES_CHANGED': {
    forwards:
      'options.requester of pushSourceAndReconcile callers (an orphan adoption); a connector ' +
      'push passes none; write-backs at depth 1',
  },

  // ── emits whose type the reader cannot see ────────────────────────────────────────────
  'activities/entitlement-expiry.activities.ts › EntitlementExpiryActivities.warnExpiring › emit:WARNINGS[window].event':
    { none: 'entitlement.expiring_soon or entitlement.expiring_tomorrow' },

  // ── callers of the forwarders ─────────────────────────────────────────────────────────
  'modules/identity/identity.controller.ts › IdentityController.create › startCreateRun': {
    person: 'POST /identity?triggerWorkflow=true: the token of the caller',
  },
  'modules/identity/identity.controller.ts › IdentityController.update › updateWithChanges': {
    person: 'PATCH /identity/:id: the token of the caller',
  },
  'modules/identity/identity.controller.ts › IdentityController.update › startSyncRun': {
    person: 'PATCH /identity/:id?syncToEntra=true: the token of the caller',
  },
  'modules/identity/identity.controller.ts › IdentityController.linkIdentity › linkUncorrelatedToTargetFormatted':
    { person: 'POST /identity/:id/link: the token of the caller' },
  'modules/identity/identity.service.ts › IdentityService.update › update': {
    forwards: 'IdentityMutationService.update',
  },
  'modules/identity/identity.service.ts › IdentityService.updateWithChanges › updateWithChanges': {
    forwards: 'IdentityMutationService.updateWithChanges',
  },
  'modules/identity/identity.service.ts › IdentityService.updateControls › updateControls': {
    forwards: 'IdentityControlsService.updateControls',
  },
  'modules/identity/identity.service.ts › IdentityService.pushSourceAndReconcile › pushSourceAndReconcile':
    { forwards: 'IdentityCorrelationService.pushSourceAndReconcile' },
  'modules/identity/identity-correlation.service.ts › IdentityCorrelationService.pushSourceAndReconcile › emitSourceAddedEvents':
    { forwards: 'emitSourceAddedEvents in identity-helpers.ts' },
  'modules/identity/identity.service.ts › IdentityService.linkUncorrelatedToTargetFormatted › linkUncorrelatedToTargetFormatted':
    { forwards: 'IdentityUncorrelatedService.linkUncorrelatedToTargetFormatted' },
  'modules/identity/identity-mutation.service.ts › IdentityMutationService.update › updateWithChanges':
    { forwards: 'updateWithChanges of the same service' },
  'modules/scim-inbound/scim-users.controller.ts › ScimUsersController.updateFromScim › update': {
    system: 'a SCIM client (an identity provider), no person; it passes no roles',
  },
  'modules/identity/identity-controls.controller.ts › IdentityControlsController.updateIdentityControls › updateControls':
    { person: 'PATCH /identity/v2/:id/controls: the token of the caller' },
  'activities/identity.activities.ts › IdentityActivities.suspendIdentity › updateControls': {
    none: 'the kill switch only: no profile change, no identity.updated',
  },
  'activities/identity.activities.ts › IdentityActivities.pushSourceAndReconcile › pushSourceAndReconcile':
    { system: 'a connector pushing its generated attributes; no workflow calls it today' },
  'activities/writeback.activities.ts › WritebackActivities.writebackToIdentity › pushSourceAndReconcile':
    { none: 'a write-back: identity.sources_changed at depth 1, no run' },
  'activities/orphan.activities.ts › OrphanActivities.adoptOrphanAccount › pushSourceAndReconcile':
    {
      person:
        "the adopting operator's roles: POST /reconciliation/orphans/:driftId/signal, the " +
        "ADOPT_ACCOUNT signal and this activity's trailing argument",
    },
  'workflows/orphan-cleanup.workflow.ts › orphanCleanupWorkflow › adoptOrphanAccount': {
    forwards: 'the ADOPT_ACCOUNT signal of POST /reconciliation/orphans/:driftId/signal',
  },
  'modules/joiners/joiner-execution.service.ts › JoinerExecutionService.start › requestOnboarding':
    { forwards: 'requestOnboarding of the same service' },
  'modules/joiners/joiner-batch.service.ts › JoinerBatchService.startAfterAnswer › start': {
    person: "the batch's approver: the roles kept on each member at the approval",
    carriedBy: /\bmember\b/,
  },
  'modules/joiners/joiner-detection.service.ts › JoinerDetectionService.evaluateSync › start': {
    system:
      'the HR sync starts due joiners; a member of an approved batch carries its approver ' +
      '(the joiner event), which requestOnboarding passes on',
  },
  'modules/mover/hr-mover-batch.service.ts › HrMoverBatchService.startMember › start': {
    none: 'the HR mover execution: mover runs, no onboarding',
  },
  'modules/mover/hr-mover-detection.service.ts › HrMoverDetectionService.evaluateSync › start': {
    none: 'the HR mover execution: mover runs, no onboarding',
  },
};

function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n)) {
    n = n.expression;
  }
  return n;
}

/** The DomainEventType members of an event type argument; null when the reader cannot see it. */
function eventTypes(node: ts.Expression): string[] | null {
  const n = unwrap(node);
  if (ts.isConditionalExpression(n)) {
    const a = eventTypes(n.whenTrue);
    const b = eventTypes(n.whenFalse);
    return a && b ? [...a, ...b] : null;
  }
  if (ts.isPropertyAccessExpression(n) && n.expression.getText() === 'DomainEventType') {
    return [n.name.text];
  }
  return null;
}

/** "Class.method", "function" or "variable" of the nearest named function around the node. */
function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isMethodDeclaration(n) && n.name && ts.isIdentifier(n.name)) {
      const cls = n.parent;
      const className = ts.isClassDeclaration(cls) && cls.name ? cls.name.text : '?';
      return `${className}.${n.name.text}`;
    }
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
    if (
      (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      ts.isVariableDeclaration(n.parent) &&
      ts.isIdentifier(n.parent.name)
    ) {
      // A function local to a method is named by the method (`const run = async () => ...`)
      const outer = enclosingName(n.parent);
      return outer === '(top level)' ? n.parent.name.text : outer;
    }
  }
  return '(top level)';
}

interface Place {
  key: string;
  at: string;
  /** The call's argument text, to check that a person's place passes the roles. */
  args: string;
}

/** The places of one source file (see the file comment). */
export function findPlaces(relPath: string, text: string): Place[] {
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const places: Place[] = [];
  const add = (node: ts.CallExpression, call: string) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    places.push({
      key: `${relPath} › ${enclosingName(node)} › ${call}`,
      at: `${relPath}:${line}`,
      args: node.arguments.map((a) => a.getText()).join(', '),
    });
  };
  source.forEachChild(function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : undefined;
      const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression.getText() : '';
      if (name && EMIT_METHODS.has(name) && receiver && node.arguments.length >= 3) {
        const types = eventTypes(node.arguments[0]);
        if (types === null) add(node, `${name}:${node.arguments[0].getText()}`);
        else for (const t of types.filter((x) => WATCHED.has(x))) add(node, `${name}:${t}`);
      } else if (name === 'triggerOnboarding') {
        add(node, name);
      } else if (name && (FORWARDERS.has(name) || name === 'startRun')) {
        add(node, name);
      } else if (name && RECEIVER_FORWARDERS.get(name)?.test(receiver)) {
        add(node, name);
      }
    }
    node.forEachChild(visit);
  });
  return places;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/(?<!\.spec|\.d)\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('every way an onboarding run starts, and who stands behind it', () => {
  const places = sourceFiles(SRC).flatMap((file) =>
    findPlaces(path.relative(SRC, file), fs.readFileSync(file, 'utf8')),
  );

  it('reads emits, starts and forwarders, each under its enclosing function', () => {
    const source = [
      'class Fixture {',
      '  run(id: string, roles: string[]) {',
      '    this.events.emit(DomainEventType.IDENTITY_UPDATED, id, { identityId: id });',
      '    this.events.emit(DomainEventType.POLICY_UPDATED, id, { policyId: id });',
      '    this.events.emitAndWait(type, id, {});',
      "    void this.onboarding.triggerOnboarding(t, { system: 'x' });",
      '    const go = async () => this.identityService.update(id, {});',
      '    this.socket.emit("x");',
      '  }',
      '}',
    ].join('\n');

    expect(findPlaces('fixture.ts', source).map((p) => p.key)).toEqual([
      'fixture.ts › Fixture.run › emit:IDENTITY_UPDATED',
      'fixture.ts › Fixture.run › emitAndWait:type',
      'fixture.ts › Fixture.run › triggerOnboarding',
      'fixture.ts › Fixture.run › update',
    ]);
  });

  it('names every place in the code, and no place the code no longer has', () => {
    const found = [...new Set(places.map((p) => p.key))].sort();
    const listed = Object.keys(STARTS).sort();
    const unlisted = found.filter((k) => !Object.prototype.hasOwnProperty.call(STARTS, k));
    const stale = listed.filter((k) => !found.includes(k));
    expect({ unlisted, stale }).toEqual({ unlisted: [], stale: [] });
  });

  it("passes the person's roles wherever a person stands behind the start", () => {
    const missing = places.filter((p) => {
      if (!Object.prototype.hasOwnProperty.call(STARTS, p.key)) return false;
      const start = STARTS[p.key];
      if (!('person' in start)) return false;
      return !(start.carriedBy ?? /roles|person|approver/i).test(p.args);
    });
    expect(missing.map((p) => p.at)).toEqual([]);
  });
});
