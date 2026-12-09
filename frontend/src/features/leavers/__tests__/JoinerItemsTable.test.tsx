/**
 * A member's outcome in an HR joiner batch. Review finding 4 (2026-12-01): the approver's role
 * goes with each member's onboarding run, which leaves out an admin account tier the role may not
 * create. The member's row says so, with the reason its run put on the timeline.
 */
import { describe, it, expect } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { JoinerItemsTable } from '../JoinerItemsTable';
import type { IJoinerBatchItem } from '../../../interfaces';

const reason =
  'TIER_0: TIER_0 admin account not created: the onboarding run was started by a person whose ' +
  'roles may not create it. TIER_0 admin account creation requires the super-admin role.';

const items: IJoinerBatchItem[] = [
  {
    joinerEventId: 'je-1',
    identityId: 'id-1',
    displayName: 'Ada Lovelace',
    status: 'started',
    workflowId: 'w-1',
    adminAccountsNotProvisioned: reason,
  },
  {
    joinerEventId: 'je-2',
    identityId: 'id-2',
    displayName: 'Grace Hopper',
    status: 'started',
    workflowId: 'w-2',
  },
];

describe('JoinerItemsTable', () => {
  it('marks a started member whose run left an admin account out, with the reason', async () => {
    const user = userEvent.setup();
    renderWithProviders(<JoinerItemsTable items={items} />);

    const tags = await screen.findAllByText('Admin account not provisioned');
    expect(tags).toHaveLength(1);
    await user.hover(tags[0]);
    expect(await screen.findByText(reason)).toBeInTheDocument();
  });
});
