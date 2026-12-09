/**
 * POST /identity/:id/link (IdentityController.linkIdentity) with a stubbed identity service.
 *
 * Review finding 1 (2026-12-01): the link starts the linked person's onboarding, which can
 * create admin accounts, and an operator may link. The caller's roles go with the link, so that
 * run is checked as /onboarding/start's is, and the answer reports why it did not start.
 */
import { NotFoundException } from '@nestjs/common';
import { IdentityController } from './identity.controller';
import type { AdminTierChangeCheckService } from './admin-tier-change-check.service';
import type { IdentityService } from './identity.service';
import type { UserEventService } from './user-event.service';
import type { IdentityEntitlementsService } from './identity-entitlements.service';
import type { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import type { AuditService } from '../audit/audit.service';
import type { AuthUser } from '@infrastructure/auth/auth-user.decorator';

describe('POST /identity/:id/link', () => {
  const linkUncorrelatedToTargetFormatted = jest.fn();
  const controller = new IdentityController(
    { linkUncorrelatedToTargetFormatted } as unknown as IdentityService,
    {} as UserEventService,
    {} as DomainEventEmitterService,
    {} as AuditService,
    {} as IdentityEntitlementsService,
    // The admin tier check of the Hub upsert lets every identity through here
    { hubWriteGuard: () => ({}) } as unknown as AdminTierChangeCheckService,
  );
  const operator = { sub: 'u-1', email: 'op@corp.example', roles: ['operator'] } as AuthUser;

  beforeEach(() => linkUncorrelatedToTargetFormatted.mockReset());

  it("links with the caller's roles and answers the onboarding's refusal", async () => {
    const workflow = { triggered: false, error: 'Onboarding not started: ...' };
    linkUncorrelatedToTargetFormatted.mockResolvedValue({
      success: true,
      identity: { _id: 'target-1' },
      workflow,
    });

    const result = await controller.linkIdentity(
      '64b7f0c2a1b2c3d4e5f60718',
      { targetIdentityId: '64b7f0c2a1b2c3d4e5f60719' },
      operator,
    );

    expect(linkUncorrelatedToTargetFormatted).toHaveBeenCalledWith(
      '64b7f0c2a1b2c3d4e5f60718',
      '64b7f0c2a1b2c3d4e5f60719',
      'op@corp.example',
      ['operator'],
    );
    expect(result).toEqual({ success: true, identity: { _id: 'target-1' }, workflow });
  });

  it('answers 404 when nothing was linked', async () => {
    linkUncorrelatedToTargetFormatted.mockResolvedValue(null);

    await expect(
      controller.linkIdentity(
        '64b7f0c2a1b2c3d4e5f60718',
        { targetIdentityId: '64b7f0c2a1b2c3d4e5f60719' },
        operator,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
