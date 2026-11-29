import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import * as jwt from 'jsonwebtoken';
import { createMock, fixtures, type MockRequest } from '@yunling/contracts/dist/mock';
import {
  API_PREFIX,
  CheckInCreateReq,
  HeaderNames,
  matchRoute,
  Routes,
  type Notice,
  type PurposeCode,
  type Role,
  type RouteDef,
  type RouteName,
} from '@yunling/contracts';
import { z } from 'zod';
import { config } from '../config';
import { AuditService } from '../common/audit';
import { verifyAccessToken, type AuthTokenClaims, type AuthUser } from '../common/auth';
import { CryptoEnvelopeService } from '../common/crypto-envelope';
import { DirectoryRepository, type DirectoryUserRow } from '../common/directory';
import { NotificationService } from '../common/notifications';
import { PassportStampService } from '../common/passport-stamp';
import { formatProblemBody, parseZod, Problem } from '../common/problem';
import { RefreshTokenFamily } from '../common/refresh-token-family';
import { withTenantConnection, type TenantCtx } from './db';
import { CheckInRepository } from '../modules/check-in/check-in.repository';
import { CheckInService, type CheckInActor } from '../modules/check-in/check-in.service';
import { IdentityDailyRepository, IdentityDailyService } from '../modules/identity-daily/identity-daily.service';
import { AssessmentRepository } from '../modules/assessment/assessment.repository';
import { AssessmentService } from '../modules/assessment/assessment.service';
import { SafetyAlertsRepository } from '../modules/safety-alerts/safety-alerts.repository';
import { SafetyAlertsService } from '../modules/safety-alerts/safety-alerts.service';
import { CasesReferralsRepository } from '../modules/cases-referrals/cases-referrals.repository';
import { CasesReferralsService } from '../modules/cases-referrals/cases-referrals.service';
import { ContentCareerRepository } from '../modules/content-career/content-career.repository';
import { ContentCareerService } from '../modules/content-career/content-career.service';
import { AiCompanionRepository } from '../modules/ai-companion/ai-companion.repository';
import { AiCompanionService, PublishedKnowledgeRetriever } from '../modules/ai-companion/ai-companion.service';
import { GrowthCirclesRepository } from '../modules/growth-circles/growth-circles.repository';
import { GrowthCirclesService } from '../modules/growth-circles/growth-circles.service';
import { PlansActivitiesRepository } from '../modules/plans-activities/plans-activities.repository';
import { PlansActivitiesService } from '../modules/plans-activities/plans-activities.service';
import { CollabFollowupRepository } from '../modules/collab-followup/collab-followup.repository';
import { CollabFollowupService } from '../modules/collab-followup/collab-followup.service';
import { GovOrgRegionRepository } from '../modules/gov-org-region/gov-org-region.repository';
import { GovOrgRegionService } from '../modules/gov-org-region/gov-org-region.service';

type JsonRecord = Record<string, unknown>;
export type RuntimeRequest = {
  id?: string;
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, unknown>;
  body?: unknown;
};

const RefreshSessionReq = z.object({
  refresh_token: z.string().min(8),
  tenant_id: z.string().min(1).optional(),
});

const AUTH_ROUTES = new Set<RouteName>(['authDevLogin', 'authPasswordLogin', 'authWechatLogin']);
const IDENTITY_DAILY_ROUTES = new Set<RouteName>([
  'authDevLogin',
  'authWechatLogin',
  'authPasswordLogin',
  'authActivate',
  'authGuardianBind',
  'me',
  'consentGrant',
  'consentRevoke',
  'mePrivacy',
  'homeGet',
  'passportGet',
  'passportAddRecord',
  'passportUpdate',
  'guardianSummary',
  'guardianTaskDone',
  'noticeList',
  'noticeRead',
  'noticeReadAll',
]);
const ASSESSMENT_ROUTES = new Set<RouteName>([
  'instrumentList',
  'assessmentStart',
  'assessmentSubmit',
  'assessmentReport',
  'assessmentHistory',
  'assessmentOverview',
]);
const SAFETY_ROUTES = new Set<RouteName>([
  'signalCreate',
  'alertList',
  'alertAck',
  'alertEscalate',
  'alertDismiss',
  'observationCreate',
  'classBoard',
  'studentCard',
  'talkScripts',
  'helpRequests',
  'riskRuleList',
  'riskRuleUpdate',
  'supervisionList',
]);
const CASES_REFERRALS_ROUTES = new Set<RouteName>([
  'caseCreate',
  'caseList',
  'caseGet',
  'caseUpdate',
  'caseIntervention',
  'caseRefer',
  'referralList',
  'referralAccept',
  'referralFeedback',
]);
const CONTENT_CAREER_ROUTES = new Set<RouteName>([
  'contentFeed',
  'contentGet',
  'contentCreate',
  'contentReviewQueue',
  'contentReview',
  'careerCards',
  'searchAll',
  'contentFavorite',
  'favoriteList',
  'contentComplete',
  'contentFeedback',
  'collectionList',
  'collectionGet',
  'contentAdminList',
]);
const AI_COMPANION_ROUTES = new Set<RouteName>(['aiChat']);
const GROWTH_CIRCLES_ROUTES = new Set<RouteName>([
  'circleList',
  'postList',
  'postCreate',
  'postReport',
  'moderationQueue',
  'postModerate',
  'postLike',
]);
const PLANS_ACTIVITIES_ROUTES = new Set<RouteName>([
  'planList',
  'planJoin',
  'planQuit',
  'planStepDone',
  'microActionDone',
  'activityList',
  'activityGet',
  'activitySignup',
  'activityCancel',
  'activityCheckIn',
  'activityReflect',
  'activityCreate',
  'activityRoster',
  'activityWitness',
]);
const COLLAB_FOLLOWUP_ROUTES = new Set<RouteName>([
  'appointmentSlots',
  'appointmentCreate',
  'appointmentList',
  'appointmentConfirm',
  'appointmentCancel',
  'noteList',
  'noteCreate',
  'noteReply',
  'classPush',
  'classPushList',
  'followUps',
]);
const GOV_ORG_REGION_ROUTES = new Set<RouteName>([
  'institutionList',
  'institutionApply',
  'institutionApplications',
  'institutionReview',
  'regionReport',
  'regionDocument',
  'tenantList',
  'rosterPreview',
  'rosterCommit',
  'announcementList',
  'announcementCreate',
]);
const SENSITIVE_READS = new Set<RouteName>([
  'alertList',
  'classBoard',
  'studentCard',
  'caseList',
  'caseGet',
  'assessmentReport',
  'referralList',
  'regionReport',
  'assessmentOverview',
  'activityRoster',
  'followUps',
  'accessGrantList',
  'exportList',
  'regionDocument',
]);
const JSON_NULL = JSON.stringify(null);

