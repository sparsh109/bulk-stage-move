/**
 * Typed application errors. The HTTP error middleware renders any AppError as
 * { error: { code, message, details? } } with its status; anything else becomes a generic 500.
 */
export class AppError extends Error {
  readonly expose: boolean = true;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown, code = 'VALIDATION_ERROR') {
    super(400, code, message, details);
  }
}

export class NotFoundError extends AppError {
  constructor(code: string, message: string) {
    super(404, code, message);
  }
}

export class FilterTooBroadError extends AppError {
  constructor(cap: number) {
    super(422, 'FILTER_TOO_BROAD', `Filter matches more than ${cap} opportunities`);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(code: 'SERVICE_UNAVAILABLE' | 'RETRY_LATER', message: string) {
    super(503, code, message);
  }
}
