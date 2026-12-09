/**
 * The activity options of the backfilled baseline check's account reads (readHeldAccess on each
 * connector queue). One read of a large Entra ID account pages through its memberships, roles and
 * licenses and resolves each display-named candidate, so it gets the time reconciliation gives
 * its read of one identity's accounts (detectUserDrift, 5 minutes); the retry stays the
 * connector queues' CONNECTOR_RETRY. Temporal's workflow API is mocked: only the options the
 * module passes to proxyActivities are read.
 */
const mockProxies: Array<{ taskQueue?: string; startToCloseTimeout?: string; retry?: unknown }> =
  [];

jest.mock('@temporalio/workflow', () => ({
  isCancellation: () => false,
  workflowInfo: () => ({ workflowId: 'wf' }),
  proxyActivities: jest.fn((options: (typeof mockProxies)[number]) => {
    mockProxies.push(options);
    return {};
  }),
}));

// Only this module's proxies: mover-access makes its own on the connector queues
jest.mock('./mover-access', () => ({ reasonOf: (err: unknown) => String(err) }));

import { QUEUE_NAMES } from '../infrastructure/temporal/task-queue.config';
import { CONNECTOR_RETRY } from '../infrastructure/config/retry-policies';
import './baseline-check';

describe('baseline-check activity options', () => {
  it('gives each account read 5 minutes and the connector retry, on all four connector queues', () => {
    const readers = mockProxies.filter((options) => options.taskQueue !== undefined);

    expect(readers.map((options) => options.taskQueue).sort()).toEqual(
      [QUEUE_NAMES['entra'], QUEUE_NAMES['ad'], QUEUE_NAMES['okta'], QUEUE_NAMES['scim']].sort(),
    );
    for (const options of readers) {
      expect(options).toEqual({
        taskQueue: options.taskQueue,
        startToCloseTimeout: '5 minutes',
        retry: CONNECTOR_RETRY,
      });
    }
  });
});
