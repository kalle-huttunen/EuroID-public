/**
 * GET /identity/:id/offboard-impact over HTTP, with the real controller, the real offboard-impact
 * handler on the real Nest event emitter, and the global AllExceptionsFilter from main.ts.
 * A failed access-request lookup must reach the client as an error, not as an empty preview.
 */
import { INestApplication } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { OffboardImpactEventHandler } from '@infrastructure/events/handlers/offboard-impact.handler';
import { AllExceptionsFilter } from '@shared/filters/all-exceptions.filter';
import { AccessRequestsService } from '../access-requests/access-requests.service';
import { DeadLetterService } from '../dead-letter/dead-letter.service';
import { AuditService } from '../audit/audit.service';
import { IdentityController } from './identity.controller';
import { IdentityService } from './identity.service';
import { IdentityEntitlementsService } from './identity-entitlements.service';
import { UserEventService } from './user-event.service';
import { AdminTierChangeCheckService } from './admin-tier-change-check.service';

const IDENTITY_ID = '507f1f77bcf86cd799439011';
// What IdentityService answers: findById the profile with _id, metadata and tenantId (no
// provisioning), getOffboardingTargets and getOffboardingLinkedAdmins the offboarding
// workflow's own discovery (its systems, and the linked admin accounts it offboards first)
const findById = jest.fn().mockResolvedValue({ _id: IDENTITY_ID, tenantId: 'tenant-a' });
const getOffboardingTargets = jest.fn().mockResolvedValue({
  noProvisioningState: false,
  targets: [{ targetSystem: 'entra-id', externalId: 'object-1', status: 'SYNCED' }],
});
const ADMIN_ID = '507f1f77bcf86cd799439012';
const getOffboardingLinkedAdmins = jest
  .fn()
  .mockResolvedValue([{ identityId: ADMIN_ID, adminTier: 'TIER_0' }]);

describe('GET /identity/:id/offboard-impact', () => {
  let app: INestApplication;
  const findActiveRequestsForIdentity = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot({ wildcard: true, delimiter: '.' })],
      controllers: [IdentityController],
      providers: [
        // ChecksAdminTier: an ordinary identity, the route as before
        { provide: AdminTierChangeCheckService, useValue: { assertMayChange: jest.fn() } },
        OffboardImpactEventHandler,
        {
          provide: DomainEventEmitterService,
          inject: [EventEmitter2],
          useFactory: (emitter: EventEmitter2) =>
            new DomainEventEmitterService(
              emitter,
              { capture: jest.fn() } as unknown as DeadLetterService,
              {} as never,
              { get: jest.fn().mockReturnValue('test') } as never,
            ),
        },
        {
          provide: IdentityService,
          useValue: { findById, getOffboardingTargets, getOffboardingLinkedAdmins },
        },
        { provide: AccessRequestsService, useValue: { findActiveRequestsForIdentity } },
        { provide: UserEventService, useValue: {} },
        { provide: AuditService, useValue: {} },
        { provide: IdentityEntitlementsService, useValue: {} },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalFilters(new AllExceptionsFilter(app.get(HttpAdapterHost)));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => findActiveRequestsForIdentity.mockReset());

  it('returns the affected systems, the linked admin accounts and the entitlements of active requests', async () => {
    findActiveRequestsForIdentity.mockResolvedValue([
      { requestId: 'AR-1', entitlements: [{ system: 'entra-id', entitlementName: 'Finance-RO' }] },
    ]);

    const res = await request(app.getHttpServer()).get(`/identity/${IDENTITY_ID}/offboard-impact`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      affectedSystems: ['entra-id'],
      linkedAdmins: [{ identityId: ADMIN_ID, adminTier: 'TIER_0' }],
      entitlements: [{ name: 'Finance-RO', system: 'entra-id', type: 'Group' }],
    });
    expect(findActiveRequestsForIdentity).toHaveBeenCalledWith(IDENTITY_ID);
  });

  it("asks the offboarding workflow's own discovery for the systems", async () => {
    findActiveRequestsForIdentity.mockResolvedValue([]);
    getOffboardingTargets.mockClear();

    const res = await request(app.getHttpServer()).get(`/identity/${IDENTITY_ID}/offboard-impact`);

    expect(res.status).toBe(200);
    expect(res.body.affectedSystems).toEqual(['entra-id']);
    expect(getOffboardingTargets).toHaveBeenCalledWith(IDENTITY_ID, 'tenant-a');
  });

  it('names the linked admin accounts the offboarding offboards first, also with no system on record', async () => {
    findActiveRequestsForIdentity.mockResolvedValue([]);
    getOffboardingLinkedAdmins.mockClear();
    getOffboardingTargets.mockResolvedValueOnce({ noProvisioningState: false, targets: [] });

    const res = await request(app.getHttpServer()).get(`/identity/${IDENTITY_ID}/offboard-impact`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      affectedSystems: [],
      linkedAdmins: [{ identityId: ADMIN_ID, adminTier: 'TIER_0' }],
      entitlements: [],
    });
    expect(getOffboardingLinkedAdmins).toHaveBeenCalledWith(IDENTITY_ID, 'tenant-a');
  });

  it('answers 500 when the access requests cannot be read, instead of an empty impact', async () => {
    findActiveRequestsForIdentity.mockRejectedValue(new Error('access request store down'));

    const res = await request(app.getHttpServer()).get(`/identity/${IDENTITY_ID}/offboard-impact`);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ statusCode: 500, message: 'Internal server error' });
  });
});
