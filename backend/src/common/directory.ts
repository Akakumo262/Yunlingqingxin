import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import { Role, type OrgNode, type PurposeCode, type StudentBrief } from '@yunling/contracts';
import { CryptoEnvelopeService } from './crypto-envelope';
import { Problem } from './problem';
import { withTenantConnection, type TenantCtx } from '../infra/db';

export interface DirectoryOrgRow {
  tenant_id: string;
  id: string;
  type: 'bureau' | 'school' | 'grade' | 'class';
  parent_id: string | null;
  name: string;
  code: string | null;
  student_count: number;
  in_tree: boolean;
  sort_order: number;
}

export interface DirectoryUserRow {
  tenant_id: string;
  id: string;
  account: string;
  name: string;
  roles: Role[];
  purposes: PurposeCode[];
  school_id?: string | null;
  school_name?: string;
  class_id?: string;
  class_name?: string;
  student_id?: string;
  nickname?: string;
  institution_name?: string;
  children?: StudentBrief[];
  status: 'active' | 'disabled';
}

export interface DirectoryStudentRow {
  tenant_id: string;
  id: string;
  school_id: string;
  school_code: string;
  class_id: string;
  class_name: string;
  name: string;
  nickname: string;
  sno_last4: string;
  sno_hmac: string;
  guardian_phone_hmac: string;
  status: 'active' | 'graduated' | 'transferred' | 'inactive';
}

const ORG_SEEDS: Array<Omit<DirectoryOrgRow, 'tenant_id'>> = [
  { id: 'o-b', type: 'bureau', parent_id: null, name: '演示市教育体育局', code: null, student_count: 3460, in_tree: true, sort_order: 1 },
  { id: 'o-s1', type: 'school', parent_id: 'o-b', name: '云岭演示中学', code: 'YL2026', student_count: 1180, in_tree: true, sort_order: 2 },
  { id: 'o-g7', type: 'grade', parent_id: 'o-s1', name: '七年级', code: null, student_count: 402, in_tree: true, sort_order: 3 },
  { id: 'o-g8', type: 'grade', parent_id: 'o-s1', name: '八年级', code: null, student_count: 396, in_tree: true, sort_order: 4 },
  { id: 'c1', type: 'class', parent_id: 'o-g8', name: '八年级（3）班', code: null, student_count: 36, in_tree: true, sort_order: 5 },
  { id: 'o-g9', type: 'grade', parent_id: 'o-s1', name: '九年级', code: null, student_count: 382, in_tree: true, sort_order: 6 },
  { id: 'o-s2', type: 'school', parent_id: 'o-b', name: '演示第二中学', code: 'YL2026-S2', student_count: 1024, in_tree: true, sort_order: 7 },
  { id: 'o-s3', type: 'school', parent_id: 'o-b', name: '演示第三中学', code: 'YL2026-S3', student_count: 1248, in_tree: true, sort_order: 8 },
  { id: 'o-s4', type: 'school', parent_id: 'o-b', name: '演示乡镇中学', code: 'YL2026-S4', student_count: 8, in_tree: true, sort_order: 9 },
  { id: 'c2', type: 'class', parent_id: 'o-s2', name: '八年级（4）班', code: null, student_count: 35, in_tree: false, sort_order: 10 },
  { id: 'c-os4-1', type: 'class', parent_id: 'o-s4', name: '八年级（1）班', code: null, student_count: 8, in_tree: false, sort_order: 11 },
  { id: 'c-os2-1', type: 'class', parent_id: 'o-s2', name: '七年级（1）班', code: null, student_count: 12, in_tree: false, sort_order: 12 },
  { id: 'c-os3-1', type: 'class', parent_id: 'o-s3', name: '九年级（2）班', code: null, student_count: 12, in_tree: false, sort_order: 13 },
];

/**
 * 权威组织架构、账号与学生名册底座（ARCH-02 / P0-04 / P1-01）：
 * - 持久化组织树（含 o-s1..o-s4 小样本学校）、账号与 36+8 名学生名册；
 * - 提供带 HKDF-HMAC 的监护人绑定反查、学籍后四位校验与统一班主任跨班 ABAC 守卫 assertStudentInScope。
 */
