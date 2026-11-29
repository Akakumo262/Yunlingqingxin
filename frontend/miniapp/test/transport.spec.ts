import test from 'node:test';
import assert from 'node:assert/strict';
import { HeaderNames, Purpose, Routes } from '@yunling/contracts';
import {
  ApiError,
  CLOUDRUN_TIMEOUT_MS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  RawHttpReq,
  RawTransportRes,
  WxCloudCallContainerOptions,
  createMiniappClient,
  formatIfMatch,
  normalizeApiBase,
  normalizeContainerPath,
  utf8ByteLength,
} from '../src/services/transport';

test('helpers normalize API_BASE, container path, query filters, If-Match, and UTF-8 bytes', () => {
  assert.equal(normalizeApiBase('http://localhost:3000/'), 'http://localhost:3000');
  assert.equal(normalizeApiBase('https://api.example.cn/api/v1/'), 'https://api.example.cn');
  assert.equal(
    normalizeContainerPath('/contents', { channel: '', limit: 10, cursor: undefined, q: '考试' }),
    `/api/v1/contents?limit=10&q=${encodeURIComponent('考试')}`,
  );
  assert.equal(normalizeContainerPath('/api/v1//health'), '/api/v1/health');
  assert.equal(formatIfMatch(1), '"1"');
  assert.equal(formatIfMatch('"2"'), '"2"');
  assert.equal(formatIfMatch('W/"3"'), 'W/"3"');
  assert.equal(utf8ByteLength('云岭'), 6);
});

test('http mode sends API_BASE + query, timeout=14000, full headers, 201 body, and problem+json errors', async () => {
  const captured: RawHttpReq[] = [];
  const client = createMiniappClient({
    transport: 'http',
    apiMode: 'http',
    apiBase: 'https://demo.example.cn/api/v1/',
    cloudEnv: '',
    cloudService: 'yunling-api',
    httpRequest: async (req) => {
      captured.push(req);
      if (req.url.includes('/check-ins') && req.method === 'POST') {
        return {
          statusCode: 201,
          data: { id: 'ci-1', mood: 'good', created_at: '2026-11-29T00:00:00.000Z' },
        };
      }
      if (req.url.includes('/contents?')) {
        return {
          statusCode: 200,
          data: { items: [], next_cursor: null },
        };
      }
      return {
        statusCode: 403,
        data: {
          type: 'https://errors.yunling.local/consent-required',
          title: '需要先同意“AI 成长助手”',
          detail: '可以在“我的—隐私与授权”里打开',
          status: 403,
          code: 'CONSENT_REQUIRED',
        },
      };
    },
  });

  client.session.token = 'jwt-student-01';

  const created = await client.api<{ id: string }>(Routes.checkInCreate, {
    body: { mood: 'good' },
    ifMatch: 3,
    idempotencyKey: 'idem-fixed-01',
  });
  assert.equal(created.id, 'ci-1');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, 'https://demo.example.cn/api/v1/check-ins');
  assert.equal(captured[0].timeout, CLOUDRUN_TIMEOUT_MS);
  assert.equal(captured[0].header[HeaderNames.auth], 'Bearer jwt-student-01');
  assert.equal(captured[0].header[HeaderNames.purpose], Purpose.growth);
  assert.equal(captured[0].header['if-match'], '"3"');
  assert.equal(captured[0].header[HeaderNames.idempotency], 'idem-fixed-01');
  assert.equal(captured[0].header['X-WX-SERVICE'], undefined);

  await client.api(Routes.contentFeed, { query: { channel: '', limit: 10, cursor: undefined } });
  assert.equal(captured[1].url, 'https://demo.example.cn/api/v1/contents?limit=10');
  assert.equal(captured[1].data, undefined);

  await assert.rejects(
    () => client.api(Routes.aiChat, { body: { message: '你好' } }),
    (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.problem.status, 403);
      assert.equal(err.problem.code, 'CONSENT_REQUIRED');
      assert.match(err.message, /隐私与授权/);
      return true;
    },
  );
});

