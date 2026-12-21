import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Response } from 'express';

const DEFAULT_CODES: Record<number, string> = {
  400: 'VALIDATION_ERROR',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'UNPROCESSABLE_ENTITY',
  503: 'RETRY_LATER',
};

/** Single error shape for every failure: { error: { code, message } }. */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse() as string | { code?: string; message?: string | string[] };
      const code = typeof body === 'object' && body.code ? body.code : (DEFAULT_CODES[status] ?? 'ERROR');
      const rawMsg = typeof body === 'string' ? body : body.message;
      const message = Array.isArray(rawMsg) ? rawMsg.join('; ') : (rawMsg ?? exception.message);
      res.status(status).json({ error: { code, message } });
      return;
    }
    this.logger.error(exception instanceof Error ? exception.stack : String(exception));
    res
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  }
}
