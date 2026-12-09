import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import type {
  LeaverBatchPayload,
  LeaverDetectedPayload,
} from '@infrastructure/events/event-payloads';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import {
  activeForIdp,
  IDP_STATUS_PROJECTION,
  type IdpDeactivationMark,
  type IdpStatusFields,
} from '../identity/idp-deactivation';
import { LeaverBatch, LeaverBatchDocument } from './schemas/leaver-batch.schema';
import { LeaverEvent, LeaverEventDocument } from './schemas/leaver-event.schema';
import { OffboardingRecord, OffboardingRecordDocument } from './schemas/offboarding-record.schema';
import { IDP_LEAVER_REASON, IDP_LEAVER_SOURCE, leaverEventKey } from './leaver-signals';

export { IDP_LEAVER_REASON, IDP_LEAVER_SOURCE } from './leaver-signals';

/**
 * What raising an IdP deactivation did: `raised` a pending batch of one; `nothing-owed` (no
 * marker, or the identity is gone); `active-again` (the identity provider reactivated the
 * person); `in-offboarding` (an open leaver event, a running leaver offboarding, or one that left
 * a target failed); `known` (this deactivation was raised already). Every outcome but a failure
 * clears the marker.
 */
export type IdpSignalOutcome =
  | 'raised'
  | 'nothing-owed'
  | 'active-again'
  | 'in-offboarding'
  | 'known';

type IdentityWithMark = IdpStatusFields & {
  _id: unknown;
  deletedAt?: Date | null;
  metadata?: IdpStatusFields['metadata'] & { idpDeactivation?: IdpDeactivationMark };
};

/**
 * Raises an identity provider's deactivation through SCIM as a leaver event that waits for
 * approval, in a batch of one (source scim-inbound, reason idp-deactivated). It reads the
 * deactivation from the identity (metadata.idpDeactivation, stored with the status), never from
 * an event, so the event handler and the sweep are one path, and it clears the marker once the
 * deactivation is settled. A deactivation never starts an offboarding on its own, whatever the
 * tenant's mass-leaver allowance. See docs/ARCHITECTURE.md, "Identity provider deactivation".
 */
@Injectable()
export class LeaverIdpSignalService {
  private readonly logger = new Logger(LeaverIdpSignalService.name);

  constructor(
    @InjectModel('Identity') private readonly identityModel: Model<IdentityDocument>,
    @InjectModel(LeaverEvent.name) private readonly eventModel: Model<LeaverEventDocument>,
    @InjectModel(LeaverBatch.name) private readonly batchModel: Model<LeaverBatchDocument>,
    @InjectModel(OffboardingRecord.name)
    private readonly recordModel: Model<OffboardingRecordDocument>,
    private readonly eventEmitter: DomainEventEmitterService,
  ) {}

  async raise(tenantId: string, identityId: string): Promise<IdpSignalOutcome> {
    const identity = (await this.identityModel
      .findOne({ _id: identityId, tenantId })
      .select(`deletedAt metadata.idpDeactivation ${IDP_STATUS_PROJECTION}`)
      .lean()
      .exec()) as unknown as IdentityWithMark | null;
    const mark = identity?.metadata?.idpDeactivation;
    if (!identity || !mark) return 'nothing-owed';
    const at = new Date(mark.at);
    const settle = async (outcome: IdpSignalOutcome) => {
      await this.clearMark(tenantId, identityId, mark.at);
      return outcome;
    };

    if (identity.deletedAt) return settle('nothing-owed');
    if (activeForIdp(identity)) return settle('active-again');
    const eventKey = leaverEventKey(IDP_LEAVER_SOURCE, {
      reason: IDP_LEAVER_REASON,
      evidence: at.toISOString(),
    });
    if (await this.eventModel.exists({ tenantId, identityId, eventKey }).exec()) {
      return settle('known');
    }
    if (await this.inOffboarding(tenantId, identityId)) return settle('in-offboarding');

    const raised = await this.open(tenantId, identityId, eventKey, at);
    return settle(raised ? 'raised' : 'known');
  }

  /**
   * Already being offboarded: an open leaver event of any reason, a started leaver event whose
   * offboarding has not reported (the HR mover's rule), or an offboarding that left a target or
   * a linked admin account failed (the Failed offboardings tab's rule).
   */
  private async inOffboarding(tenantId: string, identityId: string): Promise<boolean> {
    const event = await this.eventModel
      .exists({
        tenantId,
        identityId,
        $or: [{ open: true }, { status: 'started', offboardingFinishedAt: { $exists: false } }],
      })
      .exec();
    if (event) return true;
    const failed = await this.recordModel
      .exists({
        tenantId,
        identityId,
        $or: [{ 'systems.outcome': 'failed' }, { 'linkedAdmins.outcome': 'failed' }],
      })
      .exec();
    return Boolean(failed);
  }

  /**
   * The pending batch of one, then its event, as a mass-leaver pause writes them. The event's
   * unique indexes are the guard: a duplicate (the same deactivation raised elsewhere first, or
   * another open event) removes the batch just created. False when nothing was raised.
   */
  private async open(
    tenantId: string,
    identityId: string,
    eventKey: string,
    at: Date,
  ): Promise<boolean> {
    const activeIdentityCount = await this.identityModel
      .countDocuments({
        tenantId,
        deletedAt: null,
        'profile.status': { $nin: [UserStatus.TERMINATED, UserStatus.DELETED] },
      })
      .exec();
    const batch = await this.batchModel.create({
      tenantId,
      sourceName: IDP_LEAVER_SOURCE,
      status: 'pending',
      identityCount: 1,
      allowance: 0,
      activeIdentityCount,
      reasonCounts: { [IDP_LEAVER_REASON]: 1 },
    });
    const batchId = String(batch._id);
    let eventId: string;
    try {
      const event = await this.eventModel.create({
        tenantId,
        identityId,
        sourceName: IDP_LEAVER_SOURCE,
        reason: IDP_LEAVER_REASON,
        eventKey,
        effectiveDate: at,
        status: 'pending-approval',
        open: true,
        batchId,
        detectedAt: at,
      });
      eventId = String(event._id);
    } catch (err: unknown) {
      await this.batchModel.deleteOne({ _id: batchId, tenantId }).exec();
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }

    this.eventEmitter.emit<LeaverBatchPayload>(
      DomainEventType.LEAVER_BATCH_PAUSED,
      batchId,
      {
        batchId,
        sourceName: IDP_LEAVER_SOURCE,
        identityCount: 1,
        limit: 0,
        activeIdentityCount,
      },
      { tenantId },
    );
    this.eventEmitter.emit<LeaverDetectedPayload>(
      DomainEventType.LEAVER_DETECTED,
      identityId,
      {
        identityId,
        leaverEventId: eventId,
        reason: IDP_LEAVER_REASON,
        sourceName: IDP_LEAVER_SOURCE,
        effectiveDate: at.toISOString(),
        paused: true,
        batchId,
      },
      { tenantId },
    );
    this.logger.log(`[Leavers] IdP deactivation of ${identityId} waits for approval (${batchId})`);
    return true;
  }

  /**
   * Clears the marker of the deactivation at `at`: a newer one keeps its own. The version bump
   * makes a concurrent save of an older copy of the identity fail instead of writing it back.
   */
  private async clearMark(tenantId: string, identityId: string, at: Date): Promise<void> {
    await this.identityModel
      .updateOne(
        { _id: identityId, tenantId, 'metadata.idpDeactivation.at': at },
        { $unset: { 'metadata.idpDeactivation': 1 }, $inc: { __v: 1 } },
      )
      .exec();
  }
}
