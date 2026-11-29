import type {
  ErrorCode,
  Me,
  Problem,
  PurposeCode,
  RouteDef,
  RouteName,
  TokenPair,
} from '@yunling/contracts';
import { API_PREFIX, HeaderNames, Routes, buildPath, createMock } from '@yunling/contracts';

/** 微信云托管硬约束：网关 15s 强断、单次请求 <= 100 KiB、单次响应 <= 1000 KiB */
export const CLOUDRUN_TIMEOUT_MS = 14_000;
export const MAX_REQUEST_BYTES = 100 * 1024;
export const MAX_RESPONSE_BYTES = 1000 * 1024;

export type TransportMode = 'http' | 'cloudrun';
export type ApiDataMode = 'auto' | 'http' | 'mock';

export class ApiError extends Error {
  constructor(public readonly problem: Problem) {
    super(problem.detail ? `${problem.title}：${problem.detail}` : problem.title);
  }
}

export interface SessionState {
  token: string | null;
  refreshToken: string | null;
  me: Me | null;
  activated: boolean;
  bigType: boolean;
}

export interface CallOpts {
  params?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  ifMatch?: number | string;
  purpose?: PurposeCode;
  idempotencyKey?: string;
  headers?: Record<string, string>;
}

export interface RawHttpReq {
  url: string;
  method: RouteDef['method'];
  header: Record<string, string>;
  data?: unknown;
  timeout: number;
}

export interface RawTransportRes {
  statusCode: number;
  data: unknown;
  header?: Record<string, string>;
}

export interface WxCloudCallContainerOptions {
  config?: { env: string };
  path: string;
  method: RouteDef['method'];
  header: Record<string, string>;
  data?: unknown;
  timeout: number;
}

export interface WxCloudLike {
  init?: (opts: { env?: string; traceUser?: boolean }) => void;
  callContainer?: (opts: WxCloudCallContainerOptions) => Promise<RawTransportRes>;
}

export interface WxGlobalLike {
  cloud?: WxCloudLike;
}

export interface MiniappTransportConfig {
  transport: TransportMode;
  apiMode: ApiDataMode;
  apiBase: string;
  cloudEnv: string;
  cloudService: string;
  timeoutMs?: number;
  httpRequest: (req: RawHttpReq) => Promise<RawTransportRes>;
  getWx?: () => WxGlobalLike | undefined;
  onAuthExpired?: () => void;
}

export const newUuid = (): string =>
  'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));

/** 纯 JS UTF-8 字节计数，兼容微信小程序 iOS/Android JavaScriptCore 与 Node 环境 */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 规范化 API_BASE：剥离末尾斜杠与重复的 /api/v1 后缀 */
export function normalizeApiBase(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '');
  if (trimmed.endsWith(API_PREFIX)) {
    return trimmed.slice(0, -API_PREFIX.length);
  }
  return trimmed;
}

/** 过滤空串与 undefined 查询参数，编码为确定性查询串 */
export function serializeQuery(query?: Record<string, string | number | boolean | undefined>): string {
  if (!query) return '';
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === '') continue;
    pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return pairs.length > 0 ? `?${pairs.join('&')}` : '';
}

/** 规范化云托管容器路径：确保以 /api/v1/... 开头并拼好查询参数 */
export function normalizeContainerPath(
  rawPath: string,
  query?: Record<string, string | number | boolean | undefined>,
): string {
  const collapsed = ('/' + rawPath.trim()).replace(/\/{2,}/g, '/');
  const withPrefix =
    collapsed === API_PREFIX || collapsed.startsWith(`${API_PREFIX}/`)
      ? collapsed
      : `${API_PREFIX}${collapsed}`;
  return `${withPrefix}${serializeQuery(query)}`;
}

/** 规范化乐观锁 If-Match 请求头（支持数字版本号如 1 -> "\"1\"" 或已格式化 ETag） */
export function formatIfMatch(ifMatch?: number | string): string | undefined {
  if (ifMatch === undefined) return undefined;
  if (typeof ifMatch === 'number') {
    return `"${ifMatch}"`;
  }
  const trimmed = ifMatch.trim();
  if (!trimmed) return trimmed;
  if (/^(?:W\/)?".*"$/.test(trimmed)) return trimmed;
  return `"${trimmed}"`;
}

function fallbackCodeForStatus(status: number): ErrorCode {
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 422 || status === 413) return 'VALIDATION_FAILED';
  if (status === 429) return 'RATE_LIMITED';
  return 'INTERNAL';
}