test('cloudrun mode initializes wx.cloud once, degrades safely without wx, and sends X-WX-SERVICE + path + timeout<=14000', async () => {
  // 1) 非微信环境（无 wx.cloud）初始化绝不崩溃
  const noWxClient = createMiniappClient({
    transport: 'cloudrun',
    apiMode: 'auto',
    apiBase: 'http://localhost:3000',
    cloudEnv: 'prod-env-01',
    cloudService: 'yunling-api',
    getWx: () => undefined,
    httpRequest: async () => {
      throw new Error('httpRequest must NOT be called in cloudrun mode');
    },
  });
  assert.equal(noWxClient.ensureCloudInitialized(), false);
  assert.equal(await noWxClient.apiMode(), 'http');

  // 2) 微信环境：防重复 init + callContainer 参数透传
  const initCalls: Array<{ env?: string; traceUser?: boolean }> = [];
  const containerCalls: WxCloudCallContainerOptions[] = [];
  const cloudClient = createMiniappClient({
    transport: 'cloudrun',
    apiMode: 'auto',
    apiBase: 'http://localhost:3000',
    cloudEnv: 'prod-env-01',
    cloudService: 'yunling-svc',
    getWx: () => ({
      cloud: {
        init: (opts) => initCalls.push(opts),
        callContainer: async (opts) => {
          containerCalls.push(opts);
          return {
            statusCode: 200,
            data: JSON.stringify({ items: [{ id: 'n1' }], unread: 1 }),
          };
        },
      },
    }),
    httpRequest: async () => {
      throw new Error('httpRequest must NOT be called in cloudrun mode');
    },
  });

  assert.equal(cloudClient.ensureCloudInitialized(), true);
  assert.equal(cloudClient.ensureCloudInitialized(), true);
  assert.equal(initCalls.length, 1);
  assert.deepEqual(initCalls[0], { env: 'prod-env-01', traceUser: true });

  cloudClient.session.token = 'jwt-cloud-01';
  const res = await cloudClient.api<{ unread: number }>(Routes.noteReply, {
    params: { id: 'note-9' },
    body: { text: '收到，谢谢老师' },
    ifMatch: 2,
  });
  assert.equal(res.unread, 1);
  assert.equal(containerCalls.length, 1);
  assert.deepEqual(containerCalls[0].config, { env: 'prod-env-01' });
  assert.equal(containerCalls[0].path, '/api/v1/notes/note-9/reply');
  assert.equal(containerCalls[0].method, 'POST');
  assert.equal(containerCalls[0].timeout, CLOUDRUN_TIMEOUT_MS);
  assert.ok(containerCalls[0].timeout <= 14_000);
  assert.equal(containerCalls[0].header['X-WX-SERVICE'], 'yunling-svc');
  assert.equal(containerCalls[0].header[HeaderNames.auth], 'Bearer jwt-cloud-01');
  assert.equal(containerCalls[0].header[HeaderNames.purpose], Purpose.growth);
  assert.equal(containerCalls[0].header['if-match'], '"2"');
  assert.ok(containerCalls[0].header[HeaderNames.idempotency]);
});

test('enforces <=100KiB request payload guard and <=1000KiB response / timeout handling', async () => {
  let networkCalled = false;
  const client = createMiniappClient({
    transport: 'cloudrun',
    apiMode: 'http',
    apiBase: 'http://localhost:3000',
    cloudEnv: 'prod-env-01',
    cloudService: 'yunling-svc',
    getWx: () => ({
      cloud: {
        init: () => undefined,
        callContainer: async (opts): Promise<RawTransportRes> => {
          networkCalled = true;
          if (opts.path.includes('/search')) {
            return {
              statusCode: 200,
              data: 'x'.repeat(MAX_RESPONSE_BYTES + 128),
            };
          }
          throw { errMsg: 'cloud.callContainer:fail request timeout' };
        },
      },
    }),
    httpRequest: async () => {
      throw new Error('unused');
    },
  });

  // 超过 100 KiB 的请求必须在本地直接拦截，绝不盲发给云托管网关
  const hugeMessage = '云'.repeat(Math.ceil((MAX_REQUEST_BYTES + 1024) / 3));
  await assert.rejects(
    () => client.api(Routes.aiChat, { body: { message: hugeMessage } }),
    (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.problem.status, 413);
      assert.match(err.message, /100 KiB/);
      return true;
    },
  );
  assert.equal(networkCalled, false);

  // 超过 1000 KiB 的响应给出可读中文提示
  await assert.rejects(
    () => client.api(Routes.searchAll, { query: { q: '测试' } }),
    (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.problem.status, 502);
      assert.match(err.message, /1000 KiB/);
      return true;
    },
  );
  assert.equal(networkCalled, true);

  // 超时错误转换为可读中文错误
  await assert.rejects(
    () => client.api(Routes.me),
    (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.problem.status, 504);
      assert.match(err.message, /14 秒|超时/);
      return true;
    },
  );
});

