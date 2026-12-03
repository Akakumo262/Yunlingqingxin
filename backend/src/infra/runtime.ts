import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import * as jwt from 'jsonwebtoken';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  API_PREFIX,
  CheckInCreateReq,
  HeaderNames,
  matchRoute,
  Routes,
  type PurposeCode,
  type Role,
  type RouteName,
} from '@yunling/contracts';
import { z } from 'zod';
import { config } from '../config';
import { buildPgPoolConfig } from './db';
import { AuditService } from '../common/audit';
import { verifyAccessToken, type AuthTokenClaims, type AuthUser } from '../common/auth';
import { CryptoEnvelopeService } from '../common/crypto-envelope';
import { DirectoryRepository, type DirectoryUserRow } from '../common/directory';
import { NotificationService } from '../common/notifications';
import { PassportStampService } from '../common/passport-stamp';
import { formatProblemBody, parseZod, Problem } from '../common/problem';
import { RefreshTokenFamily } from '../common/refresh-token-family';
import type { TenantCtx } from './db';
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
import { OpsGovernanceRepository } from '../modules/ops-governance/ops-governance.repository';
import { OpsGovernanceService } from '../modules/ops-governance/ops-governance.service';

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
const OPS_GOVERNANCE_ROUTES = new Set<RouteName>([
  'exportCreate',
  'exportList',
  'exportApprove',
  'breakGlass',
  'accessGrantList',
  'accessGrantReview',
  'systemHealth',
  'helpFaqs',
  'feedbackCreate',
]);

@Injectable()
export class RuntimeService implements OnModuleDestroy {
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
  public readonly opsGovernanceService: OpsGovernanceService;

  private readonly ready: Promise<void>;

  constructor() {
    this.pool = config.databaseUrl ? new Pool(buildPgPoolConfig(config.databaseUrl, { max: 10 })) : null;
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
    const opsGovernanceRepo = new OpsGovernanceRepository(this.pool, this.crypto);

    this.govOrgRegionService = new GovOrgRegionService(govOrgRegionRepo, this.audit, {
      directory: this.directory,
      notifications: this.notifications,
      getGuardianChildren: (ctx, acc) => identityRepo.getGuardianChildren(ctx, acc),
      guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    });

    this.opsGovernanceService = new OpsGovernanceService(opsGovernanceRepo, this.audit, {
      directory: this.directory,
      notifications: this.notifications,
      findCaseForBreakGlass: async (ctx, caseId) => {
        const row = await casesRepo.findCase(ctx, caseId);
        if (!row) return null;
        return {
          id: row.id,
          case_no: row.case_no,
          student_id: row.student_id,
          school_id: row.school_id,
          level: row.level,
        };
      },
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

    this.ready = this.initialize();
  }

  async onModuleDestroy() {
    this.safetyAlertsService.stop();
    this.aiCompanionService.stop();
    await this.pool?.end();
  }

  /**
   * 破窗四元组真库查询入口（彻底退役内存 breakGlassGrants Map，直连 PG app_runtime.access_grants）
   */
  public async hasActiveBreakGlass(ctx: TenantCtx, caseId: string, userId: string): Promise<boolean> {
    return this.opsGovernanceService.hasActiveBreakGlass(ctx, caseId, userId);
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

    // 1. 真实 PostgreSQL 探活（#1 health）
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
      const hasAuditorHealthAccess =
        !hasRole &&
        name === 'systemHealth' &&
        found.roles.includes('auditor' as Role);

      if (
        !hasRole &&
        !hasLeaderBreakGlass &&
        !hasPsyAppointmentCancel &&
        !hasLeaderRosterAccess &&
        !hasAuditorHealthAccess
      ) {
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
          {
            tenantId: found.tenant_id,
            account: found.account,
            detail: { reason: 'gateway_role_forbidden' },
          },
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
          {
            tenantId: found.tenant_id,
            account: found.account,
            detail: { reason: 'gateway_purpose_denied', required_purpose: route.purpose },
          },
        );
        throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许', `该接口要求 ${route.purpose}，当前为 ${sentPurpose ?? '未携带'}`);
      }
      authUser.activePurpose = sentPurpose;
    }

    const account = dbUser?.account;
    const tenantId = dbUser?.tenant_id ?? fixtures.TENANT_ID;
    const ctx: TenantCtx = { tenantId, userId: dbUser?.id, studentId: dbUser?.student_id };

    // 3. 审计日志（#59）与组织树（#55）直连权威底座
    if (name === 'auditEvents' && dbUser) {
      const page = await this.audit.listPersistent(ctx, req.query ?? {});
      return { status: 200, body: page };
    }
    if (name === 'orgTree' && dbUser) {
      const tree = await this.directory.getOrgTree(ctx);
      return { status: 200, body: tree };
    }

    // 4. 阶段三：独立测评仓储（6 路由）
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

    // 5. 阶段四：独立安全预警与督办仓储（13 路由）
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

    // 6. 阶段一：独立打卡仓储（2 路由）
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

    // 7. 阶段二：身份、同意、隐私、护照、首页与家长摘要独立仓储（18 路由）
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

    // 8. 阶段五：独立个案与转介仓储（9 路由）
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

    // 9. 阶段六：独立内容与生涯仓储（14 路由）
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

    // 10. 阶段七：AI 成长助手独立仓储（1 路由）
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

    // 11. 阶段七：成长圈独立仓储（7 路由）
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

    // 12. 阶段八：计划微行动 + 五育活动与见证盖章独立仓储（14 路由）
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

    // 13. 阶段九：心理预约 + 家校沟通单 + 班级推送与跟进回访独立仓储（11 路由）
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

    // 14. 阶段十：协作机构准入 + 区域看板/报告 + 多租户 + 名册导入 + 公告独立仓储（11 路由）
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

    // 15. 阶段十一（118/118 收官）：双人导出审批 + 破窗与紧急授权 + 系统健康/帮助/反馈独立仓储（9 路由）
    if (OPS_GOVERNANCE_ROUTES.has(name)) {
      const response = await this.opsGovernanceService.handle(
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

    throw new Problem(404, 'NOT_FOUND', '未注册的路由处理器');
  }

  private async initialize() {
    if (!this.pool) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('DATABASE_URL must be configured in production');
      }
    }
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

  private header(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
  }

  formatProblem(err: Problem, requestId?: string) {
    return formatProblemBody(err, requestId);
  }
}
