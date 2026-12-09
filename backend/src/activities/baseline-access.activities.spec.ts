/**
 * readHeldAccess and removeHeldAccess, the connector-queue activities of the backfilled baseline
 * check: the identity read by id in the task's tenant, failures classified for Temporal and masked
 * before they reach workflow history, a removal in Entra ID through the entitlement-only path,
 * no operation other than a removal, and both registered on each mover connector's queue only.
 */
import { HttpStatus } from '@nestjs/common';
import { ApplicationFailure } from '@temporalio/common';
import { requestContext } from '@infrastructure/middleware/correlation.middleware';
import { QUEUE_NAMES } from '@infrastructure/temporal/task-queue.config';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import type { HeldAccessTask } from '@shared/types/baseline-check';
import type { MoverAccessTask } from '@shared/types/mover';
import type { IdentityService } from '../modules/identity/identity.service';
import type { MoverHeldAccessService } from '../modules/mover/mover-held-access.service';
import type { MoverTargetAccessService } from '../modules/mover/mover-target-access.service';
import type { EntraEntitlementChanges } from './entra-entitlement-changes';
import {
  BaselineAccessActivities,
  baselineAccessQueueActivities,
} from './baseline-access.activities';
import { DEPROVISION_REJECTED } from './deprovision-failure';

const TENANT = 'tenant-a';
const READ: HeldAccessTask = {
  identityId: 'id-1',
  connector: 'okta',
  candidates: [{ type: 'group', targetId: '00g-sales', sourcePolicy: 'Sales' }],
};
const REMOVE_OKTA: MoverAccessTask = {
  identityId: 'id-1',
  connector: 'okta',
  operations: [{ type: 'group', action: 'remove', targetId: '00g-sales' }],
};
const REMOVE_ENTRA: MoverAccessTask = {
  identityId: 'id-1',
  connector: 'entra',
  operations: [
    { type: 'group', action: 'remove', targetId: '11111111-1111-1111-1111-111111111111' },
    { type: 'license', action: 'remove', targetId: 'ENTERPRISEPACK' },
  ],
};

function setup() {
  const tenants: string[] = [];
  const identityDoc = { _id: 'id-1', profile: { email: 'ada@acme.test' } };
  const identityService = {
    findIdentityById: jest.fn(async () => {
      tenants.push(requestContext.getStore()?.tenantId ?? '');
      return identityDoc as unknown;
    }),
  };
  const reader = {
    held: jest.fn(async () => ({
      held: [{ type: 'group', targetId: '00g-sales', nativeId: '00g-sales', name: 'Sales' }],
      unreadable: [],
    })),
  };
  const targets = { apply: jest.fn(async () => ({ changed: 1, unchanged: 0 })) };
  const entraChanges = {
    change: jest.fn(async () => ({
      status: 'changed',
      operations: [
        { type: 'group', action: 'remove', targetId: 'g', outcome: 'applied' },
        { type: 'license', action: 'remove', targetId: 'l', outcome: 'unchanged' },
      ],
    })),
  };
  const activities = new BaselineAccessActivities(
    identityService as unknown as IdentityService,
    reader as unknown as MoverHeldAccessService,
    targets as unknown as MoverTargetAccessService,
    entraChanges as unknown as EntraEntitlementChanges,
  );
  return { activities, identityService, reader, targets, entraChanges, tenants, identityDoc };
}

const failureOf = (promise: Promise<unknown>) =>
  promise.catch((e: unknown) => e) as Promise<ApplicationFailure>;

describe('BaselineAccessActivities.readHeldAccess', () => {
  it("reads the identity by id in the task's tenant and asks the reader about the candidates", async () => {
    const { activities, identityService, reader, tenants, identityDoc } = setup();

    await expect(activities.readHeldAccess(READ, TENANT, 'wf-1')).resolves.toEqual({
      held: [{ type: 'group', targetId: '00g-sales', nativeId: '00g-sales', name: 'Sales' }],
      unreadable: [],
    });

    expect(identityService.findIdentityById).toHaveBeenCalledWith('id-1');
    expect(tenants).toEqual([TENANT]);
    expect(reader.held).toHaveBeenCalledWith('okta', identityDoc, READ.candidates, TENANT);
  });

  it('fails at once when the identity no longer exists', async () => {
    const { activities, identityService, reader } = setup();
    identityService.findIdentityById.mockResolvedValue(null);

    const error = await failureOf(activities.readHeldAccess(READ, TENANT));

    expect(error).toBeInstanceOf(ApplicationFailure);
    expect(error.nonRetryable).toBe(true);
    expect(reader.held).not.toHaveBeenCalled();
  });

  it('fails a client error at once with the email masked', async () => {
    const { activities, reader } = setup();
    reader.held.mockRejectedValue(
      new ConnectorException('No Okta user ada@acme.test', HttpStatus.UNPROCESSABLE_ENTITY),
    );

    const error = await failureOf(activities.readHeldAccess(READ, TENANT));

    expect(error).toBeInstanceOf(ApplicationFailure);
    expect(error.nonRetryable).toBe(true);
    expect(error.type).toBe(DEPROVISION_REJECTED);
    expect(error.message).toBe('okta: No Okta user a•••@acme.test (HTTP 422)');
  });

  it('lets a server error be retried', async () => {
    const { activities, reader } = setup();
    reader.held.mockRejectedValue(new Error('socket hang up talking about ada@acme.test'));

    const error = (await failureOf(activities.readHeldAccess(READ, TENANT))) as unknown as Error;

    expect(error).not.toBeInstanceOf(ApplicationFailure);
    expect(error.message).toBe('okta: socket hang up talking about a•••@acme.test');
  });

  it('refuses to run without a tenant', async () => {
    const { activities, identityService } = setup();
    await expect(activities.readHeldAccess(READ, '')).rejects.toThrow('tenantId is required');
    expect(identityService.findIdentityById).not.toHaveBeenCalled();
  });
});

