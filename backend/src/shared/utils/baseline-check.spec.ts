import {
  candidatesFor,
  checkStatus,
  openFindings,
  removalsToApply,
  sameEntitlementId,
  unjustifiedGrants,
  withoutGrantedFindings,
  withoutJustifiedFindings,
} from './baseline-check';
import type { BaselineFinding, BaselineSystemPlan } from '../types/baseline-check';

const op = (target: string, targetId: string, sourcePolicy = 'P', type = 'group') => ({
  type,
  action: 'add',
  target,
  targetId,
  sourcePolicy,
});

const finding = (over: Partial<BaselineFinding> = {}): BaselineFinding => ({
  system: 'entra',
  connector: 'entra',
  type: 'group',
  targetId: 'Sales Team',
  nativeId: '11111111-1111-1111-1111-111111111111',
  name: 'Sales Team',
  sourcePolicy: 'Sales',
  ...over,
});

describe('baseline check rules', () => {
  it('every unjustified grant is one of the grantable operations', () => {
    const grantable = [op('entra-id', 'g-sales', 'Sales'), op('entra-id', 'g-eng', 'Eng')];
    const justified = [op('entra-id', 'g-eng', 'Eng'), op('entra-id', 'g-other', 'Other')];

    const unjustified = unjustifiedGrants(grantable, justified);

    expect(unjustified.map((o) => o.targetId)).toEqual(['g-sales']);
    for (const u of unjustified) {
      expect(
        grantable.some(
          (g) => g.type === u.type && g.target === u.target && g.targetId === u.targetId,
        ),
      ).toBe(true);
    }
  });

  it("an entitlement the profile's policies grant is never a candidate", () => {
    const grantable = [op('entra-id', 'g-sales'), op('entra-id', 'g-eng')];
    const justified = [op('entra-id', 'g-eng')];

    const { candidates } = candidatesFor(
      unjustifiedGrants(grantable, justified),
      justified,
      'entra',
    );

    expect(candidates.map((c) => c.targetId)).toEqual(['g-sales']);
  });

  it("candidatesFor keeps the kinds the system's connector changes and drops the rest", () => {
    const unjustified = [
      op('ad', 'CN=Sales,DC=x', 'Sales'),
      op('ad', 'E5', 'Lic', 'license'),
      op('github', 'team-1', 'Gh'),
      op('all', 'shared', 'All'),
      op('entra-id', 'E5', 'Lic', 'license'),
    ];

    const ad = candidatesFor(unjustified, [], 'active-directory');
    expect(ad.connector).toBe('ad');
    expect(ad.candidates).toEqual([
      { type: 'group', targetId: 'CN=Sales,DC=x', sourcePolicy: 'Sales' },
      { type: 'group', targetId: 'shared', sourcePolicy: 'All' },
    ]);

    const entra = candidatesFor(unjustified, [], 'entra');
    expect(entra.candidates).toEqual([
      { type: 'group', targetId: 'shared', sourcePolicy: 'All' },
      { type: 'license', targetId: 'E5', sourcePolicy: 'Lic' },
    ]);

    for (const system of ['okta', 'scim']) {
      expect(candidatesFor(unjustified, [], system).candidates.map((c) => c.targetId)).toEqual([
        'shared',
      ]);
    }

    expect(candidatesFor(unjustified, [], 'github')).toEqual({
      connector: null,
      candidates: [],
      justified: [],
    });
  });

  it('a group one policy justifies for entra-id and another grants for all is no candidate', () => {
    const grantable = [op('entra-id', 'g-shared', 'Dept'), op('all', 'g-shared', 'Everyone')];
    const justified = [op('entra-id', 'g-shared', 'Dept')];

    const unjustified = unjustifiedGrants(grantable, justified);
    expect(unjustified).toHaveLength(1);

    const plan = candidatesFor(unjustified, justified, 'entra');
    expect(plan.candidates).toEqual([]);
    expect(plan.justified).toEqual([{ type: 'group', targetId: 'g-shared', sourcePolicy: 'Dept' }]);

    const otherCase = candidatesFor(
      unjustifiedGrants(
        [op('entra-id', 'Sales Team'), op('all', 'sales team')],
        [op('entra-id', 'Sales Team')],
      ),
      [op('entra-id', 'Sales Team')],
      'entra',
    );
    expect(otherCase.candidates).toEqual([]);
  });

  it('a finding whose native id or display name a justified operation names is dropped', () => {
    const systems: BaselineSystemPlan[] = [
      {
        system: 'entra',
        connector: 'entra',
        candidates: [{ type: 'group', targetId: '11111111-1111-1111-1111-111111111111' }],
        justified: [{ type: 'group', targetId: 'sales team' }],
      },
    ];
    const byName = finding({ targetId: '11111111-1111-1111-1111-111111111111' });
    const byId = finding({
      targetId: 'Old',
      nativeId: '22222222-2222-2222-2222-222222222222',
      name: 'Old',
    });
    const roleWithSameName = finding({
      type: 'role',
      targetId: 'r',
      nativeId: 'r',
      name: 'Sales Team',
    });
    const kept = finding({
      targetId: 'Other',
      nativeId: '33333333-3333-3333-3333-333333333333',
      name: 'Other',
    });
    systems[0].justified.push({ type: 'group', targetId: '22222222-2222-2222-2222-222222222222' });

    expect(withoutJustifiedFindings([byName, byId, roleWithSameName, kept], systems)).toEqual([
      roleWithSameName,
      kept,
    ]);
  });

  it('a finding an active access request grants by its native id is dropped, also when the policy names the group by display name', () => {
    const requested = finding({ targetId: 'Sales Team' });
    const other = finding({
      targetId: 'Eng',
      nativeId: '44444444-4444-4444-4444-444444444444',
      name: 'Eng',
    });
    const inOkta = finding({ system: 'okta', connector: 'okta', targetId: 'g1', nativeId: 'g1' });

    const grants = [
      { system: 'entra-id', type: 'group', nativeId: '11111111-1111-1111-1111-111111111111' },
      { system: 'entra-id', type: 'group', nativeId: 'g1' },
      { system: 'entra-id', type: 'role', nativeId: '44444444-4444-4444-4444-444444444444' },
    ];

    expect(withoutGrantedFindings([requested, other, inOkta], grants)).toEqual([other, inOkta]);
  });

  it('nothing open and nothing unread is verified; an unread system keeps it incomplete; a kept finding does not block', () => {
    const f = finding();
    const ref = { system: f.system, type: f.type, nativeId: f.nativeId };
    const unread = [{ system: 'ad', reason: 'LDAP down' }];

    expect(checkStatus([], [], [])).toBe('verified');
    expect(checkStatus([], unread, [])).toBe('incomplete');
    expect(checkStatus([f], [], [])).toBe('pending-review');
    expect(checkStatus([f], unread, [])).toBe('pending-review');
    expect(checkStatus([f], [], [ref])).toBe('verified');
    expect(checkStatus([f], unread, [ref])).toBe('incomplete');
    expect(
      openFindings([f], [{ ...ref, system: 'entra-id', nativeId: ref.nativeId.toUpperCase() }]),
    ).toEqual([]);
    expect(openFindings([f], [{ ...ref, type: 'role' }])).toEqual([f]);
  });

  it('removalsToApply returns approved findings the fresh check still has, and nothing the fresh check lacks or nobody approved', () => {
    const a = finding({ targetId: 'A', nativeId: 'a-id', name: 'A' });
    const b = finding({ targetId: 'B', nativeId: 'b-id', name: 'B' });
    const c = finding({ targetId: 'C', nativeId: 'c-id', name: 'C' });
    const ref = (f: BaselineFinding) => ({ system: f.system, type: f.type, nativeId: f.nativeId });

    expect(removalsToApply([ref(a), ref(b)], [b, c])).toEqual([b]);
    expect(removalsToApply([], [b, c])).toEqual([]);
    expect(removalsToApply([ref(a)], [])).toEqual([]);
    expect(removalsToApply([{ ...ref(b), system: 'okta' }], [b])).toEqual([]);
  });

  it('sameEntitlementId compares without case and the spaces around commas', () => {
    expect(sameEntitlementId(' CN=Sales , OU=Groups,DC=x ', 'cn=sales,ou=groups,dc=x')).toBe(true);
    expect(sameEntitlementId('ABC', 'abd')).toBe(false);
  });
});
