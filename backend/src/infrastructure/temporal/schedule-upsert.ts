import { ScheduleAlreadyRunning, ScheduleNotFoundError } from '@temporalio/client';
import type { ScheduleClient, ScheduleOptions } from '@temporalio/client';

/**
 * What upsertSchedule did with a schedule. 'invalid': Temporal refused the spec or options (the
 * SDK's TypeError, for example a time zone the server does not know), a value the caller can
 * correct; 'failed': any other error.
 */
export type ScheduleUpsertResult = 'created' | 'updated' | 'recreated' | 'invalid' | 'failed';

/** A schedule's state as Temporal describes it, for a page that shows whether it really runs. */
export interface ScheduleState {
  state: 'active' | 'paused' | 'absent' | 'unknown';
  note?: string;
  /** The next action time, ISO 8601 */
  nextRunAt?: string;
}

/** What syncOptionalSchedule did with the schedule of a disabled job. */
export type SchedulePauseResult = 'paused' | 'already-paused' | 'absent' | 'failed';

/** How a pause by the worker is told apart from one by an operator (the schedule's note). */
const DISABLED_NOTE_PREFIX = 'Paused by the EuroID worker: ';

/**
 * Create the schedule, or bring an existing one up to date: its spec (the cron the env gives
 * now) and its action are written again, keeping its policies and state (paused, note). The
 * Temporal server stores the action args as the client encoded them, so the rewrite encodes them
 * with the client's data converter under the current ENCRYPTION_KEY_ID. The worker calls it for
 * each of its schedules at start, which is what key rotation step 2 relies on.
 *
 * Updating reads the stored action first. When no key in the settings decrypts it (the previous
 * key was removed before a worker re-encoded the schedule), the schedule is deleted and created
 * again: its recent run history and a paused state are lost, which the log says. A spec Temporal
 * refuses (the SDK throws a TypeError for the server's "Invalid schedule spec" and for options it
 * refuses itself) is logged and returns 'invalid'. Any other failure is logged and returns
 * 'failed': the worker starts without that schedule's change.
 */
export async function upsertSchedule(
  schedules: ScheduleClient,
  options: ScheduleOptions,
  logger: { log(message: string): void; warn(message: string): void },
): Promise<ScheduleUpsertResult> {
  const { scheduleId } = options;
  try {
    await schedules.create(options);
    logger.log(`Schedule ${scheduleId} created`);
    return 'created';
  } catch (err: unknown) {
    if (!isAlreadyExists(err)) {
      logger.warn(`Could not create schedule ${scheduleId}: ${messageOf(err)}`);
      return refusedOrFailed(err);
    }
  }

  const handle = schedules.getHandle(scheduleId);
  try {
    let resumed = false;
    await handle.update((previous) => {
      // A pause the worker made while the job was disabled ends now; any other pause stays
      resumed = !!previous.state?.paused && isWorkerPause(previous.state.note);
      return {
        ...previous,
        spec: options.spec,
        action: options.action,
        ...(resumed && {
          state: {
            ...previous.state,
            paused: false,
            note: 'Resumed by the EuroID worker: the job is enabled',
          },
        }),
      };
    });
    if (resumed) logger.log(`Schedule ${scheduleId} resumed: its job is enabled again`);
    logger.log(`Schedule ${scheduleId} updated (spec and action args, current encryption key)`);
    return 'updated';
  } catch (err: unknown) {
    if (!isDecryptionError(err)) {
      logger.warn(`Could not update schedule ${scheduleId}: ${messageOf(err)}`);
      return refusedOrFailed(err);
    }
    logger.warn(
      `Schedule ${scheduleId} holds args no configured key decrypts (${messageOf(err)}); ` +
        'deleting and creating it again: its recent runs and a paused state are not kept',
    );
  }

  // Workers starting at once can both get here: a schedule another one deleted (ScheduleNotFound)
  // or created again (already exists) meanwhile is recreated all the same
  try {
    await handle.delete().catch((err: unknown) => {
      if (!(err instanceof ScheduleNotFoundError)) throw err;
    });
    try {
      await schedules.create(options);
    } catch (err: unknown) {
      if (!isAlreadyExists(err)) throw err;
      logger.log(`Schedule ${scheduleId} recreated by another worker meanwhile`);
      return 'recreated';
    }
    logger.log(`Schedule ${scheduleId} recreated`);
    return 'recreated';
  } catch (err: unknown) {
    logger.warn(`Could not recreate schedule ${scheduleId}: ${messageOf(err)}`);
    return refusedOrFailed(err);
  }
}

/**
 * The schedule of an optional job (audit archive, cold-storage archival): created or updated
 * (upsertSchedule) while `job.enabled`, else paused so a job turned off stops running. A pause
 * the worker made is ended by the next start with the job enabled; a schedule an operator paused
 * stays paused either way. A disabled job without a schedule gets none.
 */
export async function syncOptionalSchedule(
  schedules: ScheduleClient,
  options: ScheduleOptions,
  job: { enabled: true } | { enabled: false; reason: string },
  logger: { log(message: string): void; warn(message: string): void },
): Promise<ScheduleUpsertResult | SchedulePauseResult> {
  if (job.enabled) return upsertSchedule(schedules, options, logger);
  const { scheduleId } = options;
  const handle = schedules.getHandle(scheduleId);
  try {
    const { state } = await handle.describe();
    if (state.paused) return 'already-paused';
    await handle.pause(`${DISABLED_NOTE_PREFIX}${job.reason}`);
    logger.log(`Schedule ${scheduleId} paused: ${job.reason}`);
    return 'paused';
  } catch (err: unknown) {
    if (err instanceof ScheduleNotFoundError) return 'absent';
    logger.warn(`Could not pause schedule ${scheduleId} (${job.reason}): ${messageOf(err)}`);
    return 'failed';
  }
}

/**
 * Whether the schedule runs, as Temporal describes it: paused (with its note), active (with the
 * next action time), absent for a schedule Temporal does not have, unknown when Temporal cannot
 * be asked. Never throws.
 */
export async function readScheduleState(
  schedules: ScheduleClient,
  scheduleId: string,
): Promise<ScheduleState> {
  try {
    const { state, info } = await schedules.getHandle(scheduleId).describe();
    if (state.paused) return { state: 'paused', ...(state.note && { note: state.note }) };
    const next = info.nextActionTimes[0];
    return { state: 'active', ...(next && { nextRunAt: next.toISOString() }) };
  } catch (err: unknown) {
    if (err instanceof ScheduleNotFoundError) return { state: 'absent' };
    return { state: 'unknown' };
  }
}

function refusedOrFailed(err: unknown): 'invalid' | 'failed' {
  return err instanceof TypeError ? 'invalid' : 'failed';
}

function isWorkerPause(note: string | undefined): boolean {
  return !!note?.startsWith(DISABLED_NOTE_PREFIX);
}

function isAlreadyExists(err: unknown): boolean {
  if (err instanceof ScheduleAlreadyRunning) return true;
  const message = messageOf(err);
  return message.includes('already exists') || message.includes('ScheduleAlreadyRunning');
}

/** TemporalPayloadDecryptionError (temporal-payload-codec.ts), matched by name: the SDK may wrap it. */
function isDecryptionError(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = (e as Error & { cause?: unknown }).cause) {
    if (e.name === 'TemporalPayloadDecryptionError') return true;
  }
  return false;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