export class DirectoryRepository {
  private readonly orgsMem = new Map<string, DirectoryOrgRow[]>();
  private readonly usersMem = new Map<string, DirectoryUserRow[]>();
  private readonly studentsMem = new Map<string, DirectoryStudentRow[]>();
  private readonly seededPgTenants = new Set<string>();

  constructor(
    private readonly pool: Pool | null,
    private readonly crypto: CryptoEnvelopeService = new CryptoEnvelopeService(),
  ) {
    this.seedMemoryTenant(fixtures.TENANT_ID);
  }

  private seedMemoryTenant(tenantId: string) {
    if (this.usersMem.has(tenantId)) return;
    this.orgsMem.set(tenantId, ORG_SEEDS.map((o) => ({ ...o, tenant_id: tenantId })));
    const extraUsers: DirectoryUserRow[] = [
      {
        tenant_id: tenantId,
        id: 't5',
        account: 'teacher02',
        name: '张老师',
        roles: [Role.headTeacher],
        purposes: ['PUR-01', 'PUR-02'] as PurposeCode[],
        school_id: 'o-s2',
        school_name: '演示第二中学',
        class_id: 'c2',
        class_name: '八年级（4）班',
        status: 'active',
      },
      {
        tenant_id: tenantId,
        id: 't6',
        account: 'psy02',
        name: '林老师',
        roles: [Role.psychologist],
        purposes: ['PUR-01', 'PUR-02'] as PurposeCode[],
        school_id: 'o-s2',
        school_name: '演示第二中学',
        status: 'active',
      },
      {
        tenant_id: tenantId,
        id: 't7',
        account: 'teacher03',
        name: '赵老师',
        roles: [Role.headTeacher],
        purposes: ['PUR-01', 'PUR-02'] as PurposeCode[],
        school_id: 'o-s3',
        school_name: '演示第三中学',
        class_id: 'c-os3-1',
        class_name: '九年级（2）班',
        status: 'active',
      },
      {
        tenant_id: tenantId,
        id: 'i2',
        account: 'inst02',
        name: '陈主任',
        roles: [Role.institution],
        purposes: ['PUR-02'] as PurposeCode[],
        institution_name: '演示心理咨询中心',
        status: 'active',
      },
    ];
    const baseUsers: DirectoryUserRow[] = fixtures.USERS.map((u) => ({
      tenant_id: tenantId,
      id: u.id,
      account: u.account,
      name: u.name,
      roles: [...u.roles],
      purposes: [...u.purposes],
      school_id: u.school_name ? 'o-s1' : null,
      school_name: u.school_name,
      class_id: u.class_id,
      class_name: u.class_name,
      student_id: u.student_id,
      nickname: u.nickname,
      institution_name: u.institution_name,
      children: u.children ? u.children.map((c) => ({ ...c })) : undefined,
      status: 'active',
    }));
    this.usersMem.set(tenantId, [...baseUsers, ...extraUsers]);

    const students: DirectoryStudentRow[] = [];
    for (let i = 0; i < fixtures.STUDENT_NAMES.length; i += 1) {
      const sid = `s${i + 1}`;
      const snoLast4 = String(i + 1).padStart(4, '0');
      students.push({
        tenant_id: tenantId,
        id: sid,
        school_id: 'o-s1',
        school_code: fixtures.DEMO_SCHOOL_CODE,
        class_id: fixtures.CLASS_ID,
        class_name: fixtures.CLASS_NAME,
        name: fixtures.STUDENT_NAMES[i],
        nickname: fixtures.NICKNAMES[i] ?? `同学${i + 1}`,
        sno_last4: snoLast4,
        sno_hmac: this.crypto.hmacLookup(tenantId, 'sno', `G530402${snoLast4}`),
        guardian_phone_hmac: this.crypto.hmacLookup(tenantId, 'guardian_phone', `1380000${String(i).padStart(4, '0')}`),
        status: 'active',
      });
    }
    for (let j = 0; j < 8; j += 1) {
      const sid = `s-os4-${j + 1}`;
      const snoLast4 = String(1001 + j);
      students.push({
        tenant_id: tenantId,
        id: sid,
        school_id: 'o-s4',
        school_code: 'YL2026-S4',
        class_id: 'c-os4-1',
        class_name: '八年级（1）班',
        name: `乡镇生${j + 1}`,
        nickname: `山风${j + 1}`,
        sno_last4: snoLast4,
        sno_hmac: this.crypto.hmacLookup(tenantId, 'sno', `G530499${snoLast4}`),
        guardian_phone_hmac: this.crypto.hmacLookup(tenantId, 'guardian_phone', `1390000${String(1000 + j)}`),
        status: 'active',
      });
    }
    for (let k = 0; k < 12; k += 1) {
      const sno2 = String(2001 + k);
      students.push({
        tenant_id: tenantId,
        id: `s-os2-${k + 1}`,
        school_id: 'o-s2',
        school_code: 'YL2026-S2',
        class_id: 'c-os2-1',
        class_name: '七年级（1）班',
        name: `二中生${k + 1}`,
        nickname: `松涛${k + 1}`,
        sno_last4: sno2,
        sno_hmac: this.crypto.hmacLookup(tenantId, 'sno', `G530422${sno2}`),
        guardian_phone_hmac: this.crypto.hmacLookup(tenantId, 'guardian_phone', `1370000${sno2}`),
        status: 'active',
      });
      const sno3 = String(3001 + k);
      students.push({
        tenant_id: tenantId,
        id: `s-os3-${k + 1}`,
        school_id: 'o-s3',
        school_code: 'YL2026-S3',
        class_id: 'c-os3-1',
        class_name: '九年级（2）班',
        name: `三中生${k + 1}`,
        nickname: `云杉${k + 1}`,
        sno_last4: sno3,
        sno_hmac: this.crypto.hmacLookup(tenantId, 'sno', `G530433${sno3}`),
        guardian_phone_hmac: this.crypto.hmacLookup(tenantId, 'guardian_phone', `1360000${sno3}`),
        status: 'active',
      });
    }
    this.studentsMem.set(tenantId, students);
  }

