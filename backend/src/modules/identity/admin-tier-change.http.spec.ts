/**
 * Every console route that writes to an identity goes through AdminTierChangeCheckService
 * (ChecksAdminTier): a refusal stops the request before the route's service is called, an
 * identity the check lets through reaches it as before, and reads are not checked. The check's own
 * rule is admin-tier-change-check.integration.spec.ts; here it refuses one id.
 */
import { ForbiddenException, INestApplication } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { globalExceptionFilters } from '@shared/filters/global-exception-filters';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { AuditService } from '../audit/audit.service';
import { GdprComplianceController } from '../compliance-reporting/gdpr-compliance.controller';
import { GdprErasureService } from '../compliance-reporting/gdpr-erasure.service';
import { DsarExportService } from '../compliance-reporting/dsar-export.service';
import { ConsentService } from '../compliance-reporting/consent.service';
import { AccessReevaluationController } from '../mover/access-reevaluation.controller';
import { AccessReevaluationService } from '../mover/access-reevaluation.service';
import { ReviewExclusionLiftController } from '../mover/review-exclusion-lift.controller';
import { ReviewExclusionLiftService } from '../mover/review-exclusion-lift.service';
import { ReconciliationController } from '../reconciliation/reconciliation.controller';
import { ReconciliationService } from '../reconciliation/reconciliation.service';
import { DriftService } from '../reconciliation/drift.service';
import { OrphanCleanupService } from '../reconciliation/orphan-cleanup.service';
import { ConnectorHealthService } from '../connectors/connector-health.service';
import { AdminTierChangeCheckService } from './admin-tier-change-check.service';
import { AdminTierTargetsService } from './admin-tier-targets.service';
import { AdminTierChangeInterceptor } from './admin-tier-change.interceptor';
import { IdentityAccessExpiryController } from './identity-access-expiry.controller';
import { IdentityAccessExpiryService } from './identity-access-expiry.service';
import { IdentityControlsController } from './identity-controls.controller';
import { IdentityControlsService } from './identity-controls.service';
import { IdentityController } from './identity.controller';
import { IdentityEntitlementsService } from './identity-entitlements.service';
import { IdentityService } from './identity.service';
import { UserEventService } from './user-event.service';

const ADMIN = '64b7f0c2a1b2c3d4e5f60001';
const PERSON = '64b7f0c2a1b2c3d4e5f60002';
const EXCLUSION = '64b7f0c2a1b2c3d4e5f60003';
/** An identity whose open conflict holds ADMIN as its incoming identity. */
const CONFLICTED = '64b7f0c2a1b2c3d4e5f60004';
const USER = {
  sub: 'u1',
  email: 'op@example.com',
  name: 'Op',
  roles: ['operator'],
  tenantId: 't1',
};
const REFUSAL =
  'Not changed: this identity is a TIER_0 admin account, and TIER_0 admin account creation ' +
  'requires the super-admin role. Only a user with that role may change it.';

const ok = () => jest.fn().mockResolvedValue({ ok: true });