@Injectable()
export class RuntimeService implements OnModuleDestroy {
  private readonly mock = createMock();
  public readonly pool: Pool | null;
  public readonly crypto: CryptoEnvelopeService;
  public readonly audit: AuditService;
  public readonly directory: DirectoryRepository;
  public readonly notifications: NotificationService;
  public readonly passportStamp: PassportStampService;
  public readonly refreshTokens: RefreshTokenFamily;

  public readonly checkInService: CheckInService;
  public readonly identityDailyService: IdentityDailyService;
  public readonly assessmentService: AssessmentService;
  public readonly safetyAlertsService: SafetyAlertsService;
  public readonly casesReferralsService: CasesReferralsService;
  public readonly contentCareerService: ContentCareerService;
  public readonly aiCompanionService: AiCompanionService;
  public readonly growthCirclesService: GrowthCirclesService;
  public readonly plansActivitiesService: PlansActivitiesService;
  public readonly collabFollowupService: CollabFollowupService;
  public readonly govOrgRegionService: GovOrgRegionService;

  private readonly seenMockNoticeIds = new Set<string>();
  private readonly breakGlassGrants = new Map<
    string,
    {
      id: string;
      tenantId: string;
      caseId: string;
      granteeUserId: string;
      granteeAccount: string;
      expiresAtMs: number;
    }
  >();
  private readonly ready: Promise<void>;