describe('BaselineAccessActivities.removeHeldAccess', () => {
  it("removes in Entra ID through the entitlement-only path and never through the mover's provisioning path", async () => {
    const { activities, targets, entraChanges, tenants } = setup();
    entraChanges.change.mockImplementation(async () => {
      tenants.push(requestContext.getStore()?.tenantId ?? '');
      return {
        status: 'changed',
        operations: [
          { type: 'group', action: 'remove', targetId: 'g', outcome: 'applied' },
          { type: 'license', action: 'remove', targetId: 'l', outcome: 'unchanged' },
        ],
      };
    });

    await expect(activities.removeHeldAccess(REMOVE_ENTRA, TENANT, 'wf-r')).resolves.toEqual({
      changed: 1,
      unchanged: 1,
    });

    expect(entraChanges.change).toHaveBeenCalledWith('id-1', REMOVE_ENTRA.operations);
    expect(tenants).toEqual([TENANT]);
    expect(targets.apply).not.toHaveBeenCalled();
  });

  it('removes in AD, Okta and SCIM through the mover applier', async () => {
    const { activities, targets, entraChanges, identityDoc } = setup();

    await expect(activities.removeHeldAccess(REMOVE_OKTA, TENANT, 'wf-r')).resolves.toEqual({
      changed: 1,
      unchanged: 0,
    });

    expect(targets.apply).toHaveBeenCalledWith(
      'okta',
      identityDoc,
      REMOVE_OKTA.operations,
      TENANT,
      'wf-r',
    );
    expect(entraChanges.change).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'refused', reason: 'entra: Insufficient privileges (HTTP 403)' }, 'Insufficient'],
    [{ status: 'no-account', recorded: true }, 'Entra ID account'],
    [{ status: 'no-account', recorded: false }, 'Entra ID account'],
  ])('a refused change and a missing account fail without retry (%o)', async (outcome, text) => {
    const { activities, entraChanges } = setup();
    entraChanges.change.mockResolvedValue(outcome as never);

    const error = await failureOf(activities.removeHeldAccess(REMOVE_ENTRA, TENANT));

    expect(error).toBeInstanceOf(ApplicationFailure);
    expect(error.nonRetryable).toBe(true);
    expect(error.type).toBe(DEPROVISION_REJECTED);
    expect(error.message).toContain(text);
  });

  it('a removal Okta refuses fails the task without retry and names the group', async () => {
    const { activities, targets } = setup();
    targets.apply.mockRejectedValue(
      new ConnectorException(
        'Okta refused to remove the membership of group 00g-sales: only OKTA_GROUP members',
        HttpStatus.UNPROCESSABLE_ENTITY,
      ),
    );

    const error = await failureOf(activities.removeHeldAccess(REMOVE_OKTA, TENANT));

    expect(error).toBeInstanceOf(ApplicationFailure);
    expect(error.nonRetryable).toBe(true);
    expect(error.message).toContain('00g-sales');
  });

  it('refuses a task that holds an add', async () => {
    const { activities, targets, entraChanges } = setup();
    const task: MoverAccessTask = {
      ...REMOVE_ENTRA,
      operations: [...REMOVE_ENTRA.operations, { type: 'group', action: 'add', targetId: 'g2' }],
    };

    const error = await failureOf(activities.removeHeldAccess(task, TENANT));

    expect(error).toBeInstanceOf(ApplicationFailure);
    expect(error.nonRetryable).toBe(true);
    expect(entraChanges.change).not.toHaveBeenCalled();
    expect(targets.apply).not.toHaveBeenCalled();
  });

  it('fails at once when the identity no longer exists', async () => {
    const { activities, identityService, targets } = setup();
    identityService.findIdentityById.mockResolvedValue(null);

    const error = await failureOf(activities.removeHeldAccess(REMOVE_OKTA, TENANT));

    expect(error.nonRetryable).toBe(true);
    expect(targets.apply).not.toHaveBeenCalled();
  });
});

describe('baselineAccessQueueActivities', () => {
  it('registers readHeldAccess and removeHeldAccess on the Entra ID, AD, Okta and SCIM queues only', () => {
    const { activities } = setup();
    const byQueue = baselineAccessQueueActivities(activities);

    expect(Object.keys(byQueue).sort()).toEqual(
      [QUEUE_NAMES['entra'], QUEUE_NAMES['ad'], QUEUE_NAMES['okta'], QUEUE_NAMES['scim']].sort(),
    );
    for (const onQueue of Object.values(byQueue)) {
      expect(Object.keys(onQueue).sort()).toEqual(['readHeldAccess', 'removeHeldAccess']);
    }
  });
});
