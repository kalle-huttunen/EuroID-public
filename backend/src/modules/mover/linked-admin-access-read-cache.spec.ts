/**
 * The Access tab's read of a person's admin side is kept per tenant and identity for
 * PAM_ADMIN_ACCESS_READ_CACHE_MS, so a second operator, or a second click, reads the same answer
 * instead of calling the target systems again.
 */
import type { PamConfig } from '@infrastructure/config/pam.config';
import type { AdminAccessOverview } from '@shared/types/linked-admin-access';
import { LinkedAdminAccessReadCache } from './linked-admin-access-read-cache';

const overview = (identityId: string, readAt: string): AdminAccessOverview => ({
  identityId,
  readAt,
  accounts: [],
  withoutAccount: [],
});

const cacheOf = (ms: number) =>
  new LinkedAdminAccessReadCache({ adminAccessReadCacheMs: ms } as PamConfig);

describe('LinkedAdminAccessReadCache', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  it("answers a second read of the same identity from the first within the cache time, with the first read's readAt", async () => {
    const cache = cacheOf(60_000);
    const load = jest
      .fn()
      .mockResolvedValueOnce(overview('id-1', 'first'))
      .mockResolvedValueOnce(overview('id-1', 'second'));
    const first = await cache.read('t1', 'id-1', load);
    jest.advanceTimersByTime(30_000);
    const second = await cache.read('t1', 'id-1', load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).toEqual({
      ...overview('id-1', 'first'),
      nextReadAt: '2026-12-02T10:01:00.000Z',
    });
  });

  it('reads again once the time has passed', async () => {
    const cache = cacheOf(60_000);
    const load = jest
      .fn()
      .mockResolvedValueOnce(overview('id-1', 'first'))
      .mockResolvedValueOnce(overview('id-1', 'second'));
    await cache.read('t1', 'id-1', load);
    jest.advanceTimersByTime(60_001);
    const again = await cache.read('t1', 'id-1', load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(again?.readAt).toBe('second');
  });

  it('keeps tenants apart: the same identity id in another tenant is read on its own', async () => {
    const cache = cacheOf(60_000);
    const loadA = jest.fn().mockResolvedValue(overview('id-1', 'tenant a'));
    const loadB = jest.fn().mockResolvedValue(overview('id-1', 'tenant b'));
    await cache.read('t1', 'id-1', loadA);
    const b = await cache.read('t2', 'id-1', loadB);
    expect(loadB).toHaveBeenCalledTimes(1);
    expect(b?.readAt).toBe('tenant b');
  });

  it('stores no null answer', async () => {
    const cache = cacheOf(60_000);
    const load = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(overview('id-1', 'x'));
    expect(await cache.read('t1', 'id-1', load)).toBeNull();
    expect(await cache.read('t1', 'id-1', load)).toMatchObject({ readAt: 'x' });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('reads every time when the cache time is 0', async () => {
    const cache = cacheOf(0);
    const load = jest.fn().mockResolvedValue(overview('id-1', 'x'));
    await cache.read('t1', 'id-1', load);
    await cache.read('t1', 'id-1', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('two reads of one identity at once make one target read and share its answer', async () => {
    for (const ms of [60_000, 0]) {
      const cache = cacheOf(ms);
      let finish!: (o: AdminAccessOverview) => void;
      const load = jest.fn(
        () => new Promise<AdminAccessOverview | null>((resolve) => (finish = resolve)),
      );
      const first = cache.read('t1', 'id-1', load);
      const second = cache.read('t1', 'id-1', load);
      finish(overview('id-1', 'shared'));
      const [a, b] = await Promise.all([first, second]);
      expect(load).toHaveBeenCalledTimes(1);
      expect(a?.readAt).toBe('shared');
      expect(b).toEqual(a);
    }
  });

  it('a read that fails or finds nothing is not kept: the next read loads again', async () => {
    const cache = cacheOf(60_000);
    const failing = jest.fn().mockRejectedValue(new Error('Graph down'));
    await expect(
      Promise.all([cache.read('t1', 'id-1', failing), cache.read('t1', 'id-1', failing)]),
    ).rejects.toThrow('Graph down');
    expect(failing).toHaveBeenCalledTimes(1);
    const empty = jest.fn().mockResolvedValue(null);
    expect(await cache.read('t1', 'id-1', empty)).toBeNull();
    const load = jest.fn().mockResolvedValue(overview('id-1', 'fresh'));
    expect((await cache.read('t1', 'id-1', load))?.readAt).toBe('fresh');
    expect(empty).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
