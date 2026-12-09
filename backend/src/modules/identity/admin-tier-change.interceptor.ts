/**
 * The identity write routes' share of AdminTierChangeCheckService: `@ChecksAdminTier(role)` on a
 * route refuses (403, audited, nothing changed) a request whose `:id`, the body field named in
 * `body` when there is one, and with `conflictIncoming` the identity a conflict's Merge merges
 * away, is a linked admin identity of a tier the caller's roles may not create
 * by hand. It runs before the route's pipes and handler, after the global guards and the tenant
 * context; an id that is no ObjectId or names no identity is left to the route (400, 404). It also
 * documents the 403 in the OpenAPI spec, with `role` as the route's role.
 */
import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiResponse } from '@nestjs/swagger';
import type { Observable } from 'rxjs';
import type { AuthUser } from '@infrastructure/auth/auth-user.decorator';
import { AdminTierChangeCheckService } from './admin-tier-change-check.service';

const BODY_FIELD = 'admin-tier-check:body';
const CONFLICT_INCOMING = 'admin-tier-check:conflict-incoming';

interface CheckedRequest {
  method: string;
  route?: { path?: string };
  params?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
  user?: AuthUser;
}

@Injectable()
export class AdminTierChangeInterceptor implements NestInterceptor {
  constructor(
    private readonly check: AdminTierChangeCheckService,
    private readonly reflector: Reflector,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const req = context.switchToHttp().getRequest<CheckedRequest>();
    const operation = `${req.method} ${req.route?.path ?? ''}`.trim();
    const field = this.reflector.get<string | undefined>(BODY_FIELD, context.getHandler());
    const fromBody = field ? req.body?.[field] : undefined;
    const ids = [req.params?.id, typeof fromBody === 'string' ? fromBody : undefined];
    // A conflict's Merge merges its incoming identity away (Split and Dismiss leave it)
    const incoming = this.reflector.get<boolean | undefined>(
      CONFLICT_INCOMING,
      context.getHandler(),
    );
    if (incoming && req.params?.id && req.body?.action === 'merge') {
      ids.push(await this.check.conflictIncomingOf(req.params.id));
    }
    for (const id of ids) {
      await this.check.assertMayChange(id, req.user, operation);
    }
    return next.handle();
  }
}

/**
 * The route changes the identity `:id` (and the one in `body`, and with `conflictIncoming` the
 * incoming identity of its conflict when the body's action is merge): a linked admin identity only
 * for a caller whose roles could create an admin account of its tier. `role` is the route's role.
 */
export function ChecksAdminTier(
  role: string,
  options: { body?: string; conflictIncoming?: boolean } = {},
) {
  return applyDecorators(
    ...(options.body ? [SetMetadata(BODY_FIELD, options.body)] : []),
    ...(options.conflictIncoming ? [SetMetadata(CONFLICT_INCOMING, true)] : []),
    UseInterceptors(AdminTierChangeInterceptor),
    ApiAdminTierForbidden(role),
  );
}

/**
 * Documents the 403 of a route that refuses a linked admin identity of a tier the caller's roles
 * may not create. `what` says how the request reaches it (default: the identity is one). `created`
 * documents the 201 of a POST that declares no other response: Nest's Swagger module documents
 * that default only while a route declares none of its own.
 */
export function ApiAdminTierForbidden(role: string, what = 'the identity is', created?: string) {
  const forbidden = ApiResponse({
    status: 403,
    description:
      `Forbidden: requires ${role}, or ${what} a linked admin account of a tier the ` +
      "caller's roles may not create by hand (TIER_0: super-admin; TIER_1: policy-admin or " +
      'super-admin; TIER_2: connector-admin, policy-admin or super-admin; a tier not ' +
      'recorded: super-admin). The message names the tier and the role; nothing is changed ' +
      'and the refusal is audited (ADMIN_ACCOUNT_CHANGE_REFUSED).',
  });
  return created
    ? applyDecorators(ApiResponse({ status: 201, description: created }), forbidden)
    : forbidden;
}
