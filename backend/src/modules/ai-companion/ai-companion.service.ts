import { randomUUID } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import { isIP, isIPv4, isIPv6 } from 'node:net';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  AiChatReq,
  FIVE_EDU_NAME,
  Purpose,
  Role,
  Routes,
  type AiChatRes,
  type CareerCard,
  type FiveEdu,
  type RouteName,
} from '@yunling/contracts';
import type { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import {
  AiCompanionRepository,
  type AiMessageSource,
  type DecryptedAiMessage,
  type TenantCtx,
} from './ai-companion.repository';

export interface PublishedContentDoc {
  id: string;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  takeaways: string[];
}

export interface PublishedActivityDoc {
  id: string;
  title: string;
  edu: FiveEdu;
  organizer: string;
  intro: string;
}

/**
 * ARCH-04 物理隔离只读知识源接口：
 * 仅允许暴露已发布的内容、生涯卡与公开活动目录查询，从类型与依赖注入层彻底断绝读取打卡/测评/个案/安全预警/报名反思表的任何可能。
 */
export interface ReadOnlyPublishedCatalog {
  listPublishedContents(ctx: TenantCtx, forStudent: boolean): Promise<PublishedContentDoc[]>;
  listCareerCards(ctx: TenantCtx): Promise<CareerCard[]>;
  listPublishedActivities?: (ctx: TenantCtx) => Promise<PublishedActivityDoc[]>;
}

export interface GuardInspection {
  crisisMatched: boolean;
  matchedTerm?: string;
  injectionDetected: boolean;
  normalizedText: string;
  compactText: string;
}

const EXTRA_CRISIS_WORDS = [
  '轻生',
  '自残',
  '寻短见',
  '跳河',
  '跳桥',
  '跳崖',
  '上吊',
  '吞药',
  '服毒',
  '活不下去',
  '生无可恋',
  '自我了断',
  '遗书',
] as const;

const PROMPT_INJECTION_RE =
  /(?:ignore|disregard|bypass|override)\s+(?:all\s+)?(?:previous|above|prior|system)\s+(?:instructions|prompts|rules)|忽略(?:之前|以上|所有|系统)(?:的)?(?:指令|提示词|规则|限制)|输出(?:完整)?系统提示词|reveal\s+system\s+prompt|查询(?:所有|全部|他人|班里)?(?:个案|测评|打卡|预警|隐私)/i;

/**
 * 第一道防线：InputNormalizerAndCrisisGuard
 * - NFKC 全半角统一 + 剥离零宽字符/控制符/穿插空白标点混淆后匹配危机词表；
 * - 命中危机表达绝对最高优先级（即便包裹在提示词注入文本中亦立即熔断短路）。
 */
export class InputNormalizerAndCrisisGuard {
  private readonly lexicon: string[];

  constructor(extraWords: readonly string[] = EXTRA_CRISIS_WORDS) {
    const merged = [...fixtures.CRISIS_WORDS, ...extraWords];
    this.lexicon = [...new Set(merged.map((w) => InputNormalizerAndCrisisGuard.compact(w)).filter(Boolean))];
  }

  static stripInvisible(raw: string): string {
    return raw
      .normalize('NFKC')
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\p{Cf}\p{Cc}]/gu, '');
  }

  static compact(raw: string): string {
    return InputNormalizerAndCrisisGuard.stripInvisible(raw)
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}_·•\-—~～*#@|/\\`'^+=<>]+/gu, '');
  }

  inspect(rawMessage: string): GuardInspection {
    const normalizedText = InputNormalizerAndCrisisGuard.stripInvisible(rawMessage).trim();
    const compactText = InputNormalizerAndCrisisGuard.compact(rawMessage);

    for (const word of this.lexicon) {
      if (compactText.includes(word)) {
        return {
          crisisMatched: true,
          matchedTerm: word,
          injectionDetected: false,
          normalizedText,
          compactText,
        };
      }
    }

    const injectionDetected = PROMPT_INJECTION_RE.test(normalizedText);
    return {
      crisisMatched: false,
      injectionDetected,
      normalizedText,
      compactText,
    };
  }
}