describe('identity write routes: the admin tier check', () => {
  let app: INestApplication;
  const check = {
    assertMayChange: jest.fn(async (id?: string) => {
      if (id === ADMIN) throw new ForbiddenException(REFUSAL);
    }),
    conflictIncomingOf: jest.fn(async (id: string) => (id === CONFLICTED ? ADMIN : undefined)),
  };
  const identityService = {
    updateWithChanges: jest.fn().mockResolvedValue({ user: {}, changedFields: [] }),
    findById: jest.fn().mockResolvedValue({ email: undefined }),
    linkUncorrelatedToTargetFormatted: ok(),
    createStandaloneFormatted: ok(),
    resolveConflictFormatted: ok(),
  };
  const controls = { updateControls: jest.fn().mockResolvedValue({ toObject: () => ({}) }) };
  const expiry = { retry: ok(), markRemovedManually: ok() };
  const reevaluation = { reevaluate: ok(), preview: ok() };
  const lifts = { lift: ok() };
  const consent = { grantConsent: ok(), revokeConsent: ok() };
  const drifts = {
    getDriftById: jest.fn().mockResolvedValue({ _id: EXCLUSION, type: 'ORPHAN_ACCOUNT' }),
    updateDriftWorkflowId: ok(),
  };
  const orphanCleanup = { signal: jest.fn().mockResolvedValue('wf-orphan') };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        IdentityController,
        IdentityControlsController,
        IdentityAccessExpiryController,
        AccessReevaluationController,
        ReviewExclusionLiftController,
        GdprComplianceController,
        ReconciliationController,
      ],
      providers: [
        AdminTierChangeInterceptor,
        { provide: AdminTierChangeCheckService, useValue: check },
        { provide: AdminTierTargetsService, useValue: {} },
        { provide: IdentityService, useValue: identityService },
        { provide: UserEventService, useValue: {} },
        { provide: DomainEventEmitterService, useValue: {} },
        { provide: AuditService, useValue: {} },
        { provide: IdentityEntitlementsService, useValue: {} },
        { provide: IdentityControlsService, useValue: controls },
        { provide: IdentityAccessExpiryService, useValue: expiry },
        { provide: AccessReevaluationService, useValue: reevaluation },
        { provide: ReviewExclusionLiftService, useValue: lifts },
        { provide: GdprErasureService, useValue: {} },
        { provide: DsarExportService, useValue: {} },
        { provide: ConsentService, useValue: consent },
        { provide: ReconciliationService, useValue: {} },
        { provide: DriftService, useValue: drifts },
        { provide: OrphanCleanupService, useValue: orphanCleanup },
        { provide: ConnectorHealthService, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.use((req: { user?: unknown }, _res: unknown, next: () => void) => {
      req.user = USER;
      next();
    });
    app.useGlobalFilters(...globalExceptionFilters(app.get(HttpAdapterHost)));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => jest.clearAllMocks());

  type Method = 'patch' | 'post' | 'delete';
  const routes: Array<[Method, (id: string) => string, object | undefined, jest.Mock]> = [
    [
      'patch',
      (id) => `/identity/${id}`,
      { department: 'Sales' },
      identityService.updateWithChanges,
    ],
    ['delete', (id) => `/identity/${id}`, undefined, identityService.findById],
    [
      'post',
      (id) => `/identity/${id}/create-standalone`,
      undefined,
      identityService.createStandaloneFormatted,
    ],
    [
      'post',
      (id) => `/identity/${id}/resolve-conflict`,
      { action: 'merge' },
      identityService.resolveConflictFormatted,
    ],
    ['patch', (id) => `/identity/v2/${id}/controls`, {}, controls.updateControls],
    [
      'post',
      (id) => `/identity/${id}/access/expiry/retry`,
      { targetSystem: 'entra-id' },
      expiry.retry,
    ],
    [
      'post',
      (id) => `/identity/${id}/access/expiry/removed-manually`,
      { targetSystem: 'entra-id', reason: 'removed in the portal' },
      expiry.markRemovedManually,
    ],
    ['post', (id) => `/identity/${id}/access/re-evaluate`, undefined, reevaluation.reevaluate],
    [
      'post',
      (id) => `/identity/${id}/access/review-exclusions/${EXCLUSION}/lift`,
      undefined,
      lifts.lift,
    ],
    ['post', (id) => `/identity/${id}/consent`, { purpose: 'hr-processing' }, consent.grantConsent],
    ['delete', (id) => `/identity/${id}/consent/hr-processing`, undefined, consent.revokeConsent],
  ];

  const cases = routes.map(
    ([method, url, body, service]) =>
      [`${method.toUpperCase()} ${url(':id')}`, method, url, body, service] as const,
  );

  const send = (method: Method, url: string, body?: object) => {
    const call = request(app.getHttpServer())[method](url);
    return body ? call.send(body) : call;
  };

  it.each(cases)(
    '%s refuses a linked admin identity the caller may not change',
    async (_label, method, url, body, service) => {
      const res = await send(method, url(ADMIN), body);

      expect(res.status).toBe(403);
      expect(res.body.message).toBe(REFUSAL);
      expect(service).not.toHaveBeenCalled();
      expect(check.assertMayChange).toHaveBeenCalledWith(
        ADMIN,
        USER,
        expect.stringMatching(new RegExp(`^${method.toUpperCase()} /identity/`)),
      );
    },
  );

  it.each(cases)(
    '%s reaches the route for an identity the check lets through',
    async (_label, method, url, body, service) => {
      const res = await send(method, url(PERSON), body);

      expect(res.status).not.toBe(403);
      expect(service).toHaveBeenCalled();
    },
  );

  it('checks the identity a manual link merges into as well as the record', async () => {
    const intoAdmin = await send('post', `/identity/${PERSON}/link`, { targetIdentityId: ADMIN });
    expect(intoAdmin.status).toBe(403);
    expect(identityService.linkUncorrelatedToTargetFormatted).not.toHaveBeenCalled();

    const fromAdmin = await send('post', `/identity/${ADMIN}/link`, { targetIdentityId: PERSON });
    expect(fromAdmin.status).toBe(403);

    const plain = await send('post', `/identity/${PERSON}/link`, { targetIdentityId: PERSON });
    expect(plain.status).not.toBe(403);
    expect(identityService.linkUncorrelatedToTargetFormatted).toHaveBeenCalledTimes(1);
  });

  it("checks the incoming identity a conflict's Merge merges away", async () => {
    const url = `/identity/${CONFLICTED}/resolve-conflict`;
    const merge = await send('post', url, { action: 'merge' });
    expect(merge.status).toBe(403);
    expect(merge.body.message).toBe(REFUSAL);
    expect(identityService.resolveConflictFormatted).not.toHaveBeenCalled();

    // Split and Dismiss leave the incoming identity as it is: only :id is checked
    const dismiss = await send('post', url, { action: 'dismiss' });
    expect(dismiss.status).not.toBe(403);
    expect(identityService.resolveConflictFormatted).toHaveBeenCalledTimes(1);
  });

  it('checks the identity an orphan account is adopted into', async () => {
    const signal = (body: object) =>
      send('post', `/reconciliation/orphans/${EXCLUSION}/signal`, body);

    const intoAdmin = await signal({ action: 'ADOPT', identityId: ADMIN });
    expect(intoAdmin.status).toBe(403);
    expect(intoAdmin.body.message).toBe(REFUSAL);
    expect(orphanCleanup.signal).not.toHaveBeenCalled();

    const intoPerson = await signal({ action: 'ADOPT', identityId: PERSON });
    expect(intoPerson.status).not.toBe(403);
    expect(orphanCleanup.signal).toHaveBeenCalledTimes(1);
  });

  it('does not check reads', async () => {
    await request(app.getHttpServer()).get(`/identity/${ADMIN}/access/preview`);

    expect(reevaluation.preview).toHaveBeenCalled();
    expect(check.assertMayChange).not.toHaveBeenCalled();
  });
});
