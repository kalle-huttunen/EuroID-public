import {
  hasLinkedAdminWork,
  linkedAdminDelta,
  linkedAdminSteps,
  plannedAdminRemovals,
  type AdminOp,
} from './linked-admin-delta';
import type { MoverLinkedAdminTier } from '../types/mover';

const op = (
  target: string,
  targetId: string,
  adminTier?: string,
  type = 'group',
  action = 'add',
): AdminOp => ({
  type,
  action,
  target,
  targetId,
  sourcePolicy: 'Finance admins',
  ...(adminTier ? { adminTier } : {}),
});

const tier = (overrides: Partial<MoverLinkedAdminTier> = {}): MoverLinkedAdminTier => ({
  adminTier: 'TIER_1',
  adminIdentityId: 'admin-1',
  provisionedSystems: ['entra-id', 'ad'],
  toRemove: [],
  notGranted: [],
  justified: 0,
  ...overrides,
});

const removal = (target: string, targetId: string, type = 'group') => ({
  type,
  action: 'remove',
  target,
  targetId,
});

describe('linkedAdminDelta', () => {
  it('groups removals and newly justified entitlements by admin tier, in tier order', () => {
    const delta = linkedAdminDelta(
      [op('entra-id', 'role-ga', 'TIER_0', 'role'), op('ad', 'Server Admins', 'TIER_1')],
      [op('ad', 'Db Admins', 'TIER_1'), op('ad', 'Helpdesk Admins', 'TIER_2')],
    );

    expect(delta.map((t) => t.adminTier)).toEqual(['TIER_0', 'TIER_1', 'TIER_2']);
    expect(delta[0].toRemove.map((o) => o.targetId)).toEqual(['role-ga']);
    expect(delta[0].notGranted).toEqual([]);
    expect(delta[1].toRemove.map((o) => o.targetId)).toEqual(['Server Admins']);
    expect(delta[1].notGranted.map((o) => o.targetId)).toEqual(['Db Admins']);
    expect(delta[2].toRemove).toEqual([]);
    expect(delta[2].notGranted.map((o) => o.targetId)).toEqual(['Helpdesk Admins']);
    // History carries no params: only the entitlement and its policy
    expect(delta[0].toRemove[0]).toEqual({
      type: 'role',
      action: 'remove',
      target: 'entra-id',
      targetId: 'role-ga',
      sourcePolicy: 'Finance admins',
    });
  });

  it("every removal is one of the previous side's admin operations", () => {
    const previous = [
      op('entra-id', 'g-1', 'TIER_1'),
      op('ad', 'g-2', 'TIER_1'),
      op('entra-id', 'g-3', 'TIER_0'),
    ];
    const current = [op('entra-id', 'g-1', 'TIER_1'), op('okta', 'g-4', 'TIER_1')];

    const removals = linkedAdminDelta(previous, current).flatMap((t) => t.toRemove);

    expect(removals.map((o) => o.targetId).sort()).toEqual(['g-2', 'g-3']);
    for (const r of removals) {
      expect(
        previous.some(
          (p) => p.type === r.type && p.target === r.target && p.targetId === r.targetId,
        ),
      ).toBe(true);
    }
    // An explicit remove of the previous side is never turned into a removal
    expect(
      linkedAdminDelta([op('ad', 'g-x', 'TIER_1', 'group', 'remove')], []).flatMap(
        (t) => t.toRemove,
      ),
    ).toEqual([]);
  });

  it('an entitlement both sides justify is in neither list', () => {
    const both = op('entra-id', 'g-1', 'TIER_1');

    expect(linkedAdminDelta([both], [both])).toEqual([]);
  });

  it('counts what the current side justifies per tier, and 0 for a tier it no longer justifies', () => {
    const delta = linkedAdminDelta(
      [op('entra-id', 'role-ga', 'TIER_0', 'role'), op('ad', 'g-1')],
      [op('ad', 'g-1'), op('ad', 'g-2')],
    );

    expect(delta.map((t) => [t.adminTier, t.justified])).toEqual([
      ['TIER_0', 0],
      // An operation without a tier counts as TIER_1, as onboarding counts it
      ['TIER_1', 2],
    ]);
  });
});

