import { ForbiddenException } from '@nestjs/common';
import { OnboardingEventHandler } from './onboarding.handler';
import { DomainEventType } from '../event-types';
import type { DomainEvent } from '../domain-event.interface';
import type { IdentityCreatedPayload, IdentityUpdatedPayload } from '../event-payloads';
import type { IdentityService } from '../../../modules/identity/identity.service';
import type { OnboardingService } from '../../../modules/onboarding/onboarding.service';
import { requestContext } from '../../middleware/correlation.middleware';

function created(payload: Partial<IdentityCreatedPayload>): DomainEvent<IdentityCreatedPayload> {
  return {
    eventId: 'e1',
    type: DomainEventType.IDENTITY_CREATED,
    aggregateId: 'id-1',
    timestamp: new Date().toISOString(),
    payload: { identityId: 'id-1', sourceSystem: 'manual-ui', status: 'ACTIVE', ...payload },
    metadata: { correlationId: 'c', depth: 0, emittedBy: 'test', actor: 'admin', tenantId: 't-a' },
  } as DomainEvent<IdentityCreatedPayload>;
}

/** joiner_events (read only): no identity is an open HR joiner. */
const noOpenJoiner = {
  exists: () => ({ exec: async () => null }),
} as unknown as ConstructorParameters<typeof OnboardingEventHandler>[2];

describe('OnboardingEventHandler: identity.created (POST /identity?triggerWorkflow=true)', () => {
  const tenants: string[] = [];
  const findIdentityById = jest.fn(async () => {
    tenants.push(requestContext.getStore()?.tenantId ?? '');
    return { profile: { email: 'ada@example.com' } };
  });
  const triggerOnboarding = jest.fn().mockResolvedValue('wf-1');
  const handler = new OnboardingEventHandler(
    { findIdentityById } as unknown as IdentityService,
    { triggerOnboarding } as unknown as OnboardingService,
    noOpenJoiner,
  );

  beforeEach(() => {
    findIdentityById.mockClear();
    triggerOnboarding.mockClear();
    tenants.length = 0;
  });

  it('starts onboarding with the email it reads from the identity (the event carries none)', async () => {
    await handler.handleIdentityCreated(created({ triggerWorkflow: true }));

    expect(findIdentityById).toHaveBeenCalledWith('id-1');
    expect(tenants).toEqual(['t-a']);
    expect(triggerOnboarding).toHaveBeenCalledWith(
      { identityId: 'id-1', email: 'ada@example.com' },
      expect.objectContaining({ system: expect.any(String) }),
    );
  });

  it('starts nothing without triggerWorkflow (an HR sync onboards its joiners itself)', async () => {
    await handler.handleIdentityCreated(created({ sourceSystem: 'csv-hr' }));

    expect(findIdentityById).not.toHaveBeenCalled();
    expect(triggerOnboarding).not.toHaveBeenCalled();
  });

  it('starts nothing for an identity without an email', async () => {
    findIdentityById.mockResolvedValueOnce({ profile: {} } as never);

    await handler.handleIdentityCreated(created({ triggerWorkflow: true }));

    expect(triggerOnboarding).not.toHaveBeenCalled();
  });
});

function updated(): DomainEvent<IdentityUpdatedPayload> {
  return {
    eventId: 'e2',
    type: DomainEventType.IDENTITY_UPDATED,
    aggregateId: 'id-1',
    timestamp: new Date().toISOString(),
    payload: {
      identityId: 'id-1',
      changedFields: ['departmentName'],
      source: 'manual',
      previousAttributes: { departmentName: 'Sales' },
    },
    metadata: { correlationId: 'c', depth: 0, emittedBy: 'test', actor: 'admin', tenantId: 't-a' },
  } as DomainEvent<IdentityUpdatedPayload>;
}

/**
 * An edit of a trigger attribute of an identity not provisioned yet starts onboarding, unless the
 * identity is an HR joiner the joiner flow still owns (an open joiner event: its start date is
 * ahead, or it waits in a mass-joiner batch). Starting it here skipped those joiner rules.
 */