function normalizeProblem(status: number, data: unknown, fallbackTitle = '网络不太好，稍后再试'): Problem {
  if (data && typeof data === 'object' && typeof (data as Problem).title === 'string') {
    const p = data as Partial<Problem>;
    return {
      type: typeof p.type === 'string' ? p.type : 'about:blank',
      title: p.title!,
      status: typeof p.status === 'number' ? p.status : status,
      ...(typeof p.detail === 'string' ? { detail: p.detail } : {}),
      code: (p.code as ErrorCode) ?? fallbackCodeForStatus(status),
      ...(typeof p.request_id === 'string' ? { request_id: p.request_id } : {}),
    };
  }
  return {
    type: 'about:blank',
    title: fallbackTitle,
    status,
    code: fallbackCodeForStatus(status),
  };
}

function readHeaderInsensitive(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

const AUTH_EXEMPT_PATHS = new Set([
  '/auth/dev-login',
  '/auth/wechat/login',
  '/auth/password/login',
  '/auth/refresh',
]);

export function createMiniappClient(cfg: MiniappTransportConfig, externalSession?: SessionState) {
  const session: SessionState = externalSession ?? {
    token: null,
    refreshToken: null,
    me: null,
    activated: true,
    bigType: false,
  };
  const timeoutMs = Math.min(CLOUDRUN_TIMEOUT_MS, Math.max(1_000, cfg.timeoutMs ?? CLOUDRUN_TIMEOUT_MS));
  const apiBase = normalizeApiBase(cfg.apiBase);
  const getWx = cfg.getWx ?? (() => (globalThis as { wx?: WxGlobalLike }).wx);

  let cloudInitialized = false;
  let resolvedMode: Promise<'http' | 'mock'> | null = null;
  let refreshInFlight: Promise<boolean> | null = null;
  let lazyMock: ReturnType<typeof createMock> | null = null;
  const routeNameMap = new Map<RouteDef, RouteName>(
    (Object.keys(Routes) as RouteName[]).map((k) => [Routes[k], k]),
  );

  /**
   * cloudrun 模式下安全初始化 wx.cloud.init({ env, traceUser: true })：
   * - 防重复初始化（幂等）；
   * - 非微信环境（H5 / Node 单测无 wx.cloud）静默降级不抛异常。
   */
  function ensureCloudInitialized(): boolean {
    if (cfg.transport !== 'cloudrun') return false;
    if (cloudInitialized) return true;
    const wxObj = getWx();
    if (!wxObj?.cloud?.init) return false;
    if (!cfg.cloudEnv) return false;
    wxObj.cloud.init({ env: cfg.cloudEnv, traceUser: true });
    cloudInitialized = true;
    return true;
  }

  async function resolveApiMode(): Promise<'http' | 'mock'> {
    if (cfg.apiMode === 'mock') return 'mock';
    // cloudrun 模式明确走云托管容器，不探测 localhost:3000，避免冷启动误降级为本地 mock
    if (cfg.transport === 'cloudrun' || cfg.apiMode === 'http') return 'http';
    resolvedMode ??= cfg
      .httpRequest({
        url: apiBase + buildPath(Routes.health),
        method: 'GET',
        header: { accept: 'application/json' },
        timeout: 1200,
      })
      .then((r) => (r.statusCode === 200 ? ('http' as const) : ('mock' as const)))
      .catch(() => 'mock' as const);
    return resolvedMode;
  }

  function assertRequestWithinLimit(pathWithQuery: string, method: RouteDef['method'], body: unknown): void {
    const serializedBody = method === 'GET' ? '' : JSON.stringify(body ?? {});
    const totalBytes = utf8ByteLength(pathWithQuery) + utf8ByteLength(serializedBody);
    if (utf8ByteLength(serializedBody) > MAX_REQUEST_BYTES || totalBytes > MAX_REQUEST_BYTES) {
      throw new ApiError({
        type: 'about:blank',
        title: '发送内容过大',
        detail: '单次请求数据不能超过 100 KiB，请精简内容后重试',
        status: 413,
        code: 'VALIDATION_FAILED',
      });
    }
  }

  function parseAndValidateResponse(res: RawTransportRes): { status: number; data: unknown } {
    const status = res.statusCode;
    const contentLength = Number(readHeaderInsensitive(res.header, 'content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
      throw new ApiError({
        type: 'about:blank',
        title: '返回内容过大',
        detail: '服务响应超过微信云托管 1000 KiB 上限，请缩小查询范围或分页查看',
        status: 502,
        code: 'INTERNAL',
      });
    }

    if (status === 204 || res.data === undefined || res.data === null || res.data === '') {
      return { status, data: undefined };
    }

    if (typeof res.data === 'string') {
      if (utf8ByteLength(res.data) > MAX_RESPONSE_BYTES) {
        throw new ApiError({
          type: 'about:blank',
          title: '返回内容过大',
          detail: '服务响应超过微信云托管 1000 KiB 上限，请缩小查询范围或分页查看',
          status: 502,
          code: 'INTERNAL',
        });
      }
      try {
        return { status, data: JSON.parse(res.data) };
      } catch {
        throw new ApiError({
          type: 'about:blank',
          title: '响应数据异常',
          detail: '服务端返回内容无法解析或已被网关截断，请稍后重试',
          status: status >= 400 ? status : 502,
          code: 'INTERNAL',
        });
      }
    }

    const serialized = JSON.stringify(res.data);
    if (serialized && utf8ByteLength(serialized) > MAX_RESPONSE_BYTES) {
      throw new ApiError({
        type: 'about:blank',
        title: '返回内容过大',
        detail: '服务响应超过微信云托管 1000 KiB 上限，请缩小查询范围或分页查看',
        status: 502,
        code: 'INTERNAL',
      });
    }
    return { status, data: res.data };
  }

  function mapTransportFailure(err: unknown): never {
    if (err instanceof ApiError) throw err;
    const rawMsg =
      (err as { errMsg?: string; message?: string })?.errMsg ||
      (err as { message?: string })?.message ||
      String(err ?? '');
    const lower = rawMsg.toLowerCase();
    if (lower.includes('timeout') || rawMsg.includes('超时')) {
      throw new ApiError({
        type: 'about:blank',
        title: '请求超时',
        detail: '服务响应超过 14 秒，请稍后再试',
        status: 504,
        code: 'INTERNAL',
      });
    }
    if (
      lower.includes('max') ||
      lower.includes('too large') ||
      lower.includes('exceed') ||
      lower.includes('1048576') ||
      lower.includes('1024000') ||
      rawMsg.includes('超过')
    ) {
      throw new ApiError({
        type: 'about:blank',
        title: '返回内容过大',
        detail: '服务响应超过微信云托管 1000 KiB 上限，请缩小查询范围或分页查看',
        status: 502,
        code: 'INTERNAL',
      });
    }
    throw new ApiError({
      type: 'about:blank',
      title: '网络不太好，稍后再试',
      detail: rawMsg || undefined,
      status: 503,
      code: 'INTERNAL',
    });
  }

  async function dispatchRemote(
    pathWithQuery: string,
    method: RouteDef['method'],
    headers: Record<string, string>,
    body: unknown,
  ): Promise<{ status: number; data: unknown }> {
    assertRequestWithinLimit(pathWithQuery, method, body);
    const payload = method === 'GET' ? undefined : (body ?? {});

    try {
      if (cfg.transport === 'cloudrun') {
        if (!cfg.cloudEnv) {
          throw new ApiError({
            type: 'about:blank',
            title: '云托管配置缺失',
            detail: '未配置微信云托管环境 ID（TARO_APP_CLOUD_ENV）',
            status: 500,
            code: 'INTERNAL',
          });
        }
        if (!cfg.cloudService) {
          throw new ApiError({
            type: 'about:blank',
            title: '云托管配置缺失',
            detail: '未配置微信云托管服务名（TARO_APP_CLOUD_SERVICE）',
            status: 500,
            code: 'INTERNAL',
          });
        }
        ensureCloudInitialized();
        const wxObj = getWx();
        if (!wxObj?.cloud?.callContainer) {
          throw new ApiError({
            type: 'about:blank',
            title: '当前环境不支持云托管调用',
            detail: '请在微信开发者工具或微信真机中打开，或切换为 http 传输模式',
            status: 500,
            code: 'INTERNAL',
          });
        }
        const cloudHeaders: Record<string, string> = {
          'X-WX-SERVICE': cfg.cloudService,
          ...headers,
        };
        const res = await wxObj.cloud.callContainer({
          config: { env: cfg.cloudEnv },
          path: pathWithQuery,
          method,
          header: cloudHeaders,
          ...(payload !== undefined ? { data: payload } : {}),
          timeout: timeoutMs,
        });
        return parseAndValidateResponse(res);
      }

      const res = await cfg.httpRequest({
        url: apiBase + pathWithQuery,
        method,
        header: headers,
        ...(payload !== undefined ? { data: payload } : {}),
        timeout: timeoutMs,
      });
      return parseAndValidateResponse(res);
    } catch (err) {
      return mapTransportFailure(err);
    }
  }

  async function tryRefreshSession(): Promise<boolean> {
    if (!session.refreshToken) return false;
    if (refreshInFlight) return refreshInFlight;

    const currentRefresh = session.refreshToken;
    refreshInFlight = (async () => {
      try {
        const refreshPath = normalizeContainerPath('/auth/refresh');
        const refreshHeaders: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'application/json, application/problem+json',
          [HeaderNames.idempotency]: newUuid(),
        };
        const { status, data } = await dispatchRemote(refreshPath, 'POST', refreshHeaders, {
          refresh_token: currentRefresh,
        });
        if (status >= 200 && status < 300 && data && typeof (data as TokenPair).access_token === 'string') {
          const pair = data as TokenPair;
          session.token = pair.access_token;
          session.refreshToken = pair.refresh_token ?? null;
          if (typeof pair.activated === 'boolean') {
            session.activated = pair.activated;
          }
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        refreshInFlight = null;
      }
    })();

    return refreshInFlight;
  }

  function clearExpiredSession(): void {
    const hadCredentials = Boolean(session.token || session.refreshToken || session.me);
    session.token = null;
    session.refreshToken = null;
    session.me = null;
    if (hadCredentials) {
      cfg.onAuthExpired?.();
    }
  }

  async function api<T>(route: RouteDef, opts: CallOpts = {}): Promise<T> {
    if ((await resolveApiMode()) === 'mock') {
      lazyMock ??= createMock();
      await new Promise((r) => setTimeout(r, 120));
      const cleanQuery = Object.fromEntries(
        Object.entries(opts.query ?? {}).filter(([, v]) => v !== undefined && v !== ''),
      ) as Record<string, string | number>;
      const { status, body: data } = lazyMock.call(routeNameMap.get(route)!, {
        token: session.token,
        purpose: opts.purpose ?? route.purpose,
        params: opts.params,
        query: cleanQuery,
        body: opts.body,
      });
      if (status >= 400) {
        if (status === 401) clearExpiredSession();
        throw new ApiError(normalizeProblem(status, data));
      }
      return data as T;
    }

    const basePath = buildPath(route, opts.params);
    const pathWithQuery = normalizeContainerPath(basePath, opts.query);
    const idempotencyKey = route.method !== 'GET' ? (opts.idempotencyKey ?? newUuid()) : undefined;
    const ifMatchHeader = formatIfMatch(opts.ifMatch);
    const purposeCode = opts.purpose ?? route.purpose;

    const buildHeaders = (): Record<string, string> => {
      const h: Record<string, string> = {
        accept: 'application/json, application/problem+json',
        ...(opts.headers ?? {}),
      };
      if (route.method !== 'GET') {
        h['content-type'] = 'application/json';
      }
      if (session.token) {
        h[HeaderNames.auth] = `Bearer ${session.token}`;
      }
      if (purposeCode) {
        h[HeaderNames.purpose] = purposeCode;
      }
      if (ifMatchHeader !== undefined) {
        h['if-match'] = ifMatchHeader;
      }
      if (idempotencyKey) {
        h[HeaderNames.idempotency] = idempotencyKey;
      }
      return h;
    };

    let { status, data } = await dispatchRemote(pathWithQuery, route.method, buildHeaders(), opts.body);

    if (status === 401 && !AUTH_EXEMPT_PATHS.has(route.path) && session.refreshToken) {
      const refreshed = await tryRefreshSession();
      if (refreshed) {
        ({ status, data } = await dispatchRemote(pathWithQuery, route.method, buildHeaders(), opts.body));
      }
    }

    if (status >= 400) {
      if (status === 401 && !AUTH_EXEMPT_PATHS.has(route.path)) {
        clearExpiredSession();
      }
      throw new ApiError(normalizeProblem(status, data));
    }

    return data as T;
  }

  return {
    session,
    api,
    apiMode: resolveApiMode,
    ensureCloudInitialized,
  };
}
