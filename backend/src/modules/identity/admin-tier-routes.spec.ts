/**
 * Every writing route of the API, and how the admin tier rule applies to it (review finding 6,
 * 2026-12-01). A linked admin identity is changed through the console, and its target accounts
 * granted to or enabled, only by someone whose roles could create an admin account of its tier
 * (admin-tier-roles.ts, AdminTierChangeCheckService). That must not depend on someone
 * remembering a decorator, so this test reads every controller from the source (the TypeScript
 * parser, no type checker) and lists each route with a writing method (POST, PUT, PATCH, DELETE),
 * by its method and path without the global prefix, in one of three classes:
 * - checked: how the target is resolved. The route carries @ChecksAdminTier or calls a check
 *   (CHECKS) in its handler, or in the function `in` names ("path under src › Class.method").
 * - none: cannot reach a linked admin identity or its accounts, and why.
 * - reaches: reaches one without the check, and why: the safe direction by an actor the product
 *   designates, a role every tier allows (super-admin), a system writer the person only releases,
 *   or a gap left open for the owner ("open: ...").
 * A writing route the table does not name, an entry no route matches any more, or a route classed
 * as checked without a check fails the test.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const SRC = path.resolve(__dirname, '../..');

/** What counts as the check: the decorator, or a call of one of these. */
const CHECK_DECORATOR = 'ChecksAdminTier';
const CHECKS = new Set([
  'assertMayChange',
  'assertMayChangeEach',
  'assertMayWriteUsers',
  'assertMayChangeNamed',
  'assertMayCorrectDrifts',
  'assertMayDecideReview',
  'hubWriteGuard',
  'mayCreateAdminTier',
]);
const WRITE_METHODS = new Map([
  ['Post', 'POST'],
  ['Put', 'PUT'],
  ['Patch', 'PATCH'],
  ['Delete', 'DELETE'],
]);

type Route = { checked: string; in?: string } | { none: string } | { reaches: string };