describe('OnboardingEventHandler: identity.updated of an identity not provisioned yet', () => {
  const findIdentityById = jest.fn(async () => ({ profile: { email: 'ada@example.com' } }));
  const triggerOnboarding = jest.fn().mockResolvedValue('wf-1');
  const openJoiners = jest.fn();
  const handler = new OnboardingEventHandler(
    { findIdentityById } as unknown as IdentityService,
    { triggerOnboarding } as unknown as OnboardingService,
    {
      exists: (filter: unknown) => ({ exec: async () => openJoiners(filter) }),
    } as unknown as ConstructorParameters<typeof OnboardingEventHandler>[2],
  );

  beforeEach(() => {
    triggerOnboarding.mockClear();
    openJoiners.mockReset().mockReturnValue(null);
  });

  it('starts onboarding for an identity that is no open HR joiner', async () => {
    await handler.handleIdentityUpdated(updated());

    expect(openJoiners).toHaveBeenCalledWith({ tenantId: 't-a', identityId: 'id-1', open: true });
    expect(triggerOnboarding).toHaveBeenCalledWith(
      { identityId: 'id-1', email: 'ada@example.com' },
      expect.objectContaining({ system: expect.any(String) }),
    );
  });

  // PATCH /identity/:id and the controls carry the editor's roles: the run this edit starts is
  // checked against them (OnboardingTierCheckService), audited and not started when refused
  it("passes the editor's roles and the event's actor on to onboarding's tier check", async () => {
    const event = updated();
    event.payload.requesterRoles = ['operator'];

    await handler.handleIdentityUpdated(event);

    expect(triggerOnboarding).toHaveBeenCalledWith(
      { identityId: 'id-1', email: 'ada@example.com' },
      { person: { actor: 'admin', roles: ['operator'] }, checkAtStart: true },
    );
  });

  it('leaves an open HR joiner to the joiner flow', async () => {
    openJoiners.mockReturnValue({ _id: 'joiner-1' });

    await handler.handleIdentityUpdated(updated());

    expect(triggerOnboarding).not.toHaveBeenCalled();
  });
});

function correlated(payload: Record<string, unknown>): DomainEvent<Record<string, unknown>> {
  return {
    eventId: 'e3',
    type: DomainEventType.IDENTITY_CORRELATED,
    aggregateId: 'id-1',
    timestamp: new Date().toISOString(),
    payload: {
      correlationRule: 'manual-link',
      matchedBy: 'manual-link',
      confidence: 1,
      existingIdentityId: 'id-1',
      incomingIdentityId: 'id-2',
      ...payload,
    },
    metadata: {
      correlationId: 'c',
      depth: 0,
      emittedBy: 'test',
      actor: 'op@corp.example',
      tenantId: 't-a',
    },
  } as DomainEvent<Record<string, unknown>>;
}

/**
 * POST /identity/:id/link (operator) starts the onboarding of the person the record was linked
 * to. The link carries the operator's roles: the run starts only when they may create every admin
 * tier it would, and the route's answer says why it did not (review finding 1, 2026-12-01).
 */
describe('OnboardingEventHandler: identity.correlated of a manual link', () => {
  const findIdentityById = jest.fn(async () => ({ profile: { email: 'ada@example.com' } }));
  const triggerOnboarding = jest.fn();
  const handler = new OnboardingEventHandler(
    { findIdentityById } as unknown as IdentityService,
    { triggerOnboarding } as unknown as OnboardingService,
    noOpenJoiner,
  );

  beforeEach(() => {
    triggerOnboarding.mockReset().mockResolvedValue('wf-1');
  });

  it("checks the run against the operator's roles and answers the started run", async () => {
    const answer = await handler.handleIdentityCorrelated(
      correlated({ requesterRoles: ['operator'] }) as never,
    );

    expect(triggerOnboarding).toHaveBeenCalledWith(
      { identityId: 'id-1', email: 'ada@example.com' },
      { person: { actor: 'op@corp.example', roles: ['operator'] }, checkAtStart: true },
    );
    expect(answer).toBe('wf-1');
  });

  it('answers the refusal with its message, so the link route can report it', async () => {
    const message =
      'Onboarding not started: the policies give this person a TIER_0 admin account, and ' +
      'TIER_0 admin account creation requires the super-admin role. Ask a user with that ' +
      'role to provision this person.';
    triggerOnboarding.mockRejectedValue(new ForbiddenException(message));

    const answer = await handler.handleIdentityCorrelated(
      correlated({ requesterRoles: ['operator'] }) as never,
    );

    expect(answer).toEqual({ onboardingRefused: true, message });
  });

  it('starts a link stored before the link carried roles as before', async () => {
    await handler.handleIdentityCorrelated(correlated({}) as never);

    expect(triggerOnboarding).toHaveBeenCalledWith(
      { identityId: 'id-1', email: 'ada@example.com' },
      { system: 'a manual link stored before the link carried roles' },
    );
  });

  it('starts nothing for a correlation that is no manual link', async () => {
    const answer = await handler.handleIdentityCorrelated(
      correlated({ correlationRule: 'email', matchedBy: 'email' }) as never,
    );

    expect(triggerOnboarding).not.toHaveBeenCalled();
    expect(answer).toBeUndefined();
  });
});