  async ensureSeeded(ctx: TenantCtx): Promise<void> {
    this.seedMemoryTenant(ctx.tenantId);
    if (!this.pool || ctx.tenantId !== fixtures.TENANT_ID || this.seededPgTenants.has(ctx.tenantId)) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      const countRes = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM app_runtime.directory_students WHERE tenant_id = $1`, [ctx.tenantId]);
      if ((countRes.rows[0]?.n ?? 0) >= 68) {
        this.seededPgTenants.add(ctx.tenantId);
        return;
      }
      for (const o of this.orgsMem.get(ctx.tenantId) ?? []) {
        await client.query(
          `INSERT INTO app_runtime.directory_orgs (tenant_id, id, type, parent_id, name, code, student_count, in_tree, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [ctx.tenantId, o.id, o.type, o.parent_id, o.name, o.code, o.student_count, o.in_tree, o.sort_order],
        );
      }
      for (const u of this.usersMem.get(ctx.tenantId) ?? []) {
        await client.query(
          `INSERT INTO app_runtime.directory_users
             (tenant_id, id, account, name, roles, purposes, school_id, school_name, class_id, class_name, student_id, nickname, institution_name, status)
           VALUES ($1, $2, $3, $4, $5::text[], $6::text[], $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [ctx.tenantId, u.id, u.account, u.name, u.roles, u.purposes, u.school_id ?? null, u.school_name ?? null, u.class_id ?? null, u.class_name ?? null, u.student_id ?? null, u.nickname ?? null, u.institution_name ?? null, u.status],
        );
      }
      for (const s of this.studentsMem.get(ctx.tenantId) ?? []) {
        await client.query(
          `INSERT INTO app_runtime.directory_students
             (tenant_id, id, school_id, school_code, class_id, class_name, name, nickname, sno_last4, sno_hmac, guardian_phone_hmac, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
             sno_hmac = EXCLUDED.sno_hmac,
             guardian_phone_hmac = EXCLUDED.guardian_phone_hmac`,
          [ctx.tenantId, s.id, s.school_id, s.school_code, s.class_id, s.class_name, s.name, s.nickname, s.sno_last4, s.sno_hmac, s.guardian_phone_hmac, s.status],
        );
      }
      this.seededPgTenants.add(ctx.tenantId);
    });
  }

  private normalizeUserRow(row: any): DirectoryUserRow {
    return {
      tenant_id: row.tenant_id,
      id: row.id,
      account: row.account,
      name: row.name,
      roles: row.roles as Role[],
      purposes: row.purposes as PurposeCode[],
      school_id: row.school_id ?? undefined,
      ...(row.school_name ? { school_name: row.school_name } : {}),
      ...(row.class_id ? { class_id: row.class_id } : {}),
      ...(row.class_name ? { class_name: row.class_name } : {}),
      ...(row.student_id ? { student_id: row.student_id } : {}),
      ...(row.nickname ? { nickname: row.nickname } : {}),
      ...(row.institution_name ? { institution_name: row.institution_name } : {}),
      status: row.status,
    };
  }

  async findUserByAccount(ctx: TenantCtx, account?: string): Promise<DirectoryUserRow | null> {
    if (!account) return null;
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.usersMem.get(ctx.tenantId) ?? []).find((u) => u.account === account && u.status === 'active') ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(`SELECT * FROM app_runtime.directory_users WHERE tenant_id = $1 AND account = $2 AND status = 'active' LIMIT 1`, [ctx.tenantId, account]);
      return r.rows[0] ? this.normalizeUserRow(r.rows[0]) : null;
    });
  }

  async findUserById(ctx: TenantCtx, id?: string | null): Promise<DirectoryUserRow | null> {
    if (!id) return null;
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.usersMem.get(ctx.tenantId) ?? []).find((u) => u.id === id && u.status === 'active') ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(`SELECT * FROM app_runtime.directory_users WHERE tenant_id = $1 AND id = $2 AND status = 'active' LIMIT 1`, [ctx.tenantId, id]);
      return r.rows[0] ? this.normalizeUserRow(r.rows[0]) : null;
    });
  }

  async findUsersByStudentId(ctx: TenantCtx, studentId?: string | null): Promise<DirectoryUserRow[]> {
    if (!studentId) return [];
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.usersMem.get(ctx.tenantId) ?? []).filter((u) => u.student_id === studentId);
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(
        `SELECT * FROM app_runtime.directory_users WHERE tenant_id = $1 AND student_id = $2 ORDER BY id ASC`,
        [ctx.tenantId, studentId],
      );
      return r.rows.map((row) => this.normalizeUserRow(row));
    });
  }

  async listUsersByRole(ctx: TenantCtx, role: Role, filter: { schoolId?: string | null; classId?: string | null } = {}): Promise<DirectoryUserRow[]> {
    await this.ensureSeeded(ctx);
    const all = !this.pool
      ? (this.usersMem.get(ctx.tenantId) ?? []).filter((u) => u.status === 'active' && u.roles.includes(role))
      : await withTenantConnection(this.pool, ctx, async (client) => {
          const r = await client.query(`SELECT * FROM app_runtime.directory_users WHERE tenant_id = $1 AND status = 'active' AND $2 = ANY(roles)`, [ctx.tenantId, role]);
          return r.rows.map((row) => this.normalizeUserRow(row));
        });
    return all.filter((u) => (!filter.schoolId || !u.school_id || u.school_id === filter.schoolId) && (!filter.classId || u.class_id === filter.classId));
  }

  async findStudent(ctx: TenantCtx, studentId?: string): Promise<DirectoryStudentRow | null> {
    if (!studentId) return null;
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.studentsMem.get(ctx.tenantId) ?? []).find((s) => s.id === studentId && s.status === 'active') ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<DirectoryStudentRow>(
        `SELECT * FROM app_runtime.directory_students WHERE tenant_id = $1 AND id = $2 AND status = 'active' LIMIT 1`,
        [ctx.tenantId, studentId],
      );
      return r.rows[0] ?? null;
    });
  }

  async listStudents(ctx: TenantCtx, filter: { schoolId?: string; classId?: string } = {}): Promise<DirectoryStudentRow[]> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.studentsMem.get(ctx.tenantId) ?? []).filter(
        (s) => s.status === 'active' && (!filter.schoolId || s.school_id === filter.schoolId) && (!filter.classId || s.class_id === filter.classId),
      );
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<DirectoryStudentRow>(
        `SELECT * FROM app_runtime.directory_students
          WHERE tenant_id = $1 AND status = 'active'
            AND ($2::text IS NULL OR school_id = $2)
            AND ($3::text IS NULL OR class_id = $3)
          ORDER BY id`,
        [ctx.tenantId, filter.schoolId ?? null, filter.classId ?? null],
      );
      return r.rows;
    });
  }

  async findClassOrg(ctx: TenantCtx, classId: string): Promise<DirectoryOrgRow | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.orgsMem.get(ctx.tenantId) ?? []).find((o) => o.id === classId && o.type === 'class') ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<DirectoryOrgRow>(
        `SELECT * FROM app_runtime.directory_orgs WHERE tenant_id = $1 AND id = $2 AND type = 'class' LIMIT 1`,
        [ctx.tenantId, classId],
      );
      return r.rows[0] ?? null;
    });
  }

  async resolveClassSchoolId(ctx: TenantCtx, classId: string): Promise<string | null> {
    if (!classId) return null;
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const orgs = this.orgsMem.get(ctx.tenantId) ?? [];
      const start = orgs.find((o) => o.id === classId && o.type === 'class');
      if (!start) return null;
      const visited = new Set<string>([start.id]);
      let curParentId = start.parent_id;
      while (curParentId && visited.size < 8) {
        if (visited.has(curParentId)) break;
        visited.add(curParentId);
        const parent = orgs.find((o) => o.id === curParentId);
        if (!parent) break;
        if (parent.type === 'school') return parent.id;
        curParentId = parent.parent_id;
      }
      return null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<{ id: string }>(
        `WITH RECURSIVE chain AS (
           SELECT id, type, parent_id, 0 AS depth
             FROM app_runtime.directory_orgs
            WHERE tenant_id = $1 AND id = $2 AND type = 'class'
           UNION ALL
           SELECT p.id, p.type, p.parent_id, c.depth + 1
             FROM app_runtime.directory_orgs p
             JOIN chain c ON p.id = c.parent_id AND p.tenant_id = $1
            WHERE c.type <> 'school' AND c.depth < 8
         )
         SELECT id FROM chain WHERE type = 'school' LIMIT 1`,
        [ctx.tenantId, classId],
      );
      return r.rows[0]?.id ?? null;
    });
  }

  async getOrgTree(ctx: TenantCtx): Promise<OrgNode[]> {
    await this.ensureSeeded(ctx);
    const rows = !this.pool
      ? (this.orgsMem.get(ctx.tenantId) ?? []).filter((o) => o.in_tree)
      : await withTenantConnection(this.pool, ctx, async (client) => {
          const r = await client.query<DirectoryOrgRow>(
            `SELECT * FROM app_runtime.directory_orgs WHERE tenant_id = $1 AND in_tree = true ORDER BY sort_order ASC`,
            [ctx.tenantId],
          );
          return r.rows;
        });
    const byId = new Map<string, OrgNode>();
    for (const row of rows) {
      byId.set(row.id, { id: row.id, type: row.type, name: row.name, student_count: row.student_count });
    }
    const roots: OrgNode[] = [];
    for (const row of rows) {
      const node = byId.get(row.id)!;
      if (row.parent_id && byId.has(row.parent_id)) {
        const parent = byId.get(row.parent_id)!;
        parent.children = parent.children ?? [];
        parent.children.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  async verifyStudentSnoLast4(ctx: TenantCtx, studentId: string | undefined, schoolCode: string, snoLast4: string): Promise<DirectoryStudentRow> {
    const student = await this.findStudent(ctx, studentId);
    if (!student || student.school_code !== schoolCode || student.sno_last4 !== snoLast4) {
      throw new Problem(422, 'VALIDATION_FAILED', '学校码或学籍号后四位不正确');
    }
    return student;
  }

  async matchStudentForGuardianBind(ctx: TenantCtx, schoolCode: string, snoLast4: string, phone: string): Promise<DirectoryStudentRow> {
    await this.ensureSeeded(ctx);
    const phoneHmac = this.crypto.hmacLookup(ctx.tenantId, 'guardian_phone', phone);
    if (!this.pool) {
      const hit = (this.studentsMem.get(ctx.tenantId) ?? []).find(
        (s) => s.status === 'active' && s.school_code === schoolCode && s.sno_last4 === snoLast4 && s.guardian_phone_hmac === phoneHmac,
      );
      if (!hit) throw new Problem(422, 'VALIDATION_FAILED', '未匹配到对应的学生与预留监护人信息');
      return hit;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<DirectoryStudentRow>(
        `SELECT * FROM app_runtime.directory_students
          WHERE tenant_id = $1 AND status = 'active' AND school_code = $2 AND sno_last4 = $3 AND guardian_phone_hmac = $4
          LIMIT 2`,
        [ctx.tenantId, schoolCode, snoLast4, phoneHmac],
      );
      if (r.rowCount !== 1) {
        throw new Problem(422, 'VALIDATION_FAILED', '未匹配到对应的学生与预留监护人信息');
      }
      return r.rows[0];
    });
  }

  /**
   * 统一数据域校验（P1-01 + R1 同校边界加固）：
   * - 学生不存在于当前租户 -> 404 NOT_FOUND；
   * - 心理教师/校领导若绑定了具体 school_id 且跨校访问 -> 403 FORBIDDEN；
   * - 仅具班主任角色（无心理教师/校领导角色）且跨班访问 -> 403 FORBIDDEN。
   */
  async assertStudentInScope(
    ctx: TenantCtx,
    actor: Pick<DirectoryUserRow, 'roles' | 'class_id' | 'school_id'>,
    studentId: string,
  ): Promise<DirectoryStudentRow> {
    const student = await this.findStudent(ctx, studentId);
    if (!student) throw new Problem(404, 'NOT_FOUND', '学生不存在');
    const isSchoolWide = actor.roles.includes(Role.psychologist) || actor.roles.includes(Role.schoolLeader);
    if (isSchoolWide && actor.school_id && student.school_id !== actor.school_id) {
      throw new Problem(403, 'FORBIDDEN', '只能查看或操作本校学生的数据');
    }
    if (actor.roles.includes(Role.headTeacher) && !isSchoolWide && student.class_id !== actor.class_id) {
      throw new Problem(403, 'FORBIDDEN', '只能查看或操作本班学生的数据');
    }
    return student;
  }

  async findSchoolOrg(ctx: TenantCtx, schoolId?: string | null): Promise<DirectoryOrgRow | null> {
    if (!schoolId) return null;
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.orgsMem.get(ctx.tenantId) ?? []).find((o) => o.id === schoolId && o.type === 'school') ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<DirectoryOrgRow>(
        `SELECT * FROM app_runtime.directory_orgs WHERE tenant_id = $1 AND id = $2 AND type = 'school' LIMIT 1`,
        [ctx.tenantId, schoolId],
      );
      return r.rows[0] ?? null;
    });
  }

  async findSchoolByCode(ctx: TenantCtx, schoolCode?: string | null): Promise<DirectoryOrgRow | null> {
    if (!schoolCode) return null;
    await this.ensureSeeded(ctx);
    const trimmed = schoolCode.trim();
    if (!this.pool) {
      return (this.orgsMem.get(ctx.tenantId) ?? []).find((o) => o.type === 'school' && o.code === trimmed) ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<DirectoryOrgRow>(
        `SELECT * FROM app_runtime.directory_orgs WHERE tenant_id = $1 AND type = 'school' AND code = $2 LIMIT 1`,
        [ctx.tenantId, trimmed],
      );
      return r.rows[0] ?? null;
    });
  }

  async listSchools(ctx: TenantCtx): Promise<DirectoryOrgRow[]> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.orgsMem.get(ctx.tenantId) ?? [])
        .filter((o) => o.type === 'school')
        .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<DirectoryOrgRow>(
        `SELECT * FROM app_runtime.directory_orgs WHERE tenant_id = $1 AND type = 'school' ORDER BY sort_order ASC, id ASC`,
        [ctx.tenantId],
      );
      return r.rows;
    });
  }

  async findStudentBySnoHmac(ctx: TenantCtx, snoHmac: string): Promise<DirectoryStudentRow | null> {
    if (!snoHmac) return null;
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.studentsMem.get(ctx.tenantId) ?? []).find((s) => s.sno_hmac === snoHmac) ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<DirectoryStudentRow>(
        `SELECT * FROM app_runtime.directory_students WHERE tenant_id = $1 AND sno_hmac = $2 LIMIT 1`,
        [ctx.tenantId, snoHmac],
      );
      return r.rows[0] ?? null;
    });
  }

  async listAllUsers(ctx: TenantCtx): Promise<DirectoryUserRow[]> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.usersMem.get(ctx.tenantId) ?? []).filter((u) => u.status === 'active');
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(
        `SELECT * FROM app_runtime.directory_users WHERE tenant_id = $1 AND status = 'active' ORDER BY id ASC`,
        [ctx.tenantId],
      );
      return r.rows.map((row) => this.normalizeUserRow(row));
    });
  }

  /**
   * 离线模式（pool === null）下同步 rosterCommit 写入的班级、学生与学生账号（保持 user.id === student_id）。
   */
  syncImportedRosterInMemory(
    tenantId: string,
    payload: {
      newOrgs: DirectoryOrgRow[];
      upsertedStudents: DirectoryStudentRow[];
      upsertedUsers: DirectoryUserRow[];
      schoolId: string;
      newlyInsertedByClass: Map<string, number>;
    },
  ): void {
    this.seedMemoryTenant(tenantId);
    const orgs = this.orgsMem.get(tenantId) ?? [];
    for (const org of payload.newOrgs) {
      if (!orgs.some((o) => o.id === org.id)) {
        orgs.push({ ...org, tenant_id: tenantId });
      }
    }
    let totalAdded = 0;
    for (const [cid, delta] of payload.newlyInsertedByClass.entries()) {
      totalAdded += delta;
      const cls = orgs.find((o) => o.id === cid);
      if (cls) cls.student_count += delta;
    }
    if (totalAdded > 0) {
      const sch = orgs.find((o) => o.id === payload.schoolId && o.type === 'school');
      if (sch) sch.student_count += totalAdded;
    }
    this.orgsMem.set(tenantId, orgs);

    const students = this.studentsMem.get(tenantId) ?? [];
    for (const stu of payload.upsertedStudents) {
      const idx = students.findIndex((x) => x.id === stu.id);
      if (idx >= 0) students[idx] = { ...stu, tenant_id: tenantId };
      else students.push({ ...stu, tenant_id: tenantId });
    }
    this.studentsMem.set(tenantId, students);

    const users = this.usersMem.get(tenantId) ?? [];
    for (const u of payload.upsertedUsers) {
      const idx = users.findIndex((x) => x.id === u.id || x.account === u.account);
      if (idx >= 0) users[idx] = { ...u, tenant_id: tenantId };
      else users.push({ ...u, tenant_id: tenantId });
    }
    this.usersMem.set(tenantId, users);
  }

  listOrgsInMemory(tenantId: string): DirectoryOrgRow[] {
    if (!this.orgsMem.has(tenantId) && tenantId === fixtures.TENANT_ID) {
      this.seedMemoryTenant(tenantId);
    }
    return (this.orgsMem.get(tenantId) ?? []).map((o) => ({ ...o }));
  }
}