describe('linkedAdminSteps', () => {
  it('plans a task per system the admin account is provisioned to, entra and entra-id being one system', () => {
    const steps = linkedAdminSteps(
      tier({
        provisionedSystems: ['entra-id', 'active-directory'],
        toRemove: [removal('entra-id', 'role-ga', 'role'), removal('ad', 'Server Admins')],
      }),
      ['entra', 'ad'],
    );

    expect(steps).toEqual([
      {
        system: 'entra',
        task: {
          connector: 'entra',
          operations: [{ type: 'role', action: 'remove', targetId: 'role-ga' }],
        },
        removed: ['role-ga'],
        reported: [],
      },
      {
        system: 'ad',
        task: {
          connector: 'ad',
          operations: [{ type: 'group', action: 'remove', targetId: 'Server Admins' }],
        },
        removed: ['Server Admins'],
        reported: [],
      },
    ]);
  });

  it('reports no account for a tier without an admin identity and for a system the admin account is not in', () => {
    const toRemove = [removal('entra-id', 'g-1'), removal('okta', 'g-2')];

    const withoutAdmin = linkedAdminSteps(
      tier({ adminIdentityId: undefined, provisionedSystems: [], toRemove }),
      ['entra', 'okta'],
    );
    expect(withoutAdmin.every((s) => s.task === undefined)).toBe(true);
    expect(withoutAdmin.flatMap((s) => s.reported)).toEqual([
      {
        system: 'entra',
        outcome: 'no-account',
        added: [],
        removed: ['g-1'],
        reason: 'The person has no live TIER_1 admin account.',
      },
      {
        system: 'okta',
        outcome: 'no-account',
        added: [],
        removed: ['g-2'],
        reason: 'The person has no live TIER_1 admin account.',
      },
    ]);

    const notInOkta = linkedAdminSteps(tier({ provisionedSystems: ['entra'], toRemove }), [
      'entra',
      'okta',
    ]);
    expect(notInOkta.find((s) => s.system === 'entra')?.task?.connector).toBe('entra');
    const okta = notInOkta.find((s) => s.system === 'okta');
    expect(okta?.task).toBeUndefined();
    expect(okta?.reported).toEqual([
      {
        system: 'okta',
        outcome: 'no-account',
        added: [],
        removed: ['g-2'],
        reason: 'The admin account is not provisioned to this system.',
      },
    ]);
  });

  it('reports a removal no connector applies, and one in a system that is no longer on the canvas, as not supported', () => {
    const steps = linkedAdminSteps(
      tier({
        provisionedSystems: ['ad', 'okta', 'servicenow'],
        toRemove: [
          removal('ad', 'Server Admins'),
          removal('ad', 'admin-attr', 'attribute'),
          removal('okta', 'g-okta'),
          removal('servicenow', 'itil-admin', 'role'),
        ],
      }),
      ['ad'],
    );

    const ad = steps.find((s) => s.system === 'ad');
    expect(ad?.task?.operations).toEqual([
      { type: 'group', action: 'remove', targetId: 'Server Admins' },
    ]);
    expect(ad?.reported).toEqual([
      {
        system: 'ad',
        outcome: 'not-supported',
        added: [],
        removed: ['admin-attr'],
        reason:
          'The mover removes groups, directory roles and licenses in Entra ID and groups in ' +
          'Active Directory, Okta and SCIM, nothing else.',
      },
    ]);
    const offCanvas =
      'This system is not an active target on the canvas, so EuroID cannot change the account there.';
    expect(steps.filter((s) => s.system !== 'ad')).toEqual([
      {
        system: 'okta',
        removed: [],
        reported: [
          {
            system: 'okta',
            outcome: 'not-supported',
            added: [],
            removed: ['g-okta'],
            reason: offCanvas,
          },
        ],
      },
      {
        system: 'servicenow',
        removed: [],
        reported: [
          {
            system: 'servicenow',
            outcome: 'not-supported',
            added: [],
            removed: ['itil-admin'],
            reason: offCanvas,
          },
        ],
      },
    ]);
  });

  // D8: no admin identity of the tier is a planned no-account (timeline only), also for an
  // entitlement no connector removes; a not-supported result would say access may still be there
  it('reports every removal of a tier without an admin identity as no account, also one no connector applies, and counts none as removed', () => {
    const toRemove = [
      removal('ad', 'Server Admins'),
      removal('ad', 'admin-attr', 'attribute'),
      removal('servicenow', 'itil-admin', 'role'),
    ];
    const noAdmin = tier({ adminIdentityId: undefined, provisionedSystems: [], toRemove });

    const steps = linkedAdminSteps(noAdmin, ['ad', 'servicenow']);

    const reason = 'The person has no live TIER_1 admin account.';
    expect(steps).toEqual([
      {
        system: 'ad',
        removed: [],
        reported: [
          {
            system: 'ad',
            outcome: 'no-account',
            added: [],
            removed: ['Server Admins', 'admin-attr'],
            reason,
          },
        ],
      },
      {
        system: 'servicenow',
        removed: [],
        reported: [
          {
            system: 'servicenow',
            outcome: 'no-account',
            added: [],
            removed: ['itil-admin'],
            reason,
          },
        ],
      },
    ]);
    expect(plannedAdminRemovals({ tiers: [noAdmin] })).toBe(0);
    expect(
      plannedAdminRemovals({ tiers: [noAdmin, tier({ toRemove: [removal('ad', 'a')] })] }),
    ).toBe(1);
  });

  it('plans nothing for a tier that only has newly justified entitlements', () => {
    const onlyNew = tier({ notGranted: [op('ad', 'Db Admins', 'TIER_1')], justified: 1 });

    expect(linkedAdminSteps(onlyNew, ['entra', 'ad'])).toEqual([]);
    expect(plannedAdminRemovals({ tiers: [onlyNew] })).toBe(0);
    expect(hasLinkedAdminWork({ tiers: [onlyNew] })).toBe(true);
    expect(hasLinkedAdminWork({ tiers: [] })).toBe(false);
    expect(
      plannedAdminRemovals({
        tiers: [onlyNew, tier({ toRemove: [removal('ad', 'a'), removal('entra', 'b')] })],
      }),
    ).toBe(2);
  });
});
