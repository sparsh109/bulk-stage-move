import { HttpException, HttpStatus } from '@nestjs/common';

/** Domain error rendered as { error: { code, message } } by HttpExceptionFilter. */
export class ApiError extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: string,
    message: string,
  ) {
    super({ code, message }, status);
  }
}
