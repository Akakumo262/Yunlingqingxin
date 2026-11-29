import { API_PREFIX, HeaderNames, Problem, RouteDef, RouteName, Routes, TokenPair, buildPath } from '@yunling/contracts';
import { useAuth } from '@/store/auth';

export class ApiError extends Error {
  constructor(public readonly problem: Problem) {
    super(problem.detail ? `${problem.title}：${problem.detail}` : problem.title);
  }
}

export interface CallOpts {
  params?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  ifMatch?: number | string;
  headers?: Record<string, string>;
}

/**
 * 数据来源由 VITE_API_MODE 决定：
 *   auto（默认）— 3000 端口有后端就连后端，没有就用内置演示数据
 *   http        — 只连后端
 *   mock        — 只用内置演示数据
 */
const MODE = (import.meta.env.VITE_API_MODE as 'auto' | 'http' | 'mock' | undefined) ?? 'auto';
/** 模拟后端按需加载：连上真实后端时，这部分代码和演示数据都不会下载 */
let mock: Promise<import('@yunling/contracts/mock').Mock> | null = null;
const getMock = () => (mock ??= import('@yunling/contracts/mock').then((m) => m.createMock()));
const nameOf = new Map<RouteDef, RouteName>((Object.keys(Routes) as RouteName[]).map((k) => [Routes[k], k]));

let resolved: Promise<'http' | 'mock'> | null = null;
export function apiMode(): Promise<'http' | 'mock'> {
  if (MODE !== 'auto') return Promise.resolve(MODE);
  resolved ??= fetch(buildPath(Routes.health), { signal: AbortSignal.timeout(900) })
    .then((r) => (r.ok ? 'http' : 'mock'))
    .catch(() => 'mock' as const);
  return resolved;
}

function formatIfMatch(ifMatch?: number | string): string | undefined {
  if (ifMatch === undefined) return undefined;
  if (typeof ifMatch === 'number') return `"${ifMatch}"`;
  const trimmed = ifMatch.trim();
  if (!trimmed) return trimmed;
  return /^(?:W\/)?".*"$/.test(trimmed) ? trimmed : `"${trimmed}"`;
}

const AUTH_EXEMPT_PATHS = new Set(['/auth/dev-login', '/auth/wechat/login', '/auth/password/login']);
let refreshInFlight: Promise<boolean> | null = null;

async function tryRefreshWebSession(): Promise<boolean> {
  const { refreshToken, setToken } = useAuth.getState();
  if (!refreshToken) return false;
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    try {
      const res = await fetch(`${API_PREFIX}/auth/refresh`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [HeaderNames.idempotency]: crypto.randomUUID(),
        },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      if (!res.ok) return false;
      const pair = (await res.json().catch(() => null)) as TokenPair | null;
      if (!pair?.access_token) return false;
      setToken(pair.access_token, pair.refresh_token ?? null);
      return true;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

/** 唯一的请求入口：api<Page<AlertItem>>(Routes.alertList)。目的码、鉴权头、乐观锁、幂等键与自动续期统一处理。 */
export async function api<T>(route: RouteDef, opts: CallOpts = {}): Promise<T> {
  const query = Object.fromEntries(Object.entries(opts.query ?? {}).filter(([, v]) => v !== undefined && v !== '')) as Record<string, string | number>;
  let status: number, data: unknown;

  if ((await apiMode()) === 'mock') {
    const token = useAuth.getState().token;
    await new Promise((r) => setTimeout(r, 120)); // 留一点加载感，避免界面“瞬移”
    ({ status, body: data } = (await getMock()).call(nameOf.get(route)!, { token, purpose: route.purpose, params: opts.params, query, body: opts.body }));
    if (status >= 400) {
      if (status === 401 && token) useAuth.getState().logout();
      throw new ApiError((data as Problem) ?? { type: 'about:blank', title: '网络异常，请稍后再试', status, code: 'INTERNAL' });
    }
    return data as T;
  }

  const qs = new URLSearchParams(query as Record<string, string>).toString();
  const url = buildPath(route, opts.params) + (qs ? `?${qs}` : '');
  const idempotency = route.method !== 'GET' ? crypto.randomUUID() : undefined;
  const ifMatchHeader = formatIfMatch(opts.ifMatch);

  const sendOnce = async () => {
    const token = useAuth.getState().token;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (token) headers[HeaderNames.auth] = `Bearer ${token}`;
    if (route.purpose) headers[HeaderNames.purpose] = route.purpose;
    if (ifMatchHeader !== undefined) headers['if-match'] = ifMatchHeader;
    if (route.method !== 'GET') {
      headers['content-type'] = 'application/json';
      headers[HeaderNames.idempotency] = idempotency!;
    }
    const res = await fetch(url, {
      method: route.method,
      headers,
      body: route.method === 'GET' ? undefined : JSON.stringify(opts.body ?? {}),
    });
    const parsed = res.status === 204 ? undefined : await res.json().catch(() => null);
    return { status: res.status, data: parsed, hadToken: Boolean(token) };
  };

  let res = await sendOnce();
  if (res.status === 401 && !AUTH_EXEMPT_PATHS.has(route.path) && useAuth.getState().refreshToken) {
    if (await tryRefreshWebSession()) {
      res = await sendOnce();
    }
  }
  status = res.status;
  data = res.data;

  if (status >= 400) {
    if (status === 401 && !AUTH_EXEMPT_PATHS.has(route.path) && (res.hadToken || useAuth.getState().token)) {
      useAuth.getState().logout();
    }
    throw new ApiError((data as Problem) ?? { type: 'about:blank', title: '网络异常，请稍后再试', status, code: 'INTERNAL' });
  }
  return data as T;
}
