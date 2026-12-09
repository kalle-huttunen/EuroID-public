import { activeForIdp, heldStatusOf, noteIdpDeactivation } from './idp-deactivation';

describe('idp-deactivation', () => {
  it('a person is active for the IdP by the status the identity holds, also under the kill switch', () => {
    expect(activeForIdp({ profile: { status: 'ACTIVE' } })).toBe(true);
    expect(activeForIdp({ profile: { status: 'PENDING' } })).toBe(true);
    expect(activeForIdp({ profile: { status: 'INACTIVE' } })).toBe(false);
    expect(activeForIdp({ profile: { status: 'SUSPENDED' } })).toBe(false);
    expect(activeForIdp({})).toBe(false);

    // Under the kill switch the stored status is SUSPENDED; the held one decides
    const switched = (held: string | null | undefined) => ({
      profile: { status: 'SUSPENDED' },
      controls: { isLoginDisabled: true },
      metadata: held === undefined ? {} : { statusUnderKillSwitch: held },
    });
    expect(activeForIdp(switched('ACTIVE'))).toBe(true);
    expect(activeForIdp(switched('PENDING'))).toBe(true);
    expect(activeForIdp(switched('INACTIVE'))).toBe(false);
    expect(activeForIdp(switched(null))).toBe(false);
    expect(activeForIdp(switched(undefined))).toBe(false);
    expect(heldStatusOf(switched('ACTIVE'))).toBe('ACTIVE');
    expect(heldStatusOf(switched(undefined))).toBeUndefined();

    // A held status left behind without the kill switch is not read
    expect(
      activeForIdp({
        profile: { status: 'INACTIVE' },
        metadata: { statusUnderKillSwitch: 'ACTIVE' },
      }),
    ).toBe(false);
  });

  it('marks a deactivation only when the held status was one the IdP shows as active', () => {
    const now = new Date('2026-11-30T09:00:00.000Z');
    function marked(
      fields: { status?: string; killSwitch?: boolean; held?: string | null },
      next: unknown,
      // null: no operation (an update the identity provider did not send)
      operation: 'delete' | 'patch' | 'put' | null = 'delete',
    ): unknown {
      const set = jest.fn();
      noteIdpDeactivation(
        {
          profile: { status: fields.status },
          controls: fields.killSwitch ? { isLoginDisabled: true } : {},
          metadata: fields.held === undefined ? {} : { statusUnderKillSwitch: fields.held },
          set,
        },
        next,
        operation ?? undefined,
        now,
      );
      expect(set.mock.calls.every(([path]) => path === 'metadata.idpDeactivation')).toBe(true);
      return set.mock.calls[0]?.[1];
    }

    expect(marked({ status: 'ACTIVE' }, 'INACTIVE')).toEqual({ at: now, operation: 'delete' });
    expect(marked({ status: 'PENDING' }, 'INACTIVE', 'patch')).toEqual({
      at: now,
      operation: 'patch',
    });
    expect(marked({ status: 'ACTIVE' }, 'INACTIVE', 'put')).toEqual({ at: now, operation: 'put' });
    expect(marked({ status: 'INACTIVE' }, 'INACTIVE')).toBeUndefined();
    expect(marked({ status: 'TERMINATED' }, 'INACTIVE')).toBeUndefined();
    expect(marked({ status: 'SUSPENDED' }, 'INACTIVE')).toBeUndefined();

    // Under the kill switch the held status decides; none on record: an approver decides
    const switched = { status: 'SUSPENDED', killSwitch: true };
    expect(marked({ ...switched, held: 'ACTIVE' }, 'INACTIVE')).toEqual({
      at: now,
      operation: 'delete',
    });
    expect(marked({ ...switched, held: 'INACTIVE' }, 'INACTIVE')).toBeUndefined();
    expect(marked({ ...switched }, 'INACTIVE')).toEqual({ at: now, operation: 'delete' });

    // Only a deactivation the identity provider asked for
    expect(marked({ status: 'ACTIVE' }, 'ACTIVE')).toBeUndefined();
    expect(marked({ status: 'ACTIVE' }, 'SUSPENDED')).toBeUndefined();
    expect(marked({ status: 'ACTIVE' }, undefined)).toBeUndefined();
    expect(marked({ status: 'ACTIVE' }, 'INACTIVE', null)).toBeUndefined();
  });

  it('a reactivation the identity provider reports clears a marker still stored', () => {
    const at = new Date('2026-11-30T08:00:00.000Z');
    function cleared(
      fields: { status?: string; killSwitch?: boolean; held?: string; marked?: boolean },
      next: unknown,
      operation: 'delete' | 'patch' | 'put' | null = 'patch',
    ): boolean {
      const set = jest.fn();
      noteIdpDeactivation(
        {
          profile: { status: fields.status },
          controls: fields.killSwitch ? { isLoginDisabled: true } : {},
          metadata: {
            ...(fields.held ? { statusUnderKillSwitch: fields.held } : {}),
            ...(fields.marked === false ? {} : { idpDeactivation: { at, operation: 'delete' } }),
          },
          set,
        },
        next,
        operation ?? undefined,
      );
      return set.mock.calls.some(([path, value]) => path === 'metadata.idpDeactivation' && !value);
    }

    // The deactivation's report was lost; the identity provider then reactivates the person
    expect(cleared({ status: 'INACTIVE' }, 'ACTIVE')).toBe(true);
    expect(cleared({ status: 'INACTIVE' }, 'PENDING', 'put')).toBe(true);
    expect(cleared({ status: 'SUSPENDED', killSwitch: true, held: 'INACTIVE' }, 'ACTIVE')).toBe(
      true,
    );
    // Nothing to clear, or not the identity provider's reactivation (raising settles that one)
    expect(cleared({ status: 'INACTIVE', marked: false }, 'ACTIVE')).toBe(false);
    expect(cleared({ status: 'INACTIVE' }, 'ACTIVE', null)).toBe(false);
    expect(cleared({ status: 'INACTIVE' }, undefined)).toBe(false);
    expect(cleared({ status: 'INACTIVE' }, 'SUSPENDED')).toBe(false);
  });

  it('marks no deactivation of a linked admin identity: the leaver flow is for people', () => {
    const set = jest.fn();
    noteIdpDeactivation(
      { profile: { status: 'ACTIVE' }, parentIdentityId: '507f1f77bcf86cd799439011', set },
      'INACTIVE',
      'delete',
    );
    expect(set).not.toHaveBeenCalled();
  });
});
