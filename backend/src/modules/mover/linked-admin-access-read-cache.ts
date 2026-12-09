/**
 * The last read of a person's admin side, per tenant and identity, for
 * PAM_ADMIN_ACCESS_READ_CACHE_MS (60 seconds by default, 0 for none), in this API process. The
 * Access tab reads through it, so a second operator or a second click gets the same answer and
 * the target systems are read at most once per identity and instance in that time. A cache is
 * kept rather than a throttle: a throttle would refuse the second operator looking at the same
 * person. A read already running for an identity is shared: a second press while it runs waits
 * for that read instead of starting another. A read that fails or finds no identity is not kept.
 * Access review activation never reads through it.
 */
import { Inject, Injectable } from '@nestjs/common';
import { pamConfig, type PamConfig } from '@infrastructure/config/pam.config';
import type { AdminAccessOverview } from '@shared/types/linked-admin-access';

/** An overview as the route answers it: with the time the next read is made. */
export type CachedAdminAccessOverview = AdminAccessOverview & { nextReadAt: string };

@Injectable()
export class LinkedAdminAccessReadCache {
  private readonly entries = new Map<
    string,
    { overview: AdminAccessOverview; expiresAt: number }
  >();
  /** The read running for a key, shared by every caller until it settles. */
  private readonly running = new Map<string, Promise<CachedAdminAccessOverview | null>>();

  constructor(@Inject(pamConfig.KEY) private readonly pamConf: PamConfig) {}

  /**
   * The stored overview while it is fresh, else the running read's answer, else `load`'s
   * (stored when not null).
   */
  async read(
    tenantId: string,
    identityId: string,
    load: () => Promise<AdminAccessOverview | null>,
  ): Promise<CachedAdminAccessOverview | null> {
    const key = `${tenantId}:${identityId}`;
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > Date.now()) return withNext(hit.overview, hit.expiresAt);
    const pending = this.running.get(key);
    if (pending) return pending;
    const started = this.load(key, load).finally(() => this.running.delete(key));
    this.running.set(key, started);
    return started;
  }

  private async load(
    key: string,
    load: () => Promise<AdminAccessOverview | null>,
  ): Promise<CachedAdminAccessOverview | null> {
    const overview = await load();
    if (!overview) return null;
    const now = Date.now();
    const ms = Math.max(0, this.pamConf.adminAccessReadCacheMs || 0);
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(k);
    }
    if (ms > 0) this.entries.set(key, { overview, expiresAt: now + ms });
    return withNext(overview, now + ms);
  }
}

function withNext(overview: AdminAccessOverview, at: number): CachedAdminAccessOverview {
  return { ...overview, nextReadAt: new Date(at).toISOString() };
}
