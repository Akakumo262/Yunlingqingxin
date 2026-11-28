import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { ZodError, type ZodType } from 'zod';
import type { ErrorCode, Problem as ProblemBody } from '@yunling/contracts';

/** 业务错误统一抛这个：throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许', '…') */
export class Problem extends HttpException {
  constructor(
    status: number,
    public readonly code: ErrorCode,
    title: string,
    public readonly detail?: string,
  ) {
    super(title, status);
  }
}

const STATUS_CODE: Record<number, ErrorCode> = {
  400: 'VALIDATION_FAILED',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
  501: 'NOT_IMPLEMENTED',
};

export function parseZod<T>(schema: ZodType<T>, input: unknown): T {
  const res = schema.safeParse(input ?? {});
  if (!res.success) {
    const detail = res.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw new Problem(422, 'VALIDATION_FAILED', '请求参数不合法', detail);
  }
  return res.data;
}

export function formatProblemBody(err: Problem, requestId?: string): ProblemBody {
  const status = err.getStatus();
  return {
    type: `https://errors.yunling.local/${err.code.toLowerCase().replace(/_/g, '-')}`,
    title: err.message,
    status,
    ...(err.detail !== undefined ? { detail: err.detail } : {}),
    code: err.code,
    ...(requestId ? { request_id: requestId } : {}),
  };
}

/**
 * 供内部 Service.handle 使用的边界错误转换：
 * - 仅转换 ZodError 为 422 VALIDATION_FAILED，以及显式业务 Problem；
 * - 其他任何未知异常、SQL 错误、加密验签异常一律原样向上抛出，由全局 ProblemFilter 脱敏返 500。
 */
export function handleServiceError(err: unknown, requestId = 'req-internal'): { status: number; body: ProblemBody } {
  if (err instanceof ZodError) {
    const detail = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    const p = new Problem(422, 'VALIDATION_FAILED', '请求参数不合法', detail);
    return { status: 422, body: formatProblemBody(p, requestId) };
  }
  if (err instanceof Problem) {
    return { status: err.getStatus(), body: formatProblemBody(err, requestId) };
  }
  throw err;
}

/** 所有错误输出为 RFC 9457 problem+json；严禁向客户端泄露内部堆栈、SQL 或加密底层错误 */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const req = http.getRequest();
    const reply = http.getResponse();

    if (err instanceof ZodError) {
      const detail = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
      const body = formatProblemBody(new Problem(422, 'VALIDATION_FAILED', '请求参数不合法', detail), req?.id);
      return reply.status(422).header('content-type', 'application/problem+json').send(body);
    }

    if (err instanceof Problem) {
      const status = err.getStatus();
      return reply.status(status).header('content-type', 'application/problem+json').send(formatProblemBody(err, req?.id));
    }

    const isHttp = err instanceof HttpException;
    const status = isHttp && err.getStatus() < 500 ? err.getStatus() : 500;
    if (status >= 500 && process.env.NODE_ENV !== 'test') {
      console.error('[ProblemFilter] Unhandled internal error:', err instanceof Error ? err.message : 'unknown');
    }
    const code: ErrorCode = STATUS_CODE[status] ?? 'INTERNAL';
    const body: ProblemBody = {
      type: `https://errors.yunling.local/${code.toLowerCase().replace(/_/g, '-')}`,
      title: status < 500 && isHttp ? err.message : 'Internal error',
      status,
      code,
      request_id: req?.id,
    };
    return reply.status(status).header('content-type', 'application/problem+json').send(body);
  }
}