test('401 auto refresh_token coalesces concurrent requests and retries cleanly in both http and cloudrun modes', async () => {
  for (const mode of ['http', 'cloudrun'] as const) {
    let refreshCount = 0;
    let expiredCount = 0;
    const seenCalls: Array<{ path: string; auth?: string; wxSvc?: string; purpose?: string; ifMatch?: string }> = [];

    const handleCall = async (
      path: string,
      header: Record<string, string>,
      data: unknown,
    ): Promise<RawTransportRes> => {
      seenCalls.push({
        path,
        auth: header[HeaderNames.auth],
        wxSvc: header['X-WX-SERVICE'],
        purpose: header[HeaderNames.purpose],
        ifMatch: header['if-match'],
      });

      if (path === '/api/v1/auth/refresh') {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        const body = data as { refresh_token?: string };
        if (body?.refresh_token === 'rt-valid-1') {
          return {
            statusCode: 200,
            data: {
              access_token: 'jwt-fresh-2',
              refresh_token: 'rt-valid-2',
              expires_in: 900,
              activated: true,
            },
          };
        }
        return {
          statusCode: 401,
          data: { type: 'about:blank', title: '刷新令牌已失效', status: 401, code: 'UNAUTHENTICATED' },
        };
      }

      if (header[HeaderNames.auth] !== 'Bearer jwt-fresh-2') {
        return {
          statusCode: 401,
          data: { type: 'about:blank', title: '登录已过期', status: 401, code: 'UNAUTHENTICATED' },
        };
      }

      return {
        statusCode: 200,
        data: { ok: true, path },
      };
    };

    const client = createMiniappClient({
      transport: mode,
      apiMode: 'http',
      apiBase: 'http://localhost:3000',
      cloudEnv: 'env-test',
      cloudService: 'svc-test',
      onAuthExpired: () => {
        expiredCount += 1;
      },
      httpRequest: async (req) => handleCall(req.url.replace('http://localhost:3000', ''), req.header, req.data),
      getWx: () => ({
        cloud: {
          init: () => undefined,
          callContainer: async (opts) => handleCall(opts.path, opts.header, opts.data),
        },
      }),
    });

    client.session.token = 'jwt-expired-1';
    client.session.refreshToken = 'rt-valid-1';

    // 并发触发两个过期请求：只允许发一次 /auth/refresh，避免误触发 RefreshTokenFamily 重放熔断
    const [r1, r2] = await Promise.all([
      client.api<{ ok: boolean }>(Routes.homeGet, { ifMatch: 5 }),
      client.api<{ ok: boolean }>(Routes.passportGet),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(refreshCount, 1, `Expected single-flight refresh in ${mode} mode`);
    assert.equal(client.session.token, 'jwt-fresh-2');
    assert.equal(client.session.refreshToken, 'rt-valid-2');
    assert.equal(expiredCount, 0);

    const retriedHome = seenCalls.find((c) => c.path === '/api/v1/home' && c.auth === 'Bearer jwt-fresh-2');
    assert.ok(retriedHome);
    assert.equal(retriedHome.purpose, Purpose.growth);
    assert.equal(retriedHome.ifMatch, '"5"');
    if (mode === 'cloudrun') {
      assert.equal(retriedHome.wxSvc, 'svc-test');
    }

    // 当 refresh_token 也失效时：清空会话并触发登录跳回
    client.session.token = 'jwt-expired-2';
    client.session.refreshToken = 'rt-revoked';
    await assert.rejects(() => client.api(Routes.homeGet), ApiError);
    assert.equal(client.session.token, null);
    assert.equal(client.session.refreshToken, null);
    assert.equal(expiredCount, 1);
  }
});
