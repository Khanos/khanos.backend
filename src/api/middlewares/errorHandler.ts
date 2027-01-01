import type { ErrorRequestHandler } from 'express';
import ApiError from '../utils/ApiError.ts';

function classify(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const errorType = (error as { type?: string } | null | undefined)?.type;
  if (errorType === 'entity.parse.failed' || error instanceof URIError) {
    return new ApiError(400, 'INVALID_REQUEST', 'Invalid request');
  }
  if (errorType && ['entity.too.large', 'parameters.too.many'].includes(errorType)) {
    return new ApiError(413, 'BODY_TOO_LARGE', 'Request body too large');
  }
  if (errorType && ['charset.unsupported', 'encoding.unsupported'].includes(errorType)) {
    return new ApiError(415, 'UNSUPPORTED_ENCODING', 'Unsupported request encoding');
  }
  return new ApiError(500, 'INTERNAL_ERROR', 'Internal server error');
}

const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) {
    req.app.locals.log({ event: 'request_error', requestId: req.requestId, code: 'RESPONSE_ABORTED', status: 500 });
    // Express's final handler may log the forwarded error: never forward private text.
    return next(new ApiError(500, 'INTERNAL_ERROR', 'Internal server error'));
  }
  res.setHeader('Cache-Control', 'no-store');
  const { status, code, message, retryAfterSeconds } = classify(error);
  if (retryAfterSeconds !== undefined) {
    res.setHeader('Retry-After', String(Math.min(3600, Math.max(1, Math.ceil(retryAfterSeconds)))));
  }
  req.app.locals.log({ event: 'request_error', requestId: req.requestId, code, status });
  return res.status(status).json({ error: message, code, requestId: req.requestId });
};

export default errorHandler;
