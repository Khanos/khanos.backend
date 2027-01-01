import type { Logger } from '../../../logger.ts';
import ApiError from './ApiError.ts';

export async function runMongoOperation<T>(
  log: Logger,
  operation: string,
  work: () => Promise<T>,
  mapError?: (error: unknown) => ApiError | undefined,
): Promise<T> {
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  try {
    const result = await work();
    log({ event: 'dependency', dependency: 'mongodb', operation, durationMs: durationMs(), outcome: 'ok' });
    return result;
  } catch (error) {
    log({
      event: 'dependency',
      dependency: 'mongodb',
      operation,
      durationMs: durationMs(),
      outcome: error instanceof ApiError && error.status === 404 ? 'not_found' : 'failed',
    });
    if (error instanceof ApiError) throw error;
    const mapped = mapError?.(error);
    if (mapped) throw mapped;
    throw new ApiError(503, 'DATABASE_UNAVAILABLE', 'Database unavailable');
  }
}