/** Every writing route, by file. */
const ROUTES: Record<string, Route> = {
  // infrastructure/multi-tenancy/tenant.controller.ts
  'DELETE /tenants/:id': { none: 'suspends a tenant record (platform admin)' },
  'PATCH /tenants/:id': { none: 'tenant settings (platform admin)' },
  'POST /tenants': { none: 'a tenant record (platform admin)' },
  'POST /tenants/migrate': {
    reaches: 'deployment: the platform admin gives tenantless documents a tenant, no field else',
  },
  // infrastructure/retention/data-retention.controller.ts
  'POST /dev/retention/dry-run': { none: 'report only, deletes nothing' },
  'POST /dev/retention/purge-deleted': {
    reaches: 'all tiers: super-admin only (hard-deletes offboarded identities)',
  },
  // modules/access-explorer/access-explorer.controller.ts
  'POST /access-explorer/resync': {
    none: 'rebuilds the access graph from Mongo, writes no identity',
  },
  // modules/access-requests/access-requests.controller.ts
  'POST /access-requests': {
    checked: 'the target, else the requester (assertMayChange)',
    in: 'modules/access-requests/access-request-creation.service.ts › AccessRequestCreationService.createRequest',
  },
  'POST /access-requests/:id/removed-manually': {
    reaches: 'safe direction: closes a removal done by hand',
  },
  'POST /access-requests/pre-check-sod': { none: 'SoD pre-check, read-only' },
  'PUT /access-requests/:id/approve': {
    reaches:
      'safe: the step approver completes a request whose target passed the check at creation',
  },
  'PUT /access-requests/:id/cancel': {
    reaches: 'safe direction: the requester cancels, nothing is granted',
  },
  'PUT /access-requests/:id/delegate': {
    none: 'hands an approval step to another approver; no grant, no identity write',
  },
  'PUT /access-requests/:id/reject': {
    reaches: 'safe direction: the step approver rejects, nothing is granted',
  },
  // modules/access-review/access-review.controller.ts
  'POST /access-reviews/campaigns': { none: 'creates a campaign document, no items yet' },
  'POST /access-reviews/campaigns/:id/activate': {
    none: 'generates review items (reads identities, writes review items only)',
  },
  'POST /access-reviews/campaigns/:id/cancel': { none: 'cancels a campaign document' },
  'POST /access-reviews/items/:itemId/decide': {
    checked: "an admin-side item's admin identity and stored tier (assertMayDecideReview)",
    in: 'modules/access-review/access-review-item.service.ts › AccessReviewItemService.decide',
  },
  // modules/agent-management/agent-management.controller.ts
  'DELETE /agents/:agentId': { none: 'removes an agent record' },
  'POST /agents/:agentId/heartbeat': { none: 'agent heartbeat' },
  'POST /agents/register': { none: 'registers a provisioning agent' },
  // modules/analytics/analytics.controller.ts
  'POST /analytics/refresh': { none: 'recomputes analytics read models' },
  'POST /analytics/v2/backfill': { none: 'backfills analytics/search index' },
  // modules/anomaly/anomaly.controller.ts
  'POST /anomalies/:id/acknowledge': { none: 'sets status of an anomaly record' },
  'POST /anomalies/:id/dismiss': { none: 'sets status of an anomaly record' },
  'POST /anomalies/:id/resolve': { none: 'sets status of an anomaly record' },
  'POST /anomalies/analyze': { none: 'runs anomaly detection, writes anomaly records' },
  // modules/audit/audit.controller.ts
  'POST /audit/merkle-roots': { none: 'writes an audit Merkle checkpoint' },
  'POST /audit/verify': { none: 'verification, read-only' },
  'POST /audit/verify-event/:eventId': { none: 'verification, read-only' },
  // modules/auth/auth-local.controller.ts
  'PATCH /auth/users/:id': {
    none: 'updates an AdminUser (role, active); no identity sync call outside register',
  },
  'POST /auth/change-password': { none: 'own platform password' },
  'POST /auth/login': { none: 'platform user (AdminUser) session' },
  'POST /auth/logout': { none: 'ends a platform session' },
  'POST /auth/refresh': { none: 'session token refresh' },
  'POST /auth/register': {
    none: "a platform user; its shadow identity is keyed by that user's own id (local-auth)",
  },
  'POST /auth/revoke/:userId': {
    none: 'revokes sessions of a platform user (admin_users collection)',
  },
  // modules/auth/invite.controller.ts
  'DELETE /auth/invites/:id': { none: 'deletes an Invite' },
  'POST /auth/invites': { none: 'writes Invite collection (platform user invite)' },
  // modules/auth/mfa.controller.ts
  'POST /auth/mfa/backup-codes': { none: 'own platform user backup codes' },
  'POST /auth/mfa/challenge': { none: 'MFA login challenge of a platform user' },
  'POST /auth/mfa/disable': { none: 'own platform user MFA' },
  'POST /auth/mfa/setup': { none: 'own platform user MFA' },
  'POST /auth/mfa/verify-setup': { none: 'own platform user MFA' },
  // modules/auth/password-reset.controller.ts
  'POST /auth/password-reset/confirm': { none: 'AdminUser password reset (adminModel only)' },
  'POST /auth/password-reset/request': { none: 'AdminUser password reset (adminModel only)' },
  'POST /auth/users/:id/password-reset': { none: 'issues a reset for an AdminUser' },
  // modules/auth/saml-auth.controller.ts
  'POST /auth/saml/callback': { none: 'SAML sign-in of a platform user (JIT AdminUser)' },
  'POST /auth/saml/exchange': { none: 'exchanges a login state for a session' },
  // modules/blueprints/blueprints.controller.ts
  'PATCH /blueprints/:id': { none: 'canvas blueprint document' },
  'PATCH /blueprints/pipeline-config': { none: 'circuit breaker config' },
  'POST /blueprints/deploy': { none: 'pipeline state only' },
  'POST /blueprints/impact-analysis': { none: 'read-only analysis' },
  'POST /blueprints/pause': { none: 'pipeline state' },
  'POST /blueprints/readiness-check': { none: 'read-only check' },
  'POST /blueprints/resume': { none: 'pipeline state' },
  'POST /blueprints/save': { none: 'saves canvas blueprint' },
  'POST /blueprints/stop': { none: 'pipeline state' },
  // modules/bulk-provisioning/bulk-provisioning.controller.ts
  'POST /bulk-provisioning/approve-deletes/:workflowId': {
    reaches: "safe direction: releases a checked batch's deletes (SoD: not its initiator)",
  },
  'POST /bulk-provisioning/cancel/:workflowId': {
    reaches: 'safe direction: stops a checked batch and undoes what it changed',
  },
  'POST /bulk-provisioning/start': {
    checked: "every operation's user: Hub write target, email holder (assertMayWriteUsers)",
  },
  'POST /bulk-provisioning/test/sample-batch': {
    checked: 'through POST /bulk-provisioning/start',
    in: 'modules/bulk-provisioning/bulk-provisioning.controller.ts › BulkProvisioningController.startBulkProvisioning',
  },
  // modules/compliance-reporting/compliance-reporting.controller.ts
  'POST /compliance-reports/generate': { none: 'writes a report document' },
  // modules/compliance-reporting/gdpr-compliance.controller.ts
  'DELETE /identity/:id/consent/:purpose': { checked: ':id (ChecksAdminTier)' },
  'DELETE /identity/:id/gdpr-erase': { reaches: 'all tiers: super-admin only' },
  'POST /identity/:id/consent': { checked: ':id (ChecksAdminTier)' },
  // modules/connectors/connector-config.controller.ts
  'DELETE /connectors/:name': { none: 'connector config and its reconciliation config tags' },
  'PATCH /connectors/:name': { none: 'writes connector config only' },
  'POST /connectors/:name/discover': {
    none: 'discovers entitlements into the catalog, no identity write',
  },
  'POST /connectors/:name/health-check': { none: 'connectivity check, status only' },
  'POST /connectors/:name/ingest': { reaches: "system: an HR sync of the connector's rows" },
  'POST /connectors/:name/install': { none: 'writes connector config only' },
  // modules/credential-lifecycle/credential-lifecycle.controller.ts
  'DELETE /credential-lifecycle/policies/:id': { none: 'credential policy CRUD' },
  'PATCH /credential-lifecycle/policies/:id': { none: 'credential policy CRUD' },
  'POST /credential-lifecycle/policies': { none: 'credential policy CRUD' },
  // modules/dead-letter/dead-letter.controller.ts
  'POST /dead-letter/:id/dismiss': {
    none: 'closes a dead-letter entry, re-runs nothing (DeadLetterService)',
  },
  'POST /dead-letter/:id/replay': {
    reaches: 'all tiers: super-admin only (re-runs a stored event)',
  },
  'POST /dead-letter/:id/retry': {
    reaches: 'all tiers: super-admin only (re-runs a stored event)',
  },
  'POST /dead-letter/batch-retry': {
    reaches: 'all tiers: super-admin only (re-runs stored events)',
  },
  // modules/entitlement-catalog/entitlement-catalog.controller.ts
  'PATCH /entitlement-catalog/:id/tags': { none: 'catalog entry tags' },
  // modules/event-subscriptions/event-subscription.controller.ts
  'DELETE /event-subscriptions/:id': { none: 'webhook subscription' },
  'PATCH /event-subscriptions/:id': { none: 'webhook subscription' },
  'POST /event-subscriptions': { none: 'outbound webhook subscription' },
  'POST /event-subscriptions/:id/test': { none: 'sends a test webhook' },
  // modules/identity/identity-access-expiry.controller.ts
  'POST /identity/:id/access/expiry/removed-manually': { checked: ':id (ChecksAdminTier)' },
  'POST /identity/:id/access/expiry/retry': { checked: ':id (ChecksAdminTier)' },
  // modules/identity/identity-controls.controller.ts
  'PATCH /identity/v2/:id/controls': { checked: ':id (ChecksAdminTier)' },
  // modules/identity/identity-pii.controller.ts
  'POST /identity/:id/pii/reveal': {
    none: 'read-only reveal of one PII field; writes only an audit entry',
  },
  // modules/identity/identity.controller.ts
  'DELETE /identity/:id': { checked: ':id (ChecksAdminTier)' },
  'PATCH /identity/:id': { checked: ':id (ChecksAdminTier)' },
  'POST /identity': {
    checked: 'the identity its Hub upsert would merge into or flag (hubWriteGuard)',
  },
  'POST /identity/:id/create-standalone': { checked: ':id (ChecksAdminTier)' },
  'POST /identity/:id/link': { checked: ':id and body targetIdentityId (ChecksAdminTier)' },
  'POST /identity/:id/resolve-conflict': {
    checked: ":id, and a Merge's incoming identity (ChecksAdminTier)",
  },
  // modules/identity/reconciliation-config.controller.ts
  'PUT /admin/reconciliation-config': { none: 'correlation/mastery settings (config document)' },
  // modules/intelligence/intelligence.controller.ts
  'POST /intelligence/unusual-check': { none: 'a read that answers a warning' },
  // modules/joiners/joiners.controller.ts
  'POST /joiners/batches/:id/approve': {
    reaches:
      "system: the HR sync's joiner runs, which carry the approver's roles into onboarding's tier check",
  },
  'POST /joiners/batches/:id/reject': { none: 'rejects a batch, nothing starts' },
  'PUT /joiners/policy': { none: 'joiner policy config' },
  // modules/leavers/leavers.controller.ts
  'POST /leavers/batches/:id/approve': {
    reaches: "safe direction: the batch approver starts its members' offboarding",
  },
  'POST /leavers/batches/:id/reject': { none: 'rejects a batch, nothing starts' },
  'POST /leavers/offboardings/:workflowId/removed-manually': {
    reaches: 'safe direction: closes a failed removal of an offboarding',
  },
  'PUT /leavers/policy': { none: 'leaver policy config' },
  // modules/mover/access-reevaluation.controller.ts
  'POST /identity/:id/access/re-evaluate': { checked: ':id (ChecksAdminTier)' },
  // modules/mover/baseline-verification.controller.ts
  'POST /movers/baseline-verification/:identityId/decide': {
    reaches: 'safe direction: removes stored findings only',
  },
  'POST /movers/baseline-verification/run': { none: 'reads accounts, changes nothing' },
  // modules/mover/hr-movers.controller.ts
  'POST /movers/batches/:id/approve': {
    reaches: "system: the HR sync's mover runs for its members, released by the approver",
  },
  'POST /movers/batches/:id/reject': { none: 'rejects a batch, nothing starts' },
  'PUT /movers/policy': { none: 'mover policy config' },
  // modules/mover/review-exclusion-lift.controller.ts
  'POST /identity/:id/access/review-exclusions/:exclusionId/lift': {
    checked: ':id (ChecksAdminTier)',
  },
  // modules/nhi/nhi.controller.ts
  'POST /nhi': { none: 'writes AgentIdentity collection (separate from identities)' },
  'POST /nhi/:agentId/credentials': { none: 'agent credential' },
  'POST /nhi/:agentId/kill': { none: 'AgentIdentity collection' },
  'POST /nhi/:agentId/owner': { none: 'an agent identity record (reads the new owner only)' },
  'POST /nhi/:agentId/revoke': { none: 'AgentIdentity collection' },
  'POST /nhi/:parentAgentId/delegate': { none: 'AgentIdentity collection' },
  'POST /nhi/credentials/verify': { none: 'read-only verification' },
  // modules/onboarding/batch-provision.controller.ts
  'POST /batch-provision/cleanup': {
    checked: 'every test-batch identity (assertMayWriteUsers)',
    in: 'modules/onboarding/batch-provision.service.ts › BatchProvisionService.cleanupTestUsers',
  },
  'POST /batch-provision/entra': {
    checked: 'every pending test-batch identity (assertMayWriteUsers)',
    in: 'modules/onboarding/batch-provision.service.ts › BatchProvisionService.triggerEntraProvisioning',
  },
  'POST /batch-provision/seed': {
    checked: 'every generated user (assertMayWriteUsers)',
    in: 'modules/onboarding/batch-provision.service.ts › BatchProvisionService.seedTestUsers',
  },
  // modules/onboarding/onboarding.controller.ts
  'POST /onboarding/start': { checked: 'the identity of the email (assertMayChange)' },
  // modules/policy-suggestions/policy-suggestions.controller.ts
  'POST /policy-suggestions/:id/accept': { none: 'creates a policy document from a suggestion' },
  'POST /policy-suggestions/:id/dismiss': { none: 'suggestion status' },
  'POST /policy-suggestions/analyze': { none: 'generates suggestion documents (reads identities)' },
  // modules/policy/policy.controller.ts
  'DELETE /policy/:id': { none: 'policy document' },
  'PATCH /policy/:id': { none: 'policy document' },
  'PATCH /policy/:id/toggle': { none: 'policy status' },
  'POST /policy': { none: 'a policy document; nothing re-evaluates identities on it' },
  'POST /policy/:id/activate': { none: 'policy status with SoD; no re-evaluation triggered' },
  'POST /policy/reorder': { none: 'policy priorities' },
  'POST /policy/simulate': { none: 'read-only simulation' },
  // modules/policy/sod-policy.controller.ts
  'DELETE /sod-policies/:id': { none: 'SoD policy CRUD' },
  'PATCH /sod-policies/:id': { none: 'SoD policy CRUD' },
  'POST /sod-policies': { none: 'SoD policy CRUD' },
  // modules/privileged-access/privileged-access.controller.ts
  'POST /privileged-access/:parentId/admin-accounts': {
    checked: 'the tier in the body (mayCreateAdminTier, the rule itself)',
  },
  'PUT /privileged-access/admin-accounts/:adminId/activate': {
    reaches: "privileged access's own route: the parent person, connector-admin or super-admin",
  },
  'PUT /privileged-access/admin-accounts/:adminId/deactivate': {
    reaches: "safe direction: ends an admin account's session (disables it)",
  },
  // modules/reconciliation/reconciliation-schedule.controller.ts
  'PUT /reconciliation/schedule': {
    none: 'stores the schedule config (the scheduled run itself is a machine run)',
  },
  // modules/reconciliation/reconciliation.controller.ts
  'POST /reconciliation/distributed-transaction': {
    checked: "the body's user (assertMayWriteUsers)",
  },
  'POST /reconciliation/drifts/:id/correct': {
    checked: "the drift's identity (assertMayCorrectDrifts)",
  },
  'POST /reconciliation/drifts/:id/ignore': {
    none: 'marks a drift record ignored, writes no account',
  },
  'POST /reconciliation/drifts/bulk-correct': {
    checked: "every drift's identity (assertMayCorrectDrifts)",
  },
  'POST /reconciliation/drifts/bulk-ignore': { none: 'marks drift records ignored' },
  'POST /reconciliation/orphans/:driftId/signal': {
    checked: 'the ADOPT target in body identityId (ChecksAdminTier)',
  },
  'POST /reconciliation/start-daily': {
    none:
      "a run leaves a linked admin identity's accounts to privileged access: detectUserDrift " +
      'marks its drifts managedBy privileged-access and not correctable, correctDrift refuses ' +
      'them; orphan detection counts its live accounts as owned',
  },
  'POST /reconciliation/user/:userId': { none: 'detection only: writes drift records' },
  // modules/role-bundles/role-bundles.controller.ts
  'DELETE /role-bundles/:id': { none: 'role bundle document' },
  'PATCH /role-bundles/:id': {
    none: 'role bundle document; emits policy.updated, no listener re-evaluates identities',
  },
  'POST /role-bundles': { none: 'role bundle document' },
  // modules/scim-inbound/scim-groups.controller.ts
  'DELETE /scim/v2/Groups/:id': { none: 'SCIM group documents and member refs only' },
  'PATCH /scim/v2/Groups/:id': { none: 'SCIM group documents and member refs only' },
  'POST /scim/v2/Groups': { none: 'SCIM group documents and member refs only' },
  'PUT /scim/v2/Groups/:id': { none: 'SCIM group documents and member refs only' },
  // modules/scim-inbound/scim-token.controller.ts
  'DELETE /scim-tokens/:id': { none: 'revokes a SCIM token and suspends its own shadow identity' },
  'POST /scim-tokens': { none: "a SCIM token; its shadow identity is keyed by the token's own id" },
  // modules/scim-inbound/scim-users.controller.ts
  'DELETE /scim/v2/Users/:id': {
    reaches: 'system: SCIM refuses a linked admin identity (refuseLinkedAdmin)',
  },
  'PATCH /scim/v2/Users/:id': {
    reaches: 'system: SCIM refuses a linked admin identity (refuseLinkedAdmin)',
  },
  'POST /scim/v2/Users': {
    reaches:
      'system: SCIM refuses matching or correlating into a linked admin identity (refuseLinkedAdmin); existing non-admin users are 409',
  },
  'PUT /scim/v2/Users/:id': {
    reaches: 'system: SCIM refuses a linked admin identity (refuseLinkedAdmin)',
  },
};