  constructor() {
    this.pool = config.databaseUrl ? new Pool({ connectionString: config.databaseUrl, max: 10 }) : null;
    this.crypto = new CryptoEnvelopeService(config.dataEncryptionKey);
    this.audit = new AuditService(this.pool, this.crypto);
    this.directory = new DirectoryRepository(this.pool, this.crypto);
    this.notifications = new NotificationService(this.pool);
    this.passportStamp = new PassportStampService(this.pool, this.crypto);
    this.refreshTokens = new RefreshTokenFamily(this.pool, this.audit, this.directory);

    const checkInRepo = new CheckInRepository(this.pool);
    const identityRepo = new IdentityDailyRepository(
      this.pool,
      this.crypto,
      this.directory,
      this.passportStamp,
      this.notifications,
    );
    const safetyRepo = new SafetyAlertsRepository(this.pool, this.crypto);
    const casesRepo = new CasesReferralsRepository(this.pool, this.crypto);
    const contentCareerRepo = new ContentCareerRepository(this.pool);
    const plansActivitiesRepo = new PlansActivitiesRepository(this.pool, this.crypto);
    const collabFollowupRepo = new CollabFollowupRepository(this.pool, this.crypto);
    const govOrgRegionRepo = new GovOrgRegionRepository(
      this.pool,
      this.crypto,
      this.directory,
      (tid, acc, pwd) => identityRepo.credential({ tenantId: tid }, acc, pwd),
    );

    this.govOrgRegionService = new GovOrgRegionService(govOrgRegionRepo, this.audit, {
      directory: this.directory,
      notifications: this.notifications,
      getGuardianChildren: (ctx, acc) => identityRepo.getGuardianChildren(ctx, acc),
      guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    });

    this.plansActivitiesService = new PlansActivitiesService(plansActivitiesRepo, this.audit, {
      directory: this.directory,
      notifications: this.notifications,
      passportStamp: this.passportStamp,
      markContentCompleted: (ctx, uid, cid) => this.contentCareerService.markCompletedInternal(ctx, uid, cid),
      guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    });

    this.contentCareerService = new ContentCareerService(contentCareerRepo, this.audit, {
      directory: this.directory,
      passportStamp: this.passportStamp,
      searchActivities: (actor, q) => this.plansActivitiesService.searchActivitiesForActor(actor, q),
    });

    this.collabFollowupService = new CollabFollowupService(collabFollowupRepo, this.audit, {
      directory: this.directory,
      notifications: this.notifications,
      getGuardianChildren: (ctx, acc) => identityRepo.getGuardianChildren(ctx, acc),
      guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
      resolveContentForClassPush: (ctx, cid) => this.contentCareerService.resolveContentForClassPush(ctx, cid),
      getPublishedClassPushCard: (ctx, cid, viewer) =>
        this.contentCareerService.getPublishedClassPushCard(ctx, cid, viewer),
      countCompletedByUsers: (ctx, cid, uids) => this.contentCareerService.countCompletedByUsers(ctx, cid, uids),
      listObservations: (ctx, sid) => safetyRepo.listObservations(ctx, sid),
      listCaseFollowUps: (ctx, actor) => this.casesReferralsService.listFollowUpItems(ctx, actor),
    });

    this.safetyAlertsService = new SafetyAlertsService(
      safetyRepo,
      this.audit,
      {},
      {
        directory: this.directory,
        notifications: this.notifications,
        checkInRepo,
        guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
        activeCaseForStudent: (ctx, sid) => this.casesReferralsService.activeCaseForStudent(ctx, sid),
      },
    );

    this.checkInService = new CheckInService(
      this.pool,
      this.crypto,
      this.audit,
      async (ctx, sid) => {
        await this.safetyAlertsService.triggerSystemRule(ctx, sid, 'rr3', '最近 5 次心情记录都偏低');
      },
      checkInRepo,
    );

    this.identityDailyService = new IdentityDailyService(identityRepo, this.audit, {
      checkInService: this.checkInService,
      hasActiveL3Alert: (ctx, sid) => safetyRepo.hasActiveL3Alert(ctx, sid),
      recommendContentsForHome: (ctx, user) => this.contentCareerService.recommendForHome(ctx, user),
      listParentCourses: (ctx, user) => this.contentCareerService.listParentCourses(ctx, user),
      getPlansActivitiesForHome: (ctx, user) => this.plansActivitiesService.getHomeSnapshot(ctx, user),
      listClassPushesForHome: (ctx, user) => this.collabFollowupService.listClassPushesForHome(ctx, user),
      countUnreadNotesForGuardian: (ctx, sid) => this.collabFollowupService.countUnreadNotesForGuardian(ctx, sid),
    });

    this.assessmentService = new AssessmentService(
      new AssessmentRepository(this.pool, this.crypto),
      this.audit,
      async (ctx, sid) => (await identityRepo.consents(ctx, sid)).some((x) => x.purpose === 'assessment' && x.granted),
      this.directory,
    );

    this.casesReferralsService = new CasesReferralsService(casesRepo, this.audit, {
      directory: this.directory,
      notifications: this.notifications,
      findAlert: (ctx, alertId) => this.safetyAlertsService.findAlert(ctx, alertId),
      markAlertConverted: (ctx, alertId, studentId, caseId) =>
        this.safetyAlertsService.markAlertConverted(ctx, alertId, studentId, caseId),
      guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
      recordSensitiveAccess: (acc, sid, opts) => this.identityDailyService.recordSensitive(acc, 'caseGet', sid, opts),
      resolveApprovedInstitution: (ctx, instId) => this.govOrgRegionService.findApprovedInstitution(ctx, instId),
      hasBreakGlass: (ctx, caseId, userId) => this.hasActiveBreakGlass(ctx, caseId, userId),
    });

    const aiRepo = new AiCompanionRepository(this.pool, this.crypto);
    const knowledgeRetriever = new PublishedKnowledgeRetriever({
      listPublishedContents: (ctx, forStudent) =>
        this.contentCareerService.listPublishedContentsForKnowledge(ctx, forStudent),
      listCareerCards: (ctx) => this.contentCareerService.listCareerCardsForKnowledge(ctx),
      listPublishedActivities: (ctx) => this.plansActivitiesService.listActivitiesForKnowledge(ctx),
    });
    this.aiCompanionService = new AiCompanionService(aiRepo, knowledgeRetriever, this.audit, {
      directory: this.directory,
      hasAiConsent: async (ctx, sid) =>
        (await identityRepo.consents(ctx, sid)).some((x) => x.purpose === 'ai' && x.granted),
      triggerCrisisAlert: async (ctx, sid, reason) => {
        await this.safetyAlertsService.triggerSystemRule(ctx, sid, 'rr2', reason);
      },
    });

    const growthCirclesRepo = new GrowthCirclesRepository(this.pool);
    this.growthCirclesService = new GrowthCirclesService(growthCirclesRepo, this.audit, {
      directory: this.directory,
      notifications: this.notifications,
      hasCommunityConsent: async (ctx, sid) =>
        (await identityRepo.consents(ctx, sid)).some((x) => x.purpose === 'community' && x.granted),
      triggerRuleAlert: async (ctx, sid, reason, levelOverride) => {
        await this.safetyAlertsService.triggerSystemRule(ctx, sid, 'rr2', reason, { levelOverride });
      },
    });

    this.snapshotInitialMockNotices();
    this.ready = this.initialize();
  }

  async onModuleDestroy() {
    this.safetyAlertsService.stop();
    this.aiCompanionService.stop();
    await this.pool?.end();
  }

  public recordBreakGlassGrant(grant: {
    id: string;
    tenantId: string;
    caseId: string;
    granteeUserId: string;
    granteeAccount: string;
    expiresAtMs: number;
  }) {
    if (!grant.tenantId || !grant.caseId || !grant.granteeUserId || !Number.isFinite(grant.expiresAtMs)) {
      return;
    }
    this.breakGlassGrants.set(`${grant.tenantId}:${grant.id}`, grant);
  }

