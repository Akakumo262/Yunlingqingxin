# 118 个接口迁移状态矩阵

> 逐项来源于 `contracts/src/routes.ts`，状态按当前后端真实分发路径记录。

| # | 分组 | 路由名 | HTTP 方法 | 路径 | 当前状态 | 所属迁移阶段 |
|---:|---|---|---|---|---|---|
| 1 | CoreRoutes | health | GET | `/health` | independent_pg_repo | M0-运行基座（PG 探活） |
| 2 | CoreRoutes | authDevLogin | POST | `/auth/dev-login` | independent_pg_repo | M2+ 分模块迁移 |
| 3 | CoreRoutes | authWechatLogin | POST | `/auth/wechat/login` | independent_pg_repo | M2+ 分模块迁移 |
| 4 | CoreRoutes | authPasswordLogin | POST | `/auth/password/login` | independent_pg_repo | M2+ 分模块迁移 |
| 5 | CoreRoutes | authActivate | POST | `/auth/activate` | independent_pg_repo | M2+ 分模块迁移 |
| 6 | CoreRoutes | authGuardianBind | POST | `/auth/guardian/bind` | independent_pg_repo | M2+ 分模块迁移 |
| 7 | CoreRoutes | me | GET | `/me` | independent_pg_repo | M2+ 分模块迁移 |
| 8 | CoreRoutes | mePrivacy | GET | `/me/privacy` | independent_pg_repo | M2+ 分模块迁移 |
| 9 | CoreRoutes | consentGrant | POST | `/consents` | independent_pg_repo | M2+ 分模块迁移 |
| 10 | CoreRoutes | consentRevoke | DELETE | `/consents/:purpose` | independent_pg_repo | M2+ 分模块迁移 |
| 11 | CoreRoutes | homeGet | GET | `/home` | independent_pg_repo | M2+ 分模块迁移 |
| 12 | CoreRoutes | checkInCreate | POST | `/check-ins` | independent_pg_repo | M1-check-in 独立仓储 |
| 13 | CoreRoutes | checkInList | GET | `/check-ins` | independent_pg_repo | M1-check-in 独立仓储 |
| 14 | CoreRoutes | passportGet | GET | `/passport` | independent_pg_repo | M2+ 分模块迁移 |
| 15 | CoreRoutes | guardianSummary | GET | `/guardian/summary` | independent_pg_repo | M2+ 分模块迁移 |
| 16 | CoreRoutes | instrumentList | GET | `/assessments` | independent_pg_repo | M3-assessment 独立仓储 |
| 17 | CoreRoutes | assessmentStart | POST | `/assessment-sessions` | independent_pg_repo | M3-assessment 独立仓储 |
| 18 | CoreRoutes | assessmentSubmit | POST | `/assessment-sessions/:id/submit` | independent_pg_repo | M3-assessment 独立仓储 |
| 19 | CoreRoutes | assessmentReport | GET | `/assessment-sessions/:id/report` | independent_pg_repo | M3-assessment 独立仓储 |
| 20 | CoreRoutes | signalCreate | POST | `/signals` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 21 | CoreRoutes | alertList | GET | `/alerts` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 22 | CoreRoutes | alertAck | POST | `/alerts/:id/ack` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 23 | CoreRoutes | alertEscalate | POST | `/alerts/:id/escalate` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 24 | CoreRoutes | alertDismiss | POST | `/alerts/:id/dismiss` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 25 | CoreRoutes | observationCreate | POST | `/observations` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 26 | CoreRoutes | classBoard | GET | `/classes/:id/board` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 27 | CoreRoutes | studentCard | GET | `/students/:id/card` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 28 | CoreRoutes | talkScripts | GET | `/talk-scripts` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 29 | CoreRoutes | caseCreate | POST | `/cases` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 30 | CoreRoutes | caseList | GET | `/cases` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 31 | CoreRoutes | caseGet | GET | `/cases/:id` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 32 | CoreRoutes | caseUpdate | PATCH | `/cases/:id` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 33 | CoreRoutes | caseIntervention | POST | `/cases/:id/interventions` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 34 | CoreRoutes | caseRefer | POST | `/cases/:id/referrals` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 35 | CoreRoutes | referralList | GET | `/referrals` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 36 | CoreRoutes | referralAccept | POST | `/referrals/:id/accept` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 37 | CoreRoutes | referralFeedback | POST | `/referrals/:id/feedback` | independent_pg_repo | M5-cases-referrals 独立仓储 |
| 38 | CoreRoutes | contentFeed | GET | `/contents` | independent_pg_repo | M6-content-career 独立仓储 |
| 39 | CoreRoutes | contentGet | GET | `/contents/:id` | independent_pg_repo | M6-content-career 独立仓储 |
| 40 | CoreRoutes | contentCreate | POST | `/contents` | independent_pg_repo | M6-content-career 独立仓储 |
| 41 | CoreRoutes | contentReviewQueue | GET | `/content-reviews` | independent_pg_repo | M6-content-career 独立仓储 |
| 42 | CoreRoutes | contentReview | POST | `/contents/:id/review` | independent_pg_repo | M6-content-career 独立仓储 |
| 43 | CoreRoutes | careerCards | GET | `/career-cards` | independent_pg_repo | M6-content-career 独立仓储 |
| 44 | CoreRoutes | aiChat | POST | `/ai/chat` | independent_pg_repo | M7-ai-companion 独立仓储 |
| 45 | CoreRoutes | circleList | GET | `/circles` | independent_pg_repo | M7-growth-circles 独立仓储 |
| 46 | CoreRoutes | postList | GET | `/circles/:id/posts` | independent_pg_repo | M7-growth-circles 独立仓储 |
| 47 | CoreRoutes | postCreate | POST | `/circles/:id/posts` | independent_pg_repo | M7-growth-circles 独立仓储 |
| 48 | CoreRoutes | postReport | POST | `/posts/:id/report` | independent_pg_repo | M7-growth-circles 独立仓储 |
| 49 | CoreRoutes | moderationQueue | GET | `/moderation/posts` | independent_pg_repo | M7-growth-circles 独立仓储 |
| 50 | CoreRoutes | postModerate | POST | `/posts/:id/moderate` | independent_pg_repo | M7-growth-circles 独立仓储 |
| 51 | CoreRoutes | institutionList | GET | `/institutions` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 52 | CoreRoutes | institutionApply | POST | `/institutions/applications` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 53 | CoreRoutes | institutionApplications | GET | `/institutions/applications` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 54 | CoreRoutes | institutionReview | POST | `/institutions/:id/review` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 55 | CoreRoutes | orgTree | GET | `/orgs` | independent_pg_repo | M5前置底座-DirectoryRepository |
| 56 | CoreRoutes | regionReport | GET | `/reports/region` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 57 | CoreRoutes | supervisionList | GET | `/supervisions` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 58 | CoreRoutes | tenantList | GET | `/tenants` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 59 | CoreRoutes | auditEvents | GET | `/audit/events` | independent_pg_repo | M5前置底座-串行哈希链审计 |
| 60 | MoreRoutes | searchAll | GET | `/search` | independent_pg_repo | M6-content-career 独立仓储 |
| 61 | MoreRoutes | contentFavorite | POST | `/contents/:id/favorite` | independent_pg_repo | M6-content-career 独立仓储 |
| 62 | MoreRoutes | favoriteList | GET | `/me/favorites` | independent_pg_repo | M6-content-career 独立仓储 |
| 63 | MoreRoutes | contentComplete | POST | `/contents/:id/complete` | independent_pg_repo | M6-content-career 独立仓储 |
| 64 | MoreRoutes | contentFeedback | POST | `/contents/:id/feedback` | independent_pg_repo | M6-content-career 独立仓储 |
| 65 | MoreRoutes | collectionList | GET | `/collections` | independent_pg_repo | M6-content-career 独立仓储 |
| 66 | MoreRoutes | collectionGet | GET | `/collections/:id` | independent_pg_repo | M6-content-career 独立仓储 |
| 67 | MoreRoutes | contentAdminList | GET | `/admin/contents` | independent_pg_repo | M6-content-career 独立仓储 |
| 68 | MoreRoutes | planList | GET | `/plans` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 69 | MoreRoutes | planJoin | POST | `/plans/:id/join` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 70 | MoreRoutes | planQuit | DELETE | `/plans/:id/join` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 71 | MoreRoutes | planStepDone | POST | `/plans/:id/steps/:day/done` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 72 | MoreRoutes | microActionDone | POST | `/micro-actions/:id/done` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 73 | MoreRoutes | activityList | GET | `/activities` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 74 | MoreRoutes | activityGet | GET | `/activities/:id` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 75 | MoreRoutes | activitySignup | POST | `/activities/:id/signup` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 76 | MoreRoutes | activityCancel | DELETE | `/activities/:id/signup` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 77 | MoreRoutes | activityCheckIn | POST | `/activities/:id/check-in` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 78 | MoreRoutes | activityReflect | POST | `/activities/:id/reflection` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 79 | MoreRoutes | activityCreate | POST | `/activities` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 80 | MoreRoutes | activityRoster | GET | `/activities/:id/roster` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 81 | MoreRoutes | activityWitness | POST | `/activities/:id/witness` | independent_pg_repo | M8-plans-activities 独立仓储 |
| 82 | MoreRoutes | passportAddRecord | POST | `/passport/records` | independent_pg_repo | M2+ 分模块迁移 |
| 83 | MoreRoutes | passportUpdate | PATCH | `/passport` | independent_pg_repo | M2+ 分模块迁移 |
| 84 | MoreRoutes | noticeList | GET | `/notifications` | independent_pg_repo | M5前置底座-NotificationService |
| 85 | MoreRoutes | noticeRead | POST | `/notifications/:id/read` | independent_pg_repo | M5前置底座-NotificationService |
| 86 | MoreRoutes | noticeReadAll | POST | `/notifications/read-all` | independent_pg_repo | M5前置底座-NotificationService |
| 87 | MoreRoutes | helpRequests | GET | `/me/help-requests` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 88 | MoreRoutes | appointmentSlots | GET | `/appointments/slots` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 89 | MoreRoutes | appointmentCreate | POST | `/appointments` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 90 | MoreRoutes | appointmentList | GET | `/appointments` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 91 | MoreRoutes | appointmentConfirm | POST | `/appointments/:id/confirm` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 92 | MoreRoutes | appointmentCancel | DELETE | `/appointments/:id` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 93 | MoreRoutes | noteList | GET | `/notes` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 94 | MoreRoutes | noteCreate | POST | `/notes` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 95 | MoreRoutes | noteReply | POST | `/notes/:id/reply` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 96 | MoreRoutes | classPush | POST | `/classes/:id/pushes` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 97 | MoreRoutes | classPushList | GET | `/classes/:id/pushes` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 98 | MoreRoutes | followUps | GET | `/follow-ups` | independent_pg_repo | M9-collab-followup 独立仓储 |
| 99 | MoreRoutes | guardianTaskDone | POST | `/guardian/tasks/done` | independent_pg_repo | M2+ 分模块迁移 |
| 100 | MoreRoutes | assessmentHistory | GET | `/assessment-sessions` | independent_pg_repo | M3-assessment 独立仓储 |
| 101 | MoreRoutes | assessmentOverview | GET | `/assessments/overview` | independent_pg_repo | M3-assessment 独立仓储 |
| 102 | MoreRoutes | riskRuleList | GET | `/risk-rules` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 103 | MoreRoutes | riskRuleUpdate | PATCH | `/risk-rules/:id` | independent_pg_repo | M4-safety-alerts 独立仓储 |
| 104 | MoreRoutes | rosterPreview | POST | `/orgs/import/preview` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 105 | MoreRoutes | rosterCommit | POST | `/orgs/import/commit` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 106 | MoreRoutes | announcementList | GET | `/announcements` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 107 | MoreRoutes | announcementCreate | POST | `/announcements` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 108 | MoreRoutes | exportCreate | POST | `/exports` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 109 | MoreRoutes | exportList | GET | `/exports` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 110 | MoreRoutes | exportApprove | POST | `/exports/:id/approve` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 111 | MoreRoutes | breakGlass | POST | `/cases/:id/break-glass` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 112 | MoreRoutes | accessGrantList | GET | `/access-grants` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 113 | MoreRoutes | accessGrantReview | POST | `/access-grants/:id/review` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 114 | MoreRoutes | regionDocument | GET | `/reports/region/document` | independent_pg_repo | M10-gov-org-region 独立仓储 |
| 115 | MoreRoutes | systemHealth | GET | `/admin/health` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 116 | MoreRoutes | helpFaqs | GET | `/help/faqs` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 117 | MoreRoutes | feedbackCreate | POST | `/feedback` | independent_pg_repo | M11-ops-governance 独立仓储 |
| 118 | MoreRoutes | postLike | POST | `/posts/:id/like` | independent_pg_repo | M7-growth-circles 独立仓储 |

## 汇总

- independent_pg_repo: 118
- partial_pg: 0
- mock_fallback: 0
