import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { maskPiiAndPhonesDeep } from './identity-pii';

/**
 * Masks PII_FIELDS and connector-native phone keys across every response body of the controller
 * it decorates (including `sources[].rawData` and `metadata.conflictDetails`).
 * Clear PII_FIELDS values are available only through POST /identity/:id/pii/reveal (audited).
 */
@Injectable()
export class MaskPiiInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map((body: unknown) => maskPiiAndPhonesDeep(body)));
  }
}