  public async hasActiveBreakGlass(ctx: TenantCtx, caseId: string, userId: string): Promise<boolean> {
    if (!ctx?.tenantId || !caseId || !userId) return false;
    const actor =
      (await this.directory.findUserById({ tenantId: ctx.tenantId }, userId)) ??
      (await this.directory.findUserByAccount({ tenantId: ctx.tenantId }, userId));
    if (!actor || actor.tenant_id !== ctx.tenantId) return false;
    if (!actor.roles.includes('psychologist' as Role) && !actor.roles.includes('school_leader' as Role)) {
      return false;
    }
    const now = Date.now();
    for (const g of this.breakGlassGrants.values()) {
      if (
        g.tenantId === ctx.tenantId &&
        g.caseId === caseId &&
        (g.granteeUserId === actor.id || g.granteeAccount === actor.account) &&
        g.expiresAtMs > now
      ) {
        return true;
      }
    }
    return false;
  }

  private snapshotInitialMockNotices() {
    for (const u of fixtures.USERS) {
      const r = this.mock.call('noticeList', { token: `mock.${u.account}` });
      const items = ((r.body as JsonRecord)?.items ?? []) as Notice[];
      for (const item of items) this.seenMockNoticeIds.add(`${u.id}:${item.id}`);
    }
  }

  private async syncMockNotices(tenantId: string) {
    for (const u of fixtures.USERS) {
      if (u.tenant_id !== tenantId) continue;
      const r = this.mock.call('noticeList', { token: `mock.${u.account}` });
      const items = ((r.body as JsonRecord)?.items ?? []) as Notice[];
      const fresh = items.filter((item) => !this.seenMockNoticeIds.has(`${u.id}:${item.id}`));
      for (const item of fresh.reverse()) {
        this.seenMockNoticeIds.add(`${u.id}:${item.id}`);
        await this.notifications.notify({ tenantId, userId: u.id }, [u.id], item.kind, item.title, item.body, item.link);
      }
    }
  }

