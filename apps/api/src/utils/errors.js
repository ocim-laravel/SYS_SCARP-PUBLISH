export class AppError extends Error {
  constructor(message, { code = 'APP_ERROR', status = 500, details } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export function asAppError(error, fallback = {}) {
  if (error instanceof AppError) return error;
  const message = error?.message || fallback.message || 'Terjadi kesalahan.';
  return new AppError(message, {
    code: fallback.code || 'INTERNAL_ERROR',
    status: fallback.status || 500,
    details: fallback.details
  });
}
