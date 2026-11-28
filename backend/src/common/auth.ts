import { CanActivate, ExecutionContext, Injectable, SetMetadata, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as jwt from 'jsonwebtoken';
import { HeaderNames, JwtClaims, PurposeCode, Role, RouteDef } from '@yunling/contracts';
import { config } from '../config';
import { Problem } from './problem';
import { AuditService } from './audit';

const ROUTE_KEY = 'yl:route';

export const Guarded = (route: RouteDef) => SetMetadata(ROUTE_KEY, route);

export interface AuthTokenClaims extends JwtClaims {
  account: string;
  tenant_id?: string;
  purposes?: PurposeCode[];
}

export interface AuthUser extends AuthTokenClaims {
  activePurpose?: PurposeCode;
}

export function verifyAccessToken(rawHeader: string | undefined, secret = config.jwtSecret): AuthUser {
  if (!rawHeader?.startsWith('Bearer ')) {
    throw new Problem(401, 'UNAUTHENTICATED', '未登录');
  }
  const token = rawHeader.slice(7).trim();
  if (!token || token.startsWith('mock.')) {
    throw new Problem(401, 'UNAUTHENTICATED', '无效的访问令牌');
  }
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as Record<string, unknown>;
    const tid = String(decoded.tid ?? decoded.tenant_id ?? '');
    const account = String(decoded.account ?? '');
    const sub = String(decoded.sub ?? '');
    const jti = String(decoded.jti ?? '');
    const roles = Array.isArray(decoded.roles) ? (decoded.roles as Role[]) : [];
    const purpose = Array.isArray(decoded.purpose)
      ? (decoded.purpose as PurposeCode[])
      : Array.isArray(decoded.purposes)
        ? (decoded.purposes as PurposeCode[])
        : [];
    if (!sub || !tid || !account || !jti) {
      throw new Problem(401, 'UNAUTHENTICATED', '令牌载荷不完整');
    }
    return {
      sub,
      tid,
      tenant_id: tid,
      account,
      roles,
      purpose,
      purposes: purpose,
      jti,
    };
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem(401, 'UNAUTHENTICATED', '登录已过期或签名无效');
  }
}

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => ctx.switchToHttp().getRequest().user);

/**
 * 全局守卫：认证（严格锁定 HS256，禁绝 mock. 头绕过）→ RBAC → 目的码 → 拒绝审计留痕。
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly audit: AuditService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const route = this.reflector.get<RouteDef | undefined>(ROUTE_KEY, ctx.getHandler());
    const req = ctx.switchToHttp().getRequest();
    if (!route) throw new Problem(403, 'FORBIDDEN', '接口未声明权限');
    if (route.roles === 'public') return true;

    const rawAuth = Array.isArray(req.headers[HeaderNames.auth]) ? req.headers[HeaderNames.auth][0] : req.headers[HeaderNames.auth];
    const user = verifyAccessToken(rawAuth);
    const sentPurpose = (Array.isArray(req.headers[HeaderNames.purpose]) ? req.headers[HeaderNames.purpose][0] : req.headers[HeaderNames.purpose]) as PurposeCode | undefined;

    const deny = async (code: 'FORBIDDEN' | 'PURPOSE_DENIED', title: string, detail?: string): Promise<never> => {
      await this.audit.recordPersistent(
        {
          user: { ...user, activePurpose: sentPurpose },
          action: `${route.method} ${route.path}`,
          resourceType: route.path.split('/')[1] || 'route',
          result: 'deny',
          requestId: req.id,
        },
        { tenantId: user.tid, account: user.account },
      );
      throw new Problem(403, code, title, detail);
    };

    if (route.roles.length && !route.roles.some((r) => user.roles.includes(r))) {
      return deny('FORBIDDEN', '当前角色无权访问');
    }

    if (route.purpose) {
      if (sentPurpose !== route.purpose || !user.purpose.includes(sentPurpose)) {
        return deny('PURPOSE_DENIED', '目的码不允许', `该接口要求 ${route.purpose}，当前为 ${sentPurpose ?? '未携带'}`);
      }
      user.activePurpose = sentPurpose;
    }
    req.user = user;
    return true;
  }
}