  async handle(req: RuntimeRequest): Promise<{ status: number; body: unknown; contentType?: string }> {
    await this.ready;
    const requestId = req.id ?? this.header(req.headers[HeaderNames.requestId]) ?? `req-${randomUUID()}`;
    const rawPath = req.url.split('?')[0];

    // 刷新令牌轮换与重放熔断入口（ARCH-05）
    if (req.method === 'POST' && (rawPath === `${API_PREFIX}/auth/refresh` || rawPath === '/auth/refresh')) {
      const parsed = parseZod(RefreshSessionReq, req.body);
      const tenantId = parsed.tenant_id ?? fixtures.TENANT_ID;
      const rotated = await this.refreshTokens.rotate({ tenantId }, parsed.refresh_token, config.refreshTtlSec);
      const user = await this.directory.findUserByAccount({ tenantId }, rotated.account);
      if (!user) throw new Problem(401, 'UNAUTHENTICATED', '账号不存在或已禁用');
      const claims = this.buildClaims(user);
      const activated = await this.identityDailyService.isActivated(
        { tenantId: user.tenant_id, userId: user.id },
        user.account,
      );
      await this.audit.recordPersistent(
        {
          actorId: user.id,
          actorRole: user.roles[0],
          action: 'auth.token_refresh',
          resourceType: 'session',
          resourceId: rotated.familyId,
          result: 'allow',
          requestId,
        },
        { tenantId: user.tenant_id, account: user.account },
      );
      return {
        status: 200,
        body: {
          access_token: jwt.sign(claims, config.jwtSecret, { algorithm: 'HS256', expiresIn: config.accessTtlSec }),
          refresh_token: rotated.refreshToken,
          expires_in: config.accessTtlSec,
          activated,
        },
      };
    }

    const routeMatch = matchRoute(req.method, rawPath);
    if (!routeMatch) throw new Problem(404, 'NOT_FOUND', '接口不存在');
    const { name, params } = routeMatch;
    const route = Routes[name];

    // 1. 真实 PostgreSQL 探活（P1-05）
    if (name === 'health') {
      if (!this.pool) {
        return { status: 200, body: { status: 'ok', data: 'memory', time: new Date().toISOString() } };
      }
      await Promise.race([
        this.pool.query('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Database health probe timed out')), 2000)),
      ]);
      return { status: 200, body: { status: 'ok', data: 'postgres', time: new Date().toISOString() } };
    }

    // 2. 全局统一网关认证 + RBAC + 目的码校验（P0-01 + ARCH-05，严禁采信无签名 mock.* 请求头）
    const sentPurpose = this.header(req.headers[HeaderNames.purpose]) as PurposeCode | undefined;
    let authUser: AuthUser | undefined;
    let dbUser: DirectoryUserRow | undefined;

    if (route.roles !== 'public') {
      authUser = verifyAccessToken(this.header(req.headers[HeaderNames.auth]));
      const found = await this.directory.findUserByAccount({ tenantId: authUser.tid }, authUser.account);
      if (!found) throw new Problem(401, 'UNAUTHENTICATED', '账号不存在或已停用');
      dbUser = found;

      const hasRole = !route.roles.length || route.roles.some((r) => found.roles.includes(r));
      const hasLeaderBreakGlass =
        !hasRole &&
        name === 'caseGet' &&
        Boolean(params.id) &&
        found.roles.includes('school_leader' as Role) &&
        (await this.hasActiveBreakGlass({ tenantId: found.tenant_id, userId: found.id }, params.id, found.id));
      const hasPsyAppointmentCancel =
        !hasRole &&
        name === 'appointmentCancel' &&
        found.roles.includes('psychologist' as Role);
      const hasLeaderRosterAccess =
        !hasRole &&
        (name === 'rosterPreview' || name === 'rosterCommit') &&
        found.roles.includes('school_leader' as Role);
      if (!hasRole && !hasLeaderBreakGlass && !hasPsyAppointmentCancel && !hasLeaderRosterAccess) {
        await this.audit.recordPersistent(
          {
            actorId: found.id,
            actorRole: found.roles[0],
            purpose: sentPurpose ?? null,
            action: `${route.method} ${route.path}`,
            resourceType: route.path.split('/')[1] || 'route',
            resourceId: params.id ?? null,
            result: 'deny',
            requestId,
          },
          { tenantId: found.tenant_id, account: found.account },
        );
        throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
      }

      if (route.purpose && (sentPurpose !== route.purpose || !found.purposes.includes(route.purpose))) {
        await this.audit.recordPersistent(
          {
            actorId: found.id,
            actorRole: found.roles[0],
            purpose: sentPurpose ?? null,
            action: `${route.method} ${route.path}`,
            resourceType: route.path.split('/')[1] || 'route',
            resourceId: params.id ?? null,
            result: 'deny',
            requestId,
          },
          { tenantId: found.tenant_id, account: found.account },
        );
        throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许', `该接口要求 ${route.purpose}，当前为 ${sentPurpose ?? '未携带'}`);
      }
      authUser.activePurpose = sentPurpose;
    }

    const account = dbUser?.account;
    const tenantId = dbUser?.tenant_id ?? fixtures.TENANT_ID;
    const ctx: TenantCtx = { tenantId, userId: dbUser?.id, studentId: dbUser?.student_id };

    // 3. 审计日志与组织树直连权威底座
    if (name === 'auditEvents' && dbUser) {
      const page = await this.audit.listPersistent(ctx, req.query ?? {});
      return { status: 200, body: page };
    }
    if (name === 'orgTree' && dbUser) {
      const tree = await this.directory.getOrgTree(ctx);
      return { status: 200, body: tree };
    }

    // 4. 阶段三：独立测评仓储
    if (ASSESSMENT_ROUTES.has(name)) {
      const response = await this.assessmentService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, requestId },
        account,
        tenantId,
      );
      if (
        response.status < 300 &&
        name === 'assessmentSubmit' &&
        dbUser?.student_id &&
        (response.body as JsonRecord)?.kind === 'screening' &&
        (response.body as JsonRecord)?.suggest_talk &&
        this.assessmentService.consumeNewRuleTrigger(params.id)
      ) {
        const insName = String((response.body as JsonRecord)?.instrument_name ?? '状态问卷');
        await this.safetyAlertsService.triggerSystemRule(ctx, dbUser.student_id, 'rr4', `《${insName}》结果提示近期状态偏低`);
      }
      if (response.status < 300 && name === 'assessmentReport' && account && dbUser && !dbUser.roles.includes('student' as Role)) {
        const sensitiveStudent = await this.assessmentService.studentIdFor(account, params.id, tenantId);
        if (sensitiveStudent) {
          await this.identityDailyService.recordSensitive(account, name, sensitiveStudent, {
            instrumentName: String((response.body as JsonRecord)?.instrument_name ?? ''),
            tenantId,
            purpose: sentPurpose,
            requestId,
          });
        }
      }
      return { status: response.status, body: response.body, contentType: response.status >= 400 ? 'application/problem+json' : undefined };
    }

    // 5. 阶段四：独立安全预警与督办仓储
    if (SAFETY_ROUTES.has(name)) {
      const response = await this.safetyAlertsService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, requestId },
        account,
        tenantId,
      );
      if (response.status < 300 && account && name === 'studentCard' && params.id) {
        await this.identityDailyService.recordSensitive(account, name, params.id, {
          tenantId,
          purpose: sentPurpose,
          requestId,
        });
      }
      return { status: response.status, body: response.body, contentType: response.status >= 400 ? 'application/problem+json' : undefined };
    }

    // 6. 阶段一：独立打卡仓储（停止向 app_runtime.events 冗余双写）
    if (name === 'checkInCreate' || name === 'checkInList') {
      const actor: CheckInActor = {
        account: dbUser!.account,
        tenantId: dbUser!.tenant_id,
        userId: dbUser!.id,
        studentId: dbUser!.student_id,
        roles: dbUser!.roles,
        purposes: dbUser!.purposes,
        activePurpose: sentPurpose,
        requestId,
      };
      if (name === 'checkInCreate') {
        const parsed = parseZod(CheckInCreateReq, req.body);
        const body = await this.checkInService.create(actor, parsed);
        return { status: 201, body };
      }
      const body = await this.checkInService.list(actor, req.query ?? {});
      return { status: 200, body };
    }

    // 7. 阶段二：身份、同意、隐私、护照、首页与家长摘要（停止向 app_runtime.events 冗余双写）
    if (IDENTITY_DAILY_ROUTES.has(name)) {
      const response = await this.identityDailyService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, requestId },
        account,
        tenantId,
      );
      if (response.status >= 300) {
        return { status: response.status, body: response.body, contentType: 'application/problem+json' };
      }

      // 仅对尚未迁移模块同步同意状态到内存模拟态，不污染 guardianBind/passport/guardianSummary/homeGet
      if ((name === 'consentGrant' || name === 'consentRevoke') && account) {
        this.mock.call(name, { token: `mock.${account}`, purpose: sentPurpose, params, query: req.query ?? {}, body: req.body });
      }
      if (name === 'consentRevoke' && params.purpose === 'ai' && dbUser) {
        const purgeUserIds = new Set<string>([dbUser.id]);
        const targetStudentIds = await this.identityDailyService.resolveSubjectStudentIds(ctx, dbUser);
        for (const sid of targetStudentIds) {
          purgeUserIds.add(sid);
          const linkedUsers = await this.directory.findUsersByStudentId(ctx, sid);
          for (const linked of linkedUsers) {
            purgeUserIds.add(linked.id);
          }
        }
        for (const uid of purgeUserIds) {
          await this.aiCompanionService.purgeUserSessions(ctx, uid);
        }
      }
      if (AUTH_ROUTES.has(name)) {
        const body = await this.issueAccessToken(name, req.body, response.body as JsonRecord, tenantId);
        return { status: response.status, body };
      }
      return { status: response.status, body: response.body };
    }

    // 7.5 阶段五：独立个案与转介仓储（停止向 app_runtime.events 冗余双写）
    if (CASES_REFERRALS_ROUTES.has(name)) {
      const response = await this.casesReferralsService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, headers: req.headers, requestId },
        account,
        tenantId,
      );
      return {
        status: response.status,
        body: response.body,
        contentType: response.status >= 400 ? 'application/problem+json' : undefined,
      };
    }

    // 7.6 阶段六：独立内容与生涯仓储（14 路由，停止向 app_runtime.events 冗余双写）
    if (CONTENT_CAREER_ROUTES.has(name)) {
      const response = await this.contentCareerService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, headers: req.headers, requestId },
        account,
        tenantId,
      );
      return {
        status: response.status,
        body: response.body,
        contentType: response.status >= 400 ? 'application/problem+json' : undefined,
      };
    }

    // 7.7 阶段七：AI 成长助手独立仓储（ARCH-04 零信任四道防线，停止向 app_runtime.events 冗余双写）
    if (AI_COMPANION_ROUTES.has(name)) {
      const response = await this.aiCompanionService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, headers: req.headers, requestId },
        account,
        tenantId,
      );
      return {
        status: response.status,
        body: response.body,
        contentType: response.status >= 400 ? 'application/problem+json' : undefined,
      };
    }

    // 7.8 阶段七：成长圈独立仓储（7 路由，停止向 app_runtime.events 冗余双写）
    if (GROWTH_CIRCLES_ROUTES.has(name)) {
      const response = await this.growthCirclesService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, headers: req.headers, requestId },
        account,
        tenantId,
      );
      return {
        status: response.status,
        body: response.body,
        contentType: response.status >= 400 ? 'application/problem+json' : undefined,
      };
    }

    // 7.9 阶段八：计划微行动 + 五育活动与见证盖章独立仓储（14 路由，停止向 app_runtime.events 冗余双写）
    if (PLANS_ACTIVITIES_ROUTES.has(name)) {
      const response = await this.plansActivitiesService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, headers: req.headers, requestId },
        account,
        tenantId,
      );
      return {
        status: response.status,
        body: response.body,
        contentType: response.status >= 400 ? 'application/problem+json' : undefined,
      };
    }

    // 7.10 阶段九：心理预约 + 家校沟通单 + 班级推送与跟进回访独立仓储（11 路由，停止向 app_runtime.events 冗余双写）
    if (COLLAB_FOLLOWUP_ROUTES.has(name)) {
      const response = await this.collabFollowupService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, headers: req.headers, requestId },
        account,
        tenantId,
      );
      return {
        status: response.status,
        body: response.body,
        contentType: response.status >= 400 ? 'application/problem+json' : undefined,
      };
    }

    // 7.11 阶段十：协作机构准入 + 区域看板/报告 + 多租户 + 名册导入 + 公告独立仓储（11 路由，停止向 app_runtime.events 冗余双写）
    if (GOV_ORG_REGION_ROUTES.has(name)) {
      const response = await this.govOrgRegionService.handle(
        name,
        { purpose: sentPurpose, params, query: req.query ?? {}, body: req.body, headers: req.headers, requestId },
        account,
        tenantId,
      );
      return {
        status: response.status,
        body: response.body,
        contentType: response.status >= 400 ? 'application/problem+json' : undefined,
      };
    }

    // 8. 其余待迁移模块（阶段十–十四）：仅服务端内部构造 mock.<account> 调用参考实现，并桥接真库个案数据
    let breakGlassTarget: { id: string; case_no: string } | null = null;
    if (name === 'breakGlass' && dbUser) {
      const meta = await this.casesReferralsService.findCaseMetaForBridge(ctx, dbUser, params.id, sentPurpose, requestId);
      breakGlassTarget = { id: meta.id, case_no: meta.case_no };
    }

    const internalMockToken = account ? `mock.${account}` : undefined;
    const mockParams = breakGlassTarget && params.id !== 'ca1' ? { ...params, id: 'ca1' } : params;
    const mockReq: MockRequest = { token: internalMockToken, purpose: sentPurpose, params: mockParams, query: req.query ?? {}, body: req.body };
    const response = this.mock.call(name, mockReq);

    if (response.status >= 400) {
      if (response.status === 403 && dbUser) {
        await this.audit.recordPersistent(
          {
            actorId: dbUser.id,
            actorRole: dbUser.roles[0],
            purpose: sentPurpose ?? null,
            action: `${route.method} ${route.path}`,
            resourceType: route.path.split('/')[1] || 'route',
            resourceId: params.id ?? null,
            result: 'deny',
            requestId,
          },
          { tenantId: dbUser.tenant_id, account: dbUser.account },
        );
      }
      const p = response.body as JsonRecord;
      return {
        status: response.status,
        body: { ...p, request_id: requestId },
        contentType: 'application/problem+json',
      };
    }

    if (breakGlassTarget && dbUser && response.body && typeof response.body === 'object') {
      const grantBody = response.body as JsonRecord;
      grantBody.case_id = breakGlassTarget.id;
      grantBody.case_no = breakGlassTarget.case_no;
      this.recordBreakGlassGrant({
        id: String(grantBody.id ?? `ag-${randomUUID()}`),
        tenantId: dbUser.tenant_id,
        caseId: breakGlassTarget.id,
        granteeUserId: dbUser.id,
        granteeAccount: dbUser.account,
        expiresAtMs: Date.parse(String(grantBody.expires_at ?? '')),
      });
    }

    // 跨模块通知同步（尚未迁移至独立仓储的过渡模块）
    if (route.method !== 'GET') {
      await this.syncMockNotices(tenantId);
    }

    // 统一持久化审计（写操作 + SENSITIVE_READS）
    if (dbUser && (route.method !== 'GET' || SENSITIVE_READS.has(name))) {
      await this.audit.recordPersistent(
        {
          actorId: dbUser.id,
          actorRole: dbUser.roles[0],
          purpose: route.purpose ?? sentPurpose ?? null,
          action: `${route.method} ${route.path}`,
          resourceType: route.path.split('/')[1] || 'route',
          resourceId: params.id ?? null,
          result: 'allow',
          requestId,
        },
        { tenantId: dbUser.tenant_id, account: dbUser.account },
      );
    }

    const eventAccount = account ?? (route.roles === 'public' && route.method !== 'GET' ? 'ops01' : undefined);
    if (route.method !== 'GET' && eventAccount) {
      await this.appendEvent(tenantId, eventAccount, route, name, sentPurpose ?? null, params, req.query ?? {}, req.body, response.body);
    }
    return { status: response.status, body: response.body };
  }

  private async initialize() {
    if (!this.pool) {
      if (process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL must be configured in production');
      return;
    }
    try {
      const tenantRes = await this.pool.query<{ tenant_code: string }>(`SELECT tenant_code FROM app_runtime.tenant_registry`);
      const tenants = [...new Set([fixtures.TENANT_ID, ...tenantRes.rows.map((r) => r.tenant_code)])];
      for (const tenantId of tenants) {
        await this.replayTenantEvents(tenantId);
      }
      this.snapshotInitialMockNotices();
    } catch (err) {
      console.warn('[runtime] 初始化历史过渡事件重放警告：', err instanceof Error ? err.message : 'unknown');
    }
  }

  private async replayTenantEvents(tenantId: string) {
    if (!this.pool) return;
    const rows = await withTenantConnection(this.pool, { tenantId }, async (client) => {
      const r = await client.query<{
        id: string;
        account: string;
        route_name: RouteName;
        purpose: PurposeCode | null;
        params: Record<string, string>;
        query: Record<string, unknown>;
        payload_ciphertext: string;
        payload_iv: string;
        payload_tag: string;
        result_ciphertext: string | null;
        result_iv: string | null;
        result_tag: string | null;
        key_version: number;
      }>(
        `SELECT id::text AS id, account, route_name, purpose, params, query,
                payload_ciphertext, payload_iv, payload_tag,
                result_ciphertext, result_iv, result_tag, key_version
           FROM app_runtime.events
          WHERE tenant_id = $1
          ORDER BY id ASC`,
        [tenantId],
      );
      return r.rows;
    });

    const idMap = new Map<string, string>();
    for (const row of rows) {
      if (
        IDENTITY_DAILY_ROUTES.has(row.route_name) ||
        ASSESSMENT_ROUTES.has(row.route_name) ||
        SAFETY_ROUTES.has(row.route_name) ||
        CASES_REFERRALS_ROUTES.has(row.route_name) ||
        CONTENT_CAREER_ROUTES.has(row.route_name) ||
        AI_COMPANION_ROUTES.has(row.route_name) ||
        GROWTH_CIRCLES_ROUTES.has(row.route_name) ||
        PLANS_ACTIVITIES_ROUTES.has(row.route_name) ||
        COLLAB_FOLLOWUP_ROUTES.has(row.route_name) ||
        row.route_name === 'checkInCreate'
      ) {
        continue;
      }
      try {
        const rawBody = this.crypto.decrypt(
          'runtime_events',
          { ciphertext: row.payload_ciphertext, iv: row.payload_iv, tag: row.payload_tag, keyVersion: row.key_version },
          { tenantId, table: 'app_runtime.events', recordId: row.id, subjectId: row.account, field: 'payload' },
        );
        const parsedBody = rawBody === JSON_NULL ? undefined : JSON.parse(rawBody);
        const body = this.replaceIds(parsedBody, idMap);
        const params = this.replaceIds(row.params, idMap);
        const query = this.replaceIds(row.query, idMap);
        const replayParams =
          row.route_name === 'breakGlass' && params?.id && params.id !== 'ca1'
            ? { ...params, id: 'ca1' }
            : params;
        const result = this.mock.call(row.route_name, {
          token: AUTH_ROUTES.has(row.route_name) ? undefined : `mock.${row.account}`,
          purpose: row.purpose,
          params: replayParams,
          query,
          body,
        });
        if (result.status >= 300) {
          console.warn(`[runtime] 跳过不可重放历史事件 ${row.route_name} (${result.status})`);
          continue;
        }
        if (row.result_ciphertext && row.result_iv && row.result_tag) {
          const rawRes = this.crypto.decrypt(
            'runtime_events',
            { ciphertext: row.result_ciphertext, iv: row.result_iv, tag: row.result_tag, keyVersion: row.key_version },
            { tenantId, table: 'app_runtime.events', recordId: row.id, subjectId: row.account, field: 'result' },
          );
          const original = rawRes === JSON_NULL ? undefined : JSON.parse(rawRes);
          if (
            row.route_name === 'breakGlass' &&
            result.body &&
            typeof result.body === 'object' &&
            original &&
            typeof original === 'object'
          ) {
            const grantBody = result.body as JsonRecord;
            const origGrant = original as JsonRecord;
            const realCaseId = String(origGrant.case_id ?? params.id ?? '');
            grantBody.case_id = realCaseId;
            if (origGrant.case_no) {
              grantBody.case_no = String(origGrant.case_no);
            }
            if (origGrant.expires_at) {
              grantBody.expires_at = String(origGrant.expires_at);
            }
            const replayActor = await this.directory.findUserByAccount({ tenantId }, row.account);
            if (replayActor && realCaseId) {
              this.recordBreakGlassGrant({
                id: String(origGrant.id ?? grantBody.id ?? `ag-replay-${row.id}`),
                tenantId,
                caseId: realCaseId,
                granteeUserId: replayActor.id,
                granteeAccount: replayActor.account,
                expiresAtMs: Date.parse(String(origGrant.expires_at ?? grantBody.expires_at ?? '')),
              });
            }
          }
          this.collectIds(original, result.body, idMap);
        }
      } catch (err) {
        console.warn(`[runtime] 跳过无法解密或已淘汰格式的历史事件 #${row.id}:`, err instanceof Error ? err.message : 'unknown');
      }
    }
  }

  private async appendEvent(
    tenantId: string,
    account: string,
    _route: RouteDef,
    name: RouteName,
    purpose: PurposeCode | null,
    params: Record<string, string>,
    query: Record<string, unknown>,
    body: unknown,
    responseBody: unknown,
  ) {
    if (!this.pool) return;
    await withTenantConnection(this.pool, { tenantId }, async (client) => {
      const seqRes = await client.query<{ id: string }>(`SELECT nextval('app_runtime.events_id_seq')::text AS id`);
      const eventId = seqRes.rows[0].id;
      const encrypted = this.crypto.encrypt('runtime_events', body === undefined ? JSON_NULL : JSON.stringify(body), {
        tenantId,
        table: 'app_runtime.events',
        recordId: eventId,
        subjectId: account,
        field: 'payload',
      });
      const result = this.crypto.encrypt('runtime_events', responseBody === undefined ? JSON_NULL : JSON.stringify(responseBody), {
        tenantId,
        table: 'app_runtime.events',
        recordId: eventId,
        subjectId: account,
        field: 'result',
      });
      await client.query(
        `INSERT INTO app_runtime.events
           (id, tenant_id, account, route_name, purpose, params, query,
            payload_ciphertext, payload_iv, payload_tag,
            result_ciphertext, result_iv, result_tag, key_version)
         VALUES ($1::bigint, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13, $14)`,
        [
          eventId,
          tenantId,
          account,
          name,
          purpose,
          JSON.stringify(params),
          JSON.stringify(query),
          encrypted.ciphertext,
          encrypted.iv,
          encrypted.tag,
          result.ciphertext,
          result.iv,
          result.tag,
          encrypted.keyVersion,
        ],
      );
    });
  }

  private buildClaims(user: DirectoryUserRow): AuthTokenClaims {
    return {
      sub: user.id,
      tid: user.tenant_id,
      tenant_id: user.tenant_id,
      account: user.account,
      roles: user.roles,
      purpose: user.purposes,
      purposes: user.purposes,
      jti: randomUUID(),
    };
  }

  private async issueAccessToken(name: RouteName, body: unknown, response: JsonRecord, tenantId: string): Promise<JsonRecord> {
    const b = (body ?? {}) as JsonRecord;
    const account =
      name === 'authWechatLogin'
        ? String(b.code ?? '').startsWith('guardian')
          ? 'parent01'
          : String(b.code ?? '').startsWith('new')
            ? 'student02'
            : 'student01'
        : String(b.account ?? '');
    const user = await this.directory.findUserByAccount({ tenantId }, account);
    if (!user) return response;
    const claims = this.buildClaims(user);
    const { refreshToken } = await this.refreshTokens.issue({ tenantId: user.tenant_id, userId: user.id }, user.account, config.refreshTtlSec);
    return {
      ...response,
      access_token: jwt.sign(claims, config.jwtSecret, { algorithm: 'HS256', expiresIn: config.accessTtlSec }),
      refresh_token: refreshToken,
      expires_in: config.accessTtlSec,
    };
  }

  private replaceIds<T>(value: T, idMap: Map<string, string>): T {
    if (typeof value === 'string') return (idMap.get(value) ?? value) as T;
    if (Array.isArray(value)) return value.map((item) => this.replaceIds(item, idMap)) as T;
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as JsonRecord).map(([k, v]) => [k, this.replaceIds(v, idMap)])) as T;
    }
    return value;
  }

  private collectIds(original: unknown, replayed: unknown, idMap: Map<string, string>) {
    if (typeof original === 'string' && typeof replayed === 'string' && /^[a-z]+-\d+$/.test(original) && /^[a-z]+-\d+$/.test(replayed)) {
      idMap.set(original, replayed);
      return;
    }
    if (Array.isArray(original) && Array.isArray(replayed)) {
      original.forEach((value, index) => this.collectIds(value, replayed[index], idMap));
      return;
    }
    if (original && replayed && typeof original === 'object' && typeof replayed === 'object') {
      for (const key of Object.keys(original as JsonRecord)) {
        this.collectIds((original as JsonRecord)[key], (replayed as JsonRecord)[key], idMap);
      }
    }
  }

  private header(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
  }

  formatProblem(err: Problem, requestId?: string) {
    return formatProblemBody(err, requestId);
  }
}