interface Found {
  key: string;
  at: string;
  /** The route has the decorator or calls a check in its handler. */
  checked: boolean;
}

/** The decorator's name and its first string argument, if any. */
function decoratorOf(d: ts.Decorator): { name: string; arg?: string } | null {
  const call = d.expression;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return null;
  const first = call.arguments[0];
  let arg: string | undefined;
  if (first && ts.isStringLiteralLike(first)) arg = first.text;
  else if (first && ts.isObjectLiteralExpression(first)) {
    const p = first.properties.find(
      (x) => ts.isPropertyAssignment(x) && x.name.getText() === 'path',
    ) as ts.PropertyAssignment | undefined;
    if (p && ts.isStringLiteralLike(p.initializer)) arg = p.initializer.text;
  }
  return { name: call.expression.text, arg };
}

/** Whether the node calls one of CHECKS (as a method or a function). */
function callsCheck(node: ts.Node): boolean {
  let found = false;
  node.forEachChild(function visit(n: ts.Node): void {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : undefined;
      if (name && CHECKS.has(name)) found = true;
    }
    n.forEachChild(visit);
  });
  return found;
}

function joinPath(prefix: string | undefined, route: string | undefined): string {
  const parts = [prefix, route].flatMap((p) => (p ?? '').split('/')).filter((p) => p !== '');
  return `/${parts.join('/')}`;
}

