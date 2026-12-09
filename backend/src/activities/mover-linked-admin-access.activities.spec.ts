/**
 * removeLinkedAdminAccess: the removal in the task's tenant through LinkedAdminAccessService,
 * failures classified for Temporal and masked before they reach workflow history, an account
 * the target says is gone answered as it is, and the activity registered on each mover
 * connector's own queue.
 */
import { HttpStatus } from '@nestjs/common';
import { ApplicationFailure } from '@temporalio/common';
import { requestContext } from '@infrastructure/middleware/correlation.middleware';
import { QUEUE_NAMES } from '@infrastructure/temporal/task-queue.config';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import type { MoverAdminAccessTask } from '@shared/types/mover';
import type { LinkedAdminAccessService } from '../modules/mover/linked-admin-access.service';
import {
  MoverLinkedAdminAccessActivities,
  moverLinkedAdminAccessQueueActivities,
} from './mover-linked-admin-access.activities';
import { DEPROVISION_REJECTED } from './deprovision-failure';

const TENANT = 'tenant-a';
const TASK: MoverAdminAccessTask = {
  identityId: 'id-1',
  adminIdentityId: 'admin-1',
  connector: 'okta',
  operations: [{ type: 'group', action: 'remove', targetId: '00g-admins' }],
};

function setup() {
  const tenants: string[] = [];
  const access = {
    remove: jest.fn(async () => {
      tenants.push(requestContext.getStore()?.tenantId ?? '');
      return { changed: 1, unchanged: 0 } as Record<string, unknown>;
    }),
  };
  const activities = new MoverLinkedAdminAccessActivities(
    access as unknown as LinkedAdminAccessService,
  );
  return { activities, access, tenants };
}

describe('MoverLinkedAdminAccessActivities.removeLinkedAdminAccess', () => {
  it("removes in the task's tenant through the service", async () => {
    const { activities, access, tenants } = setup();

    await expect(activities.removeLinkedAdminAccess(TASK, TENANT, 'wf-1')).resolves.toEqual({
      changed: 1,
      unchanged: 0,
    });
    expect(access.remove).toHaveBeenCalledWith(TASK, TENANT, 'wf-1');
    expect(tenants).toEqual([TENANT]);
  });

  it('fails a client error at once with the email masked', async () => {
    const { activities, access } = setup();
    access.remove.mockRejectedValue(
      new ConnectorException('No Okta user adm-ada@acme.test', HttpStatus.UNPROCESSABLE_ENTITY),
    );

    const error = (await activities
      .removeLinkedAdminAccess(TASK, TENANT)
      .catch((e: unknown) => e)) as ApplicationFailure;

    expect(error).toBeInstanceOf(ApplicationFailure);
    expect(error.nonRetryable).toBe(true);
    expect(error.type).toBe(DEPROVISION_REJECTED);
    expect(error.message).toBe('okta: No Okta user a•••@acme.test (HTTP 422)');
  });

  it('lets a server error be retried', async () => {
    const { activities, access } = setup();
    access.remove.mockRejectedValue(new Error('socket hang up talking about adm-ada@acme.test'));

    const error = (await activities
      .removeLinkedAdminAccess(TASK, TENANT)
      .catch((e: unknown) => e)) as Error;

    expect(error).not.toBeInstanceOf(ApplicationFailure);
    expect(error.message).toBe('okta: socket hang up talking about a•••@acme.test');
    expect(error.stack).not.toContain('adm-ada@acme.test');
  });

  it('returns an answer that says the account is gone as it is, without a failure', async () => {
    const { activities, access } = setup();
    const gone = { changed: 0, unchanged: 0, accountGone: 'Okta answers that no account exists' };
    access.remove.mockResolvedValue(gone);

    await expect(activities.removeLinkedAdminAccess(TASK, TENANT)).resolves.toEqual(gone);
  });

  it('refuses to run without a tenant', async () => {
    const { activities, access } = setup();
    await expect(activities.removeLinkedAdminAccess(TASK, '')).rejects.toThrow(
      'tenantId is required',
    );
    expect(access.remove).not.toHaveBeenCalled();
  });
});

describe('moverLinkedAdminAccessQueueActivities', () => {
  it('registers removeLinkedAdminAccess on the Entra ID, AD, Okta and SCIM queues only', () => {
    const { activities } = setup();
    const byQueue = moverLinkedAdminAccessQueueActivities(activities);

    expect(Object.keys(byQueue).sort()).toEqual(
      [QUEUE_NAMES['entra'], QUEUE_NAMES['ad'], QUEUE_NAMES['okta'], QUEUE_NAMES['scim']].sort(),
    );
    for (const onQueue of Object.values(byQueue)) {
      expect(Object.keys(onQueue)).toEqual(['removeLinkedAdminAccess']);
    }
  });
});
