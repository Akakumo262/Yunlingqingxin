import Taro from '@tarojs/taro';
import type { Me, TokenPair } from '@yunling/contracts';
import { Routes } from '@yunling/contracts';
import { ApiError, createMiniappClient, newUuid } from './transport';
import type { CallOpts, SessionState } from './transport';

export { ApiError };
export type { CallOpts };

/** 会话只放内存：Token 不写入 Storage，重新打开小程序即重新登录 */
export const session: SessionState = {
  token: null,
  refreshToken: null,
  me: null,
  activated: true,
  bigType: false,
};

const client = createMiniappClient(
  {
    transport: API_TRANSPORT,
    apiMode: API_MODE,
    apiBase: API_BASE,
    cloudEnv: CLOUD_ENV,
    cloudService: CLOUD_SERVICE,
    httpRequest: (req) =>
      Taro.request({
        url: req.url,
        method: req.method as 'GET',
        header: req.header,
        data: req.data,
        timeout: req.timeout,
      }),
    onAuthExpired: () => {
      Taro.reLaunch({ url: '/pages/login/index' });
    },
  },
  session,
);

export const ensureCloudRunInitialized = client.ensureCloudInitialized;
export const apiMode = client.apiMode;
export const api = client.api;

async function completeLogin(pair: TokenPair): Promise<Me> {
  session.token = pair.access_token;
  session.refreshToken = pair.refresh_token ?? null;
  session.activated = pair.activated;
  session.me = await api<Me>(Routes.me);
  return session.me;
}

/** 演示账号登录 */
export async function loginAs(account: string): Promise<Me> {
  const pair = await api<TokenPair>(Routes.authDevLogin, { body: { account } });
  return completeLogin(pair);
}

/** 微信真机登录入口：Taro.login 拿 code 后换取 JWT + refresh_token */
export async function loginWithWechat(code: string): Promise<Me> {
  const pair = await api<TokenPair>(Routes.authWechatLogin, { body: { code } });
  return completeLogin(pair);
}

export function logout() {
  session.token = null;
  session.refreshToken = null;
  session.me = null;
  Taro.reLaunch({ url: '/pages/login/index' });
}

/** 统一的失败提示；遇到未授权功能（CONSENT_REQUIRED）提供一键前往“隐私与授权” */
export const fail = (e: unknown) => {
  if (e instanceof ApiError && e.problem.code === 'CONSENT_REQUIRED') {
    Taro.showModal({
      title: e.problem.title || '需要先打开这项授权',
      content: e.problem.detail || '可以在“隐私与授权”里随时打开或关闭。',
      confirmText: '去打开',
      cancelText: '先不用',
    }).then((r) => {
      if (r.confirm) Taro.navigateTo({ url: '/pages/privacy/index' });
    });
    return;
  }
  Taro.showToast({
    title: (e as Error).message?.slice(0, 40) || '没有成功，请再试一次',
    icon: 'none',
    duration: 2600,
  });
};

export const newClientId = newUuid;