/** The writing routes of one source file. */
export function findRoutes(relPath: string, text: string): Found[] {
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const found: Found[] = [];
  for (const cls of source.statements.filter(ts.isClassDeclaration)) {
    const controller = (ts.getDecorators(cls) ?? [])
      .map(decoratorOf)
      .find((d) => d?.name === 'Controller');
    if (!controller) continue;
    for (const member of cls.members.filter(ts.isMethodDeclaration)) {
      const decorators = (ts.getDecorators(member) ?? []).map(decoratorOf);
      for (const d of decorators) {
        const method = d && WRITE_METHODS.get(d.name);
        if (!method) continue;
        const line = source.getLineAndCharacterOfPosition(member.getStart()).line + 1;
        found.push({
          key: `${method} ${joinPath(controller.arg, d?.arg)}`,
          at: `${relPath}:${line}`,
          checked:
            decorators.some((x) => x?.name === CHECK_DECORATOR) ||
            (member.body !== undefined && callsCheck(member.body)),
        });
      }
    }
  }
  return found;
}

/** Whether the function `in` names ("path › Class.method" or "path › function") calls a check. */
function checksIn(place: string): boolean {
  const [file, name] = place.split(' › ');
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(path.join(SRC, file), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const [className, method] = name.includes('.') ? name.split('.') : [undefined, name];
  let body: ts.Node | undefined;
  source.forEachChild((node) => {
    if (className && ts.isClassDeclaration(node) && node.name?.text === className) {
      const m = node.members.find(
        (x) => ts.isMethodDeclaration(x) && x.name.getText() === method,
      ) as ts.MethodDeclaration | undefined;
      body = m?.body;
    } else if (!className && ts.isFunctionDeclaration(node) && node.name?.text === method) {
      body = node.body;
    }
  });
  return body !== undefined && callsCheck(body);
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/(?<!\.spec|\.d)\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('every writing route, and how the admin tier rule applies to it', () => {
  const routes = sourceFiles(SRC).flatMap((file) =>
    findRoutes(path.relative(SRC, file), fs.readFileSync(file, 'utf8')),
  );

  it('reads the writing routes of a controller with their prefix and the check', () => {
    const source = [
      "@Controller('things')",
      'class ThingsController {',
      "  @Post(':id/go') @ChecksAdminTier('operator') go() {}",
      "  @Delete(':id') remove() { return this.check.assertMayChange(id, user, 'x'); }",
      '  @Patch() edit() { return this.service.edit(); }',
      "  @Get(':id') read() {}",
      '}',
      'class NotAController { @Post() x() {} }',
    ].join('\n');

    expect(findRoutes('fixture.ts', source).map(({ key, checked }) => [key, checked])).toEqual([
      ['POST /things/:id/go', true],
      ['DELETE /things/:id', true],
      ['PATCH /things', false],
    ]);
  });

  it('names every writing route of the code, and no route the code no longer has', () => {
    const keys = routes.map((r) => r.key);
    const duplicates = keys.filter((k, i) => keys.indexOf(k) !== i);
    const unlisted = keys.filter((k) => !Object.prototype.hasOwnProperty.call(ROUTES, k));
    const stale = Object.keys(ROUTES).filter((k) => !keys.includes(k));
    expect({ duplicates, unlisted, stale }).toEqual({ duplicates: [], unlisted: [], stale: [] });
  });

  it('finds the check on every route classed as checked', () => {
    const missing = routes.filter((r) => {
      const entry = ROUTES[r.key];
      if (!entry || !('checked' in entry)) return false;
      return entry.in ? !checksIn(entry.in) : !r.checked;
    });
    expect(missing.map((r) => `${r.key} (${r.at})`)).toEqual([]);
  });
});