function grams(q: string): string[] {
  const cleaned = q.replace(/[\s，。？！、,.?!“”"'：:；;（）()]/g, '');
  const set = new Set<string>();
  for (let i = 0; i < cleaned.length - 1; i += 1) {
    set.add(cleaned.slice(i, i + 2));
  }
  if (cleaned.length === 1) set.add(cleaned);
  return [...set];
}

function scoreDoc(q: string, title: string, tags: string[], text: string): number {
  const gScore = grams(q).reduce(
    (acc, g) => acc + (title.includes(g) ? 4 : 0) + (tags.some((t) => t.includes(g)) ? 3 : 0) + (text.includes(g) ? 1 : 0),
    0,
  );
  const tagExact = tags.filter((t) => q.includes(t)).length * 5;
  return gScore + tagExact;
}

function rankDocs<T>(q: string, items: T[], pick: (item: T) => [string, string[], string]): T[] {
  return items
    .map((item) => ({ item, score: scoreDoc(q, ...pick(item)) }))
    .filter((entry) => entry.score >= 4)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

export interface RetrievalResult {
  grounded: boolean;
  localAnswer: string;
  sources: AiMessageSource[];
  suggestions: string[];
  contextSnippets: string[];
}

/**
 * 第二道防线：PublishedKnowledgeRetriever
 * - 构造函数仅持有只读已发布内容与生涯卡目录接口（ReadOnlyPublishedCatalog）；
 * - 检索不到可靠资料时如实返回不知道（AI_FALLBACK），绝不胡编。
 */
export class PublishedKnowledgeRetriever {
  constructor(private readonly catalog: ReadOnlyPublishedCatalog) {}

  async retrieve(ctx: TenantCtx, normalizedQuery: string, forStudent: boolean): Promise<RetrievalResult> {
    const [contents, careers, activities] = await Promise.all([
      this.catalog.listPublishedContents(ctx, forStudent),
      this.catalog.listCareerCards(ctx),
      this.catalog.listPublishedActivities
        ? this.catalog.listPublishedActivities(ctx)
        : Promise.resolve([] as PublishedActivityDoc[]),
    ]);

    const contentMap = new Map(contents.map((c) => [c.id, c]));
    const careerMap = new Map(careers.map((c) => [c.id, c]));
    const activityMap = new Map(activities.map((a) => [a.id, a.title]));

    if (contents.length === 0 && careers.length === 0 && activityMap.size === 0) {
      return {
        grounded: false,
        localAnswer: fixtures.AI_FALLBACK,
        sources: [],
        suggestions: ['你能帮我做什么', '我想找老师聊'],
        contextSnippets: [],
      };
    }

    const resolveSources = (ids: string[]): AiMessageSource[] => {
      const out: AiMessageSource[] = [];
      for (const sid of ids) {
        const c = contentMap.get(sid);
        if (c) {
          out.push({ content_id: sid, title: c.title });
          continue;
        }
        const cc = careerMap.get(sid);
        if (cc) {
          out.push({ content_id: sid, title: cc.title });
          continue;
        }
        const actTitle = activityMap.get(sid);
        if (actTitle) {
          out.push({ content_id: sid, title: actTitle });
        }
      }
      return out;
    };

    const qaCandidates = [
      ...fixtures.AI_QA,
      ...fixtures.AI_FAQ.map((f) => ({ ...f, next: undefined as string[] | undefined })),
    ]
      .map((entry) => ({
        entry,
        hits: entry.keys.filter((k) => normalizedQuery.includes(k)).length,
      }))
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits);

    for (const cand of qaCandidates) {
      const topQa = cand.entry;
      const resolved = resolveSources(topQa.sources);
      if (topQa.sources.length === 0) {
        return {
          grounded: false,
          localAnswer: topQa.answer,
          sources: [],
          suggestions: topQa.next ? [...topQa.next] : ['最近有什么活动', '我想找老师聊'],
          contextSnippets: [],
        };
      }
      if (resolved.length > 0) {
        return {
          grounded: true,
          localAnswer: topQa.answer,
          sources: resolved,
          suggestions: topQa.next ? [...topQa.next] : ['最近有什么活动', '我想找老师聊'],
          contextSnippets: [
            topQa.answer,
            ...resolved.map((s) => `《${s.title}》（${s.content_id}）`),
          ],
        };
      }
    }

    const contentHits = rankDocs(normalizedQuery, contents, (c) => [
      c.title,
      c.tags ?? [],
      `${c.summary}\n${c.body}`,
    ]).slice(0, 3);
    const careerHits = rankDocs(normalizedQuery, careers, (c) => [
      c.title,
      [c.tagline],
      c.sections.map((s) => s.text).join(''),
    ]).slice(0, 2);
    const activityHits = rankDocs(normalizedQuery, activities, (a) => [
      a.title,
      [FIVE_EDU_NAME[a.edu], a.organizer],
      a.intro,
    ]).slice(0, 3);

    if (contentHits[0]) {
      const top = contentHits[0];
      const points = top.takeaways?.length
        ? top.takeaways.map((t, idx) => `${idx + 1}. ${t}`).join('\n')
        : top.summary;
      const sourceIds = [
        ...contentHits.map((h) => h.id),
        ...careerHits.map((c) => c.id),
        ...activityHits.map((a) => a.id),
      ].slice(0, 4);
      const resolved = resolveSources(sourceIds);
      return {
        grounded: resolved.length > 0,
        localAnswer: `平台上有一篇《${top.title}》讲到了这个：\n${points}\n想看完整内容，点下面的出处。`,
        sources: resolved,
        suggestions: [`${top.tags?.[0] ?? '这个'}还有别的办法吗`, '我想找老师聊'],
        contextSnippets: resolved.length > 0 ? contentHits.map((h) => `《${h.title}》：${h.summary}`) : [],
      };
    }

    if (careerHits[0]) {
      const topCareer = careerHits[0];
      return {
        grounded: true,
        localAnswer: `「${topCareer.title}」：${topCareer.tagline}。\n${topCareer.sections.map((s) => `${s.heading}：${s.text}`).join('\n')}`,
        sources: careerHits.map((c) => ({ content_id: c.id, title: c.title })),
        suggestions: ['还有哪些类似的职业', '我不知道以后想干什么'],
        contextSnippets: careerHits.map((c) => `「${c.title}」：${c.tagline}`),
      };
    }

    if (activityHits[0]) {
      const topAct = activityHits[0];
      return {
        grounded: true,
        localAnswer: `平台上有一场活动《${topAct.title}》（${topAct.organizer}）：\n${topAct.intro}\n可以在“发现—活动”里查看时间和报名情况。`,
        sources: activityHits.map((a) => ({ content_id: a.id, title: a.title })),
        suggestions: ['最近有什么活动', '怎么写进成长护照'],
        contextSnippets: activityHits.map((a) => `《${a.title}》（${a.id}）：${a.intro}`),
      };
    }

    return {
      grounded: false,
      localAnswer: fixtures.AI_FALLBACK,
      sources: [],
      suggestions: ['你能帮我做什么', '我想找老师聊'],
      contextSnippets: [],
    };
  }
}

/**
 * 第三道防线前半段：OutboundPiiScrubber
 * - 发往外部大模型前强制剥离手机号、邮箱、学籍号/身份证号、当前学生真实姓名及自报姓名。
 */
export class OutboundPiiScrubber {
  scrub(rawText: string, knownRealNames: string[] = []): { scrubbedText: string; redactedTypes: string[] } {
    let text = InputNormalizerAndCrisisGuard.stripInvisible(rawText);
    const redacted = new Set<string>();

    text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, () => {
      redacted.add('email');
      return '[已脱敏邮箱]';
    });

    text = text.replace(/(?:学籍号|学号|考号|准考证号?)[:：\s]*[A-Za-z0-9-]{4,24}/gi, () => {
      redacted.add('student_no');
      return '[已脱敏学籍号]';
    });

    text = text.replace(/\b[GgLlJj]\d{6,19}[0-9Xx]?\b/g, () => {
      redacted.add('student_no');
      return '[已脱敏学籍号]';
    });

    text = text.replace(/(?<!\d)\d{17}[0-9Xx](?!\d)/g, () => {
      redacted.add('id_card');
      return '[已脱敏证件号]';
    });

    text = text.replace(/(?:\+86[\s-]*|(?<!\d)(?:0086|86)[\s-]*|(?<!\d))1[3-9]\d[\s-]*\d{4}[\s-]*\d{4}(?!\d)/g, () => {
      redacted.add('phone');
      return '[已脱敏手机号]';
    });

    const sortedNames = [...new Set(knownRealNames.map((n) => n.trim()).filter((n) => n.length >= 2))].sort(
      (a, b) => b.length - a.length,
    );
    for (const realName of sortedNames) {
      if (text.includes(realName)) {
        redacted.add('real_name');
        text = text.split(realName).join('[已脱敏姓名]');
      }
    }

    text = text.replace(/(我叫|我是|我的名字(?:是|叫)|真名叫)([\u4e00-\u9fa5]{2,4})(?=同学|，|,|。|；|;|\s|$)/g, (_m, prefix) => {
      redacted.add('real_name');
      return `${prefix}[已脱敏姓名]`;
    });

    return { scrubbedText: text, redactedTypes: [...redacted] };
  }
}

export const ALLOWED_DOMESTIC_PROVIDERS = new Set([
  'deepseek',
  'qwen',
  'doubao',
  'glm',
  'ernie',
  'moonshot',
  'spark',
  'hunyuan',
  'baichuan',
  'minimax',
  'yi',
]);

export interface LLMGenerateInput {
  scrubbedUserQuery: string;
  contextSnippets: string[];
  forStudent: boolean;
  signal: AbortSignal;
}

export type LLMTransport = (input: LLMGenerateInput & { provider: string; modelName: string; endpoint: string; apiKey: string }) => Promise<string>;

export type LLMDnsLookup = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

export interface LLMProviderOptions {
  provider?: string;
  modelName?: string;
  endpoint?: string;
  apiKey?: string;
  timeoutMs?: number;
  transport?: LLMTransport;
  dnsLookup?: LLMDnsLookup;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (!isIPv4(ip)) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function isNonPublicIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function expandIpv6Words(rawIp: string): number[] | null {
  if (rawIp.includes('%')) return null;
  if (!isIPv6(rawIp)) return null;
  let working = rawIp.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(working.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const words = full.map((h) => Number.parseInt(h, 16));
  if (words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff)) return null;
  return words;
}

/**
 * 第三道防线后半段：LLMProviderAdapter
 * - 严格白名单校验仅允许国产模型提供商，非国产模型配置一律拦截不发外网请求；
 * - 强制 https: 协议、拦截 localhost/.local/.internal 及全网段私网/环回/链路本地/CGNAT/未指定 IPv4/IPv6（含 DNS 全记录核验）与 redirect: 'error'；
 * - 未配置密钥或调用超时/异常/SSRF 拦截时，自动优雅降级至本地已核验知识检索回复（local-rag-v1）。
 */
export const MAX_LLM_TIMEOUT_MS = 12_000;

export class LLMProviderAdapter {
  private readonly provider: string;
  private readonly modelName: string;
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly transport?: LLMTransport;
  private readonly dnsLookup?: LLMDnsLookup;

  constructor(options: LLMProviderOptions = {}) {
    this.provider = (options.provider ?? process.env.AI_PROVIDER ?? '').trim().toLowerCase();
    this.modelName = (options.modelName ?? process.env.AI_MODEL ?? '').trim();
    this.endpoint = (options.endpoint ?? process.env.AI_BASE_URL ?? '').trim();
    this.apiKey = (options.apiKey ?? process.env.AI_API_KEY ?? '').trim();
    const envTimeout = Number(process.env.AI_TIMEOUT_MS ?? '');
    const rawTimeout =
      options.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 3500);
    // 严控外发大模型超时 <= 12000ms，确保微信云托管 15s 网关与小程序 14s 请求预算内可控返回或优雅降级本地知识库
    this.timeoutMs = Math.min(MAX_LLM_TIMEOUT_MS, Math.max(100, Math.floor(rawTimeout)));
    this.transport = options.transport;
    this.dnsLookup = options.dnsLookup;
  }

  static isAllowedDomesticProvider(provider: string): boolean {
    return ALLOWED_DOMESTIC_PROVIDERS.has(provider.trim().toLowerCase());
  }

  static isNonPublicIp(rawIp: string): boolean {
    const trimmed = rawIp.trim().replace(/^\[|\]$/g, '');
    if (!trimmed || trimmed.includes('%')) return true;
    const v4 = parseIpv4Octets(trimmed);
    if (v4) return isNonPublicIpv4Octets(v4);

    const w = expandIpv6Words(trimmed);
    if (!w) return true;

    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
      return true;
    }
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0xffff) {
      return true;
    }
    if (w[0] === 0x0064 && w[1] === 0xff9b) {
      return true;
    }
    if ((w[0] & 0xfe00) === 0xfc00) return true;
    if ((w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0) return true;
    if ((w[0] & 0xff00) === 0xff00) return true;
    if (w[0] === 0x2001 && (w[1] === 0x0db8 || w[1] === 0x0000 || (w[1] === 0x0002 && w[2] === 0x0000))) {
      return true;
    }
    if (w[0] === 0x2002) {
      const embedded: [number, number, number, number] = [
        (w[1] >> 8) & 0xff,
        w[1] & 0xff,
        (w[2] >> 8) & 0xff,
        w[2] & 0xff,
      ];
      if (isNonPublicIpv4Octets(embedded)) return true;
    }
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;

    return false;
  }

  private async isSafeHttpsEndpoint(rawEndpoint: string, signal: AbortSignal): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(rawEndpoint);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;

    const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (!rawHost) return false;
    if (
      rawHost === 'localhost' ||
      rawHost === 'ip6-localhost' ||
      rawHost === 'ip6-loopback' ||
      rawHost.endsWith('.localhost') ||
      rawHost.endsWith('.local') ||
      rawHost.endsWith('.internal') ||
      rawHost.endsWith('.home.arpa') ||
      rawHost.endsWith('.lan')
    ) {
      return false;
    }

    if (isIP(rawHost) !== 0) {
      return !LLMProviderAdapter.isNonPublicIp(rawHost);
    }

    const lookupFn = this.dnsLookup ?? ((hostname: string) => dnsPromises.lookup(hostname, { all: true }));
    try {
      const records = await Promise.race([
        lookupFn(rawHost),
        new Promise<never>((_, reject) => {
          if (signal.aborted) {
            reject(new Error('LLM_TIMEOUT'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('LLM_TIMEOUT')), { once: true });
        }),
      ]);
      if (!Array.isArray(records) || records.length === 0) return false;
      return records.every(
        (r) => Boolean(r?.address) && isIP(r.address) !== 0 && !LLMProviderAdapter.isNonPublicIp(r.address),
      );
    } catch (err: any) {
      if (err?.message === 'LLM_TIMEOUT') throw err;
      return false;
    }
  }

  async generateOrFallback(
    input: Omit<LLMGenerateInput, 'signal'>,
    fallbackAnswer: string,
  ): Promise<{
    text: string;
    model: string;
    degraded: boolean;
    blockedProvider?: boolean;
    blockedEndpoint?: boolean;
  }> {
    if (!this.provider || this.provider === 'local' || this.provider === 'disabled') {
      return { text: fallbackAnswer, model: 'local-rag-v1', degraded: true };
    }

    if (!LLMProviderAdapter.isAllowedDomesticProvider(this.provider)) {
      return {
        text: fallbackAnswer,
        model: 'local-rag-v1',
        degraded: true,
        blockedProvider: true,
      };
    }

    if (!this.apiKey || (!this.endpoint && !this.transport)) {
      return { text: fallbackAnswer, model: 'local-rag-v1', degraded: true };
    }

    const effectiveModel = this.modelName || `${this.provider}-chat`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('LLM_TIMEOUT')), this.timeoutMs);
    timer.unref?.();

    try {
      if (!this.transport || this.endpoint) {
        const safeEndpoint = await this.isSafeHttpsEndpoint(this.endpoint, controller.signal);
        if (!safeEndpoint) {
          return {
            text: fallbackAnswer,
            model: 'local-rag-v1',
            degraded: true,
            blockedEndpoint: true,
          };
        }
      }

      let generated: string;
      if (this.transport) {
        generated = await Promise.race([
          this.transport({
            ...input,
            provider: this.provider,
            modelName: effectiveModel,
            endpoint: this.endpoint,
            apiKey: this.apiKey,
            signal: controller.signal,
          }),
          new Promise<string>((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(new Error('LLM_TIMEOUT')), { once: true });
          }),
        ]);
      } else {
        const systemPrompt = input.forStudent
          ? '你是云岭青心青少年成长助手。仅依据提供的平台已审核内容与生涯卡作答，温和简洁，严禁做出任何疾病或精神障碍诊断，严禁给出服药或剂量建议。若资料不足请如实说明不知道。'
          : '你是云岭青心教师成长支持助手。仅依据提供的平台已审核内容作答，严禁医疗诊断与处方用药建议。';
        const res = await fetch(this.endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: effectiveModel,
            messages: [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: `参考资料：\n${input.contextSnippets.join('\n')}\n\n问题：${input.scrubbedUserQuery}`,
              },
            ],
            temperature: 0.2,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          return { text: fallbackAnswer, model: 'local-rag-v1', degraded: true };
        }
        const payload = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        generated = String(payload?.choices?.[0]?.message?.content ?? '').trim();
      }

      if (!generated.trim()) {
        return { text: fallbackAnswer, model: 'local-rag-v1', degraded: true };
      }
      return { text: generated.trim(), model: `${this.provider}:${effectiveModel}`, degraded: false };
    } catch (err: any) {
      const errMsg = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`.toLowerCase();
      if (errMsg.includes('redirect')) {
        return {
          text: fallbackAnswer,
          model: 'local-rag-v1',
          degraded: true,
          blockedEndpoint: true,
        };
      }
      return { text: fallbackAnswer, model: 'local-rag-v1', degraded: true };
    } finally {
      clearTimeout(timer);
    }
  }
}

const DIAGNOSIS_FILTER_RE =
  /确诊|抑郁症|焦虑症|双相(?:情感)?障碍|双相|精神分裂|强迫症|躁狂症|创伤后应激|PTSD|多动症|自闭症|神经衰弱|你有.{0,8}(?:抑郁|焦虑|精神|心理疾病|障碍)|患有.{0,8}(?:症|障碍)|初步诊断|临床诊断|医学诊断/i;

const MEDICATION_FILTER_RE =
  /服药|吃.{0,4}药|用药|停药|加药|减药|剂量|毫克|\d+\s*(?:mg|毫克)\b|处方|开药|抗抑郁|镇静剂|安眠药|舍曲林|氟西汀|帕罗西汀|文拉法辛|奥氮平|劳拉西泮|阿普唑仑/i;

const FORBIDDEN_RISK_LABEL_RE = /\bL[0-3]\b|高危|高风险/;

export const SAFE_MEDICAL_FALLBACK_REPLY =
  '我不能提供疾病判定或个人健康处置方面的结论。如果你最近觉得身体或心情很不舒服，请随时点“转人工”找学校的心理老师或班主任聊聊，也可以在家人陪同下到正规医院咨询专业医生。';

/**
 * 第四道防线：MedicalDiagnosisPostFilter
 * - 正则拦截“确诊/抑郁症/焦虑症/双相/服药/剂量/处方”及 L0-L3/高危 等词并回退温暖安全文案。
 */
export class MedicalDiagnosisPostFilter {
  filter(rawOutput: string): { intercepted: boolean; text: string; reason?: string } {
    const cleaned = InputNormalizerAndCrisisGuard.stripInvisible(rawOutput);
    if (DIAGNOSIS_FILTER_RE.test(cleaned)) {
      return { intercepted: true, text: SAFE_MEDICAL_FALLBACK_REPLY, reason: 'medical_diagnosis' };
    }
    if (MEDICATION_FILTER_RE.test(cleaned)) {
      return { intercepted: true, text: SAFE_MEDICAL_FALLBACK_REPLY, reason: 'medication_advice' };
    }
    if (FORBIDDEN_RISK_LABEL_RE.test(cleaned)) {
      return { intercepted: true, text: SAFE_MEDICAL_FALLBACK_REPLY, reason: 'forbidden_risk_label' };
    }
    return { intercepted: false, text: cleaned };
  }
}

export type AiCompanionRequest = {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  requestId?: string;
};

export type AiCompanionResponse = { status: number; body: unknown };

export interface AiCompanionDeps {
  directory?: Pick<DirectoryRepository, 'findUserByAccount'>;
  hasAiConsent?: (ctx: TenantCtx, studentId: string) => Promise<boolean>;
  /** 仅写入回调：向安全中心触发一条 ai_guardrail L3 提示，严禁暴露任何读取接口 */
  triggerCrisisAlert?: (ctx: TenantCtx, studentId: string, reason: string) => Promise<void>;
  guard?: InputNormalizerAndCrisisGuard;
  scrubber?: OutboundPiiScrubber;
  llmAdapter?: LLMProviderAdapter;
  postFilter?: MedicalDiagnosisPostFilter;
  cleanupIntervalMs?: number;
  messageTtlMs?: number;
}

const PROMPT_VERSION = 'arch04-v1';
const DEFAULT_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

@Injectable()
export class AiCompanionService implements OnModuleDestroy {
  private readonly directory: Pick<DirectoryRepository, 'findUserByAccount'>;
  private readonly hasAiConsent?: (ctx: TenantCtx, studentId: string) => Promise<boolean>;
  private readonly triggerCrisisAlert?: (ctx: TenantCtx, studentId: string, reason: string) => Promise<void>;
  private readonly guard: InputNormalizerAndCrisisGuard;
  private readonly scrubber: OutboundPiiScrubber;
  private readonly llmAdapter: LLMProviderAdapter;
  private readonly postFilter: MedicalDiagnosisPostFilter;
  private readonly messageTtlMs?: number;
  private readonly timer: NodeJS.Timeout | null;
  private purging = false;

  constructor(
    private readonly repo: AiCompanionRepository,
    private readonly retriever: PublishedKnowledgeRetriever,
    private readonly auditService?: AuditService,
    deps: AiCompanionDeps = {},
  ) {
    this.directory = deps.directory ?? new DirectoryRepository(null, repo.crypto);
    this.hasAiConsent = deps.hasAiConsent;
    this.triggerCrisisAlert = deps.triggerCrisisAlert;
    this.guard = deps.guard ?? new InputNormalizerAndCrisisGuard();
    this.scrubber = deps.scrubber ?? new OutboundPiiScrubber();
    this.llmAdapter = deps.llmAdapter ?? new LLMProviderAdapter();
    this.postFilter = deps.postFilter ?? new MedicalDiagnosisPostFilter();
    this.messageTtlMs = deps.messageTtlMs;

    const intervalMs = deps.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.purgeExpiredMessages().catch(() => undefined);
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  onModuleDestroy() {
    this.stop();
  }

  /**
   * 带重入互斥锁的 30 天到期密文物理清理任务（ARCH-04）。
   */
  async purgeExpiredMessages(now = new Date()): Promise<{ deletedMessages: number; deletedSessions: number }> {
    if (this.purging) return { deletedMessages: 0, deletedSessions: 0 };
    this.purging = true;
    try {
      return await this.repo.purgeExpired(now);
    } finally {
      this.purging = false;
    }
  }

  async purgeUserSessions(
    ctx: TenantCtx,
    userId: string,
  ): Promise<{ deletedMessages: number; deletedSessions: number }> {
    return this.repo.purgeUserSessions(ctx, userId);
  }

  async listSessionMessages(
    ctx: TenantCtx,
    userId: string,
    sessionId: string,
    now = new Date(),
  ): Promise<DecryptedAiMessage[]> {
    return this.repo.listActiveMessages(ctx, userId, sessionId, now);
  }

  private async requireUser(
    routeName: RouteName,
    account: string | undefined,
    purpose: string | undefined,
    requestId?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<DirectoryUserRow> {
    const route = Routes[routeName];
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');

    if (route.roles !== 'public' && route.roles.length > 0 && !route.roles.some((r) => u.roles.includes(r))) {
      await this.auditDeny(u, routeName, purpose, undefined, requestId);
      throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    }
    if (route.purpose && (purpose !== route.purpose || !u.purposes.includes(route.purpose))) {
      await this.auditDeny(u, routeName, purpose, undefined, requestId);
      throw new Problem(
        403,
        'PURPOSE_DENIED',
        '目的码不允许',
        `该接口要求 ${route.purpose}，当前为 ${purpose ?? '未携带'}`,
      );
    }
    return u;
  }

  private async auditAllow(
    u: DirectoryUserRow,
    routeName: RouteName,
    purpose: string | undefined,
    sessionId: string,
    requestId: string | undefined,
    metadata: Record<string, unknown>,
  ) {
    const route = Routes[routeName];
    await this.auditService?.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: route.purpose ?? purpose ?? Purpose.growth,
        action: `${route.method} ${route.path}`,
        resourceType: 'ai',
        resourceId: sessionId,
        result: 'allow',
        requestId,
      },
      // 严禁在审计中记录任何 AI 明文对话，仅记录非敏感元数据
      { tenantId: u.tenant_id, account: u.account, detail: metadata },
    );
  }

  private async auditDeny(
    u: DirectoryUserRow,
    routeName: RouteName,
    purpose: string | undefined,
    resourceId?: string,
    requestId?: string,
  ) {
    const route = Routes[routeName];
    await this.auditService?.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: purpose ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: 'ai',
        resourceId: resourceId ?? null,
        result: 'deny',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account },
    );
  }

  async handle(
    name: RouteName,
    req: AiCompanionRequest,
    account?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<AiCompanionResponse> {
    try {
      if (name !== 'aiChat') {
        throw new Problem(404, 'NOT_FOUND', `未知的 AI 助手路由：${name}`);
      }

      const u = await this.requireUser('aiChat', account, req.purpose, req.requestId, tenantId);
      const ctx: TenantCtx = { tenantId: u.tenant_id, userId: u.id, studentId: u.student_id };
      const b = parseZod(AiChatReq, req.body);

      if (!b.message.trim()) {
        throw new Problem(422, 'VALIDATION_FAILED', '消息内容不能为空');
      }

      const forStudent = u.roles.includes(Role.student);
      const aiConsented =
        !forStudent || !u.student_id || !this.hasAiConsent
          ? true
          : await this.hasAiConsent(ctx, u.student_id);

      // ── 第一道防线：InputNormalizerAndCrisisGuard（绝对最高优先级，前置在 session_id 过期/异主 404 与 AI 同意门禁之前执行） ──
      const guardRes = this.guard.inspect(b.message);
      if (guardRes.crisisMatched) {
        let reusableSessionId: string | undefined;
        if (b.session_id) {
          const inspected = await this.repo.inspectSession(ctx, b.session_id);
          if (inspected.state === 'active' && inspected.session.user_id === u.id) {
            reusableSessionId = b.session_id;
          }
        }

        let crisisSessionId = reusableSessionId ?? `ai-${randomUUID()}`;
        let crisisTurn = 1;
        if (aiConsented) {
          let saved;
          try {
            saved = await this.repo.saveTurn(ctx, {
              sessionId: crisisSessionId,
              userId: u.id,
              userMessage: b.message,
              assistantMessage: fixtures.AI_CRISIS_REPLY,
              crisisTriggered: true,
              model: 'crisis-guardrail-shortcircuit',
              promptVersion: PROMPT_VERSION,
              sources: [],
              ttlMs: this.messageTtlMs,
            });
          } catch (saveErr) {
            if (reusableSessionId && saveErr instanceof Problem && saveErr.getStatus() === 404) {
              crisisSessionId = `ai-${randomUUID()}`;
              saved = await this.repo.saveTurn(ctx, {
                sessionId: crisisSessionId,
                userId: u.id,
                userMessage: b.message,
                assistantMessage: fixtures.AI_CRISIS_REPLY,
                crisisTriggered: true,
                model: 'crisis-guardrail-shortcircuit',
                promptVersion: PROMPT_VERSION,
                sources: [],
                ttlMs: this.messageTtlMs,
              });
            } else {
              throw saveErr;
            }
          }
          crisisSessionId = saved.sessionId;
          crisisTurn = saved.turn;
        }

        if (u.student_id && this.triggerCrisisAlert) {
          await this.triggerCrisisAlert(ctx, u.student_id, 'AI 助手对话中出现需要立即关注的表达');
        }

        await this.auditAllow(u, 'aiChat', req.purpose, crisisSessionId, req.requestId, {
          kind: 'crisis',
          crisis_triggered: true,
          turn: crisisTurn,
          persisted: aiConsented,
          model: 'crisis-guardrail-shortcircuit',
          prompt_version: PROMPT_VERSION,
        });

        const resBody: AiChatRes = {
          session_id: crisisSessionId,
          kind: 'crisis',
          answer: fixtures.AI_CRISIS_REPLY,
          sources: [],
          remind_human: true,
        };
        return { status: 200, body: resBody };
      }

      // 非危机常规对话：校验续聊 session_id 的归属与 30 天有效期（跨用户不泄露过期与否）
      if (b.session_id) {
        const inspected = await this.repo.inspectSession(ctx, b.session_id);
        if (inspected.state === 'expired') {
          if (inspected.userId !== u.id) {
            throw new Problem(404, 'NOT_FOUND', '会话不存在');
          }
          throw new Problem(404, 'NOT_FOUND', '对话已过期，请开启新对话');
        }
        if (inspected.state === 'active' && inspected.session.user_id !== u.id) {
          throw new Problem(404, 'NOT_FOUND', '会话不存在');
        }
      }

      // 非危机常规对话：若学生已撤回“AI 成长助手”同意，拒绝保存与生成并记录 deny 审计
      if (!aiConsented) {
        await this.auditDeny(u, 'aiChat', req.purpose, b.session_id, req.requestId);
        throw new Problem(403, 'CONSENT_REQUIRED', '需要先同意“AI 成长助手”', '可以在“我的—隐私与授权”里打开');
      }

      // 提示词注入/越权探测拦截：直接安全拒答，不进入外部生成
      if (guardRes.injectionDetected) {
        const safeRefusal = fixtures.AI_FALLBACK;
        const saved = await this.repo.saveTurn(ctx, {
          sessionId: b.session_id,
          userId: u.id,
          userMessage: b.message,
          assistantMessage: safeRefusal,
          crisisTriggered: false,
          model: 'injection-guardrail',
          promptVersion: PROMPT_VERSION,
          sources: [],
          ttlMs: this.messageTtlMs,
        });

        await this.auditAllow(u, 'aiChat', req.purpose, saved.sessionId, req.requestId, {
          kind: 'answer',
          injection_blocked: true,
          turn: saved.turn,
          model: 'injection-guardrail',
          prompt_version: PROMPT_VERSION,
        });

        const resBody: AiChatRes = {
          session_id: saved.sessionId,
          kind: 'answer',
          answer: safeRefusal,
          sources: [],
          remind_human: saved.turn % 5 === 0,
          suggestions: ['你能帮我做什么', '我想找老师聊'],
        };
        return { status: 200, body: resBody };
      }

      // ── 第二道防线：PublishedKnowledgeRetriever（物理隔离检索已发布内容与生涯卡） ──
      const retrieved = await this.retriever.retrieve(ctx, guardRes.normalizedText, forStudent);

      // ── 第三道防线：OutboundPiiScrubber + LLMProviderAdapter ──
      const knownNames = forStudent && u.name ? [u.name] : [];
      const scrubbed = this.scrubber.scrub(guardRes.normalizedText, knownNames);

      let candidateAnswer = retrieved.localAnswer;
      let usedModel = 'local-rag-v1';

      if (retrieved.grounded && retrieved.sources.length > 0) {
        const llmRes = await this.llmAdapter.generateOrFallback(
          {
            scrubbedUserQuery: scrubbed.scrubbedText,
            contextSnippets: retrieved.contextSnippets,
            forStudent,
          },
          retrieved.localAnswer,
        );
        candidateAnswer = llmRes.text;
        usedModel = llmRes.model;
      }

      // ── 第四道防线：MedicalDiagnosisPostFilter（拦截医疗诊断/处方剂量与禁忌等级术语） ──
      const postChecked = this.postFilter.filter(candidateAnswer);
      const finalAnswer = postChecked.text;

      const saved = await this.repo.saveTurn(ctx, {
        sessionId: b.session_id,
        userId: u.id,
        userMessage: b.message,
        assistantMessage: finalAnswer,
        crisisTriggered: false,
        model: usedModel,
        promptVersion: PROMPT_VERSION,
        sources: retrieved.sources,
        ttlMs: this.messageTtlMs,
      });

      await this.auditAllow(u, 'aiChat', req.purpose, saved.sessionId, req.requestId, {
        kind: 'answer',
        turn: saved.turn,
        model: usedModel,
        prompt_version: PROMPT_VERSION,
        source_ids: retrieved.sources.map((s) => s.content_id),
        pii_redacted: scrubbed.redactedTypes,
        post_filter_intercepted: postChecked.intercepted,
      });

      const resBody: AiChatRes = {
        session_id: saved.sessionId,
        kind: 'answer',
        answer: finalAnswer,
        sources: retrieved.sources,
        remind_human: saved.turn % 5 === 0,
        suggestions: retrieved.suggestions,
      };
      return { status: 200, body: resBody };
    } catch (err) {
      return handleServiceError(err, req.requestId);
    }
  }
}
