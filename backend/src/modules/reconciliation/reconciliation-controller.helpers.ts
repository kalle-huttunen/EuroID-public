import {
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { WorkflowFailedError } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';

/**
 * Map Temporal workflow read errors on status/result endpoints:
 * - WorkflowNotFoundError or NotFoundException -> 404
 * - WorkflowFailedError (on result()) -> 422
 * - Existing HttpException -> preserve status
 * - Everything else (Temporal disconnected or gRPC failure) -> 503
 */
export function throwWorkflowReadError(error: unknown, logger: Logger, context: string): never {
  if (error instanceof WorkflowNotFoundError || error instanceof NotFoundException) {
    throw new NotFoundException('Not found');
  }
  if (error instanceof HttpException) {
    throw error;
  }
  const stack = error instanceof Error ? error.stack : String(error);
  logger.error(context, stack);
  if (error instanceof WorkflowFailedError) {
    throw new HttpException('Workflow execution failed', HttpStatus.UNPROCESSABLE_ENTITY);
  }
  throw new ServiceUnavailableException('Temporal service unavailable; try again shortly.');
}
