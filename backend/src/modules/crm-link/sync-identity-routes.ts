// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * sync-identity-routes.ts — Cầu nối danh tính ZaloCRM ↔ NghiaCRM (Phase 3, Agent 1).
 *
 *   POST /api/v1/crm/sync-identity           (x-crm-sso-secret)
 *       NghiaCRM đẩy danh tính KH {zaloUid, phone, name} sang ZaloCRM.
 *       Match: zaloUid TRƯỚC, sau đó phoneNormalized (SĐT chuẩn hoá 84xxx).
 *       Ghi:   phone/phoneNormalized/crmName — QUY TẮC "CRM thắng":
 *              giá trị KHÔNG RỖNG từ CRM đè dữ liệu cũ; KHÔNG bao giờ ghi blank
 *              đè lên giá trị đang có. zaloUid do ZaloCRM giữ làm nguồn (không sửa).
 *       Response: { matched: boolean, contactId: string | null }.
 *
 *   GET /api/v1/crm/contacts?limit&offset     (x-crm-sso-secret)
 *       Batch source cho NghiaCRM đồng bộ lô: MỌI contact có zaloUid (chốt 2026-11-20),
 *       KHÔNG cần có hội thoại; chỉ loại nhóm (metadata.isGroup) và contact đã merge.
 *       Phân trang ổn định. Response: { items: [{ zaloUid, phone, phoneNormalized,
 *       displayName, threadType, lastInboundAt, zaloUsername, hasZalo, kbStatus,
 *       statusName }], total }.
 *
 * Auth: header `x-crm-sso-secret` so sánh timing-safe với CRM_SSO_SECRET (cùng
 * secret với SSO-lite /link — chỉ server đọc, KHÔNG xuống browser). Thiếu secret
 * cấu hình → 503 crm_sso_not_configured; sai/thiếu header → 401.
 *
 * Rollback: env CRM_SYNC_ENABLED=false tắt toàn bộ cầu nối (503 crm_sync_disabled).
 *
 * Nguyên tắc: KHÔNG log secret/header; KHÔNG copy nội dung tin nhắn; KHÔNG tạo
 * contact khi chưa match (NghiaCRM tự lazy-create phía CRM). Contact bị merge
 * (mergedInto != null) KHÔNG phải đích ghi danh tính.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { normalizePhone } from '../../shared/utils/phone.js';
import { deriveKbStatus } from '../contacts/contact-kb-status.js';
import { getCrmSsoSecret } from './crm-link-service.js';

/** Tắt cầu nối (rollback) — mặc định BẬT khi không set. */
function isCrmSyncEnabled(): boolean {
  return process.env.CRM_SYNC_ENABLED !== 'false';
}

/** Đã cảnh báo "chưa bind org" chưa — chỉ log 1 lần, không spam mỗi request. */
let warnedMissingOrg = false;

/**
 * Org mà cầu nối M2M được phép chạm tới (`CRM_SYNC_ORG_ID`).
 *
 * Một secret dùng chung không tự nói nó thuộc tổ chức nào: nếu không ghim org thì
 * request M2M đọc/ghi được Contact của MỌI org trong hệ multi-tenant — phá cô lập
 * tenant. Ghim org qua env biến secret thành "secret của org X".
 *
 * Chưa set → giữ hành vi cũ (tương thích deployment đang chạy) + cảnh báo 1 lần để
 * ops biết còn thiếu. Set → mọi query M2M bị giới hạn đúng org đó.
 */
function getCrmSyncOrgId(): string | null {
  const orgId = process.env.CRM_SYNC_ORG_ID?.trim() || null;
  if (!orgId && !warnedMissingOrg) {
    warnedMissingOrg = true;
    logger.warn('[crm-identity] CRM_SYNC_ORG_ID chưa set — cầu nối M2M không giới hạn org');
  }
  return orgId;
}

/** Độ dài an toàn giới hạn cho input M2M (postgres TEXT không cần, chỉ chống abuse). */
const MAX_ZALO_UID_LENGTH = 64;
const MAX_NAME_LENGTH = 255;

export interface ParsedIdentityBody {
  ok: true;
  zaloUid: string | null;
  phone: string | null; // raw, chỉ khi hợp lệ
  canonPhone: string | null; // normalizePhone(raw) — null nếu không chuẩn hoá được
  name: string | null;
}

export type ParseIdentityError =
  | 'invalid_body'
  | 'no_match_key'
  | 'zalo_uid_too_long'
  | 'name_too_long';

/**
 * Parse body POST /sync-identity an toàn (M2M, không tin input).
 * - zaloUid: trim, chặn > MAX_ZALO_UID_LENGTH (numeric Zalo UID nhưng giữ string).
 * - phone:   KHÔNG bắt buộc; nếu có nhưng không chuẩn hoá được → BỎ QUA phone
 *            (vẫn nhận name nếu hợp lệ) — tránh ghi rác vào phoneNormalized.
 * - name:    trim, chặn > MAX_NAME_LENGTH.
 * - Match key: cần ít nhất zaloUid HOẶC SĐT chuẩn hoá được (+84xxx).
 */
export function parseSyncIdentityBody(body: unknown): ParsedIdentityBody | { ok: false; error: ParseIdentityError } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_body' };
  }
  const raw = body as Record<string, unknown>;

  const zaloUid = typeof raw.zaloUid === 'string' ? raw.zaloUid.trim() : '';
  if (zaloUid.length > MAX_ZALO_UID_LENGTH) return { ok: false, error: 'zalo_uid_too_long' };

  const rawPhone = typeof raw.phone === 'string' ? raw.phone.trim() : '';
  const canonPhone = normalizePhone(rawPhone);

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (name.length > MAX_NAME_LENGTH) return { ok: false, error: 'name_too_long' };

  if (!zaloUid && !canonPhone) return { ok: false, error: 'no_match_key' };

  return {
    ok: true,
    zaloUid: zaloUid || null,
    phone: canonPhone ? rawPhone : null,
    canonPhone,
    name: name || null,
  };
}

/**
 * Build update cho Contact theo quy tắc "CRM thắng, không ghi blank đè non-empty":
 * chỉ đưa field nào có giá trị KHÔNG RỖNG. Trả null khi không có gì để ghi.
 */
export function buildContactIdentityUpdate(
  parsed: Pick<ParsedIdentityBody, 'phone' | 'canonPhone' | 'name'>,
): Prisma.ContactUpdateInput | null {
  const data: Prisma.ContactUpdateInput = {};
  if (parsed.canonPhone && parsed.phone) {
    data.phone = parsed.phone;
    // phoneNormalized auto-derive qua prisma-client extension khi ghi `phone`,
    // nhưng set tường minh để khỏi phụ thuộc extension ở mọi nơi.
    data.phoneNormalized = parsed.canonPhone;
  }
  if (parsed.name) data.crmName = parsed.name;
  return Object.keys(data).length > 0 ? data : null;
}

/**
 * displayName cho batch source — ưu tiên tên CRM, fallback tên Zalo (fullName),
 * rồi zaloUsername khi không có gì khác. null = để NghiaCRM tự fallback
 * "KH Zalo chưa rõ tên".
 */
export function resolveContactDisplayName(contact: {
  crmName: string | null;
  fullName: string | null;
  zaloUsername: string | null;
}): string | null {
  return contact.crmName?.trim() || contact.fullName?.trim() || contact.zaloUsername?.trim() || null;
}

function isGroupContact(metadata: unknown): boolean {
  return Boolean(metadata && typeof metadata === 'object' && !Array.isArray(metadata) && (metadata as { isGroup?: unknown }).isGroup === true);
}

/**
 * Parse phân trang batch: limit mặc định 100, tối đa 500; offset mặc định 0.
 * Giá trị lạ/âm → về default (M2M, không 500 do input xấu).
 */
export function parsePageQuery(query: unknown): { limit: number; offset: number } {
  const q = (query && typeof query === 'object' ? query : {}) as Record<string, unknown>;
  const limitRaw = Number(q.limit);
  const offsetRaw = Number(q.offset);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 100;
  const offset = Number.isInteger(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
  return { limit, offset };
}

/**
 * So sánh header x-crm-sso-secret với CRM_SSO_SECRET timing-safe.
 * Hash 2 vế (SHA-256) trước khi timingSafeEqual để không lộ độ dài thật.
 */
export function isCrmSsoSecretValid(provided: unknown, expectedSecret: string): boolean {
  if (typeof provided !== 'string' || !provided || !expectedSecret) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expectedSecret).digest();
  return timingSafeEqual(a, b);
}

/** preHandler chung: gate CRM_SYNC_ENABLED → verify header secret. */
async function requireCrmSsoSecret(request: FastifyRequest, reply: FastifyReply) {
  if (!isCrmSyncEnabled()) {
    return reply.status(503).send({ error: 'crm_sync_disabled' });
  }
  let expectedSecret: string;
  try {
    expectedSecret = getCrmSsoSecret();
  } catch {
    // Không tiết lộ chi tiết cấu hình ra ngoài — chỉ báo chưa cấu hình.
    return reply.status(503).send({ error: 'crm_sso_not_configured' });
  }
  const provided = request.headers['x-crm-sso-secret'];
  if (!isCrmSsoSecretValid(provided, expectedSecret)) {
    return reply.status(401).send({ error: 'Invalid or missing x-crm-sso-secret' });
  }
}

/** Prio/ổn định cho findFirst khi identity trùng nhiều org: hoạt động gần nhất, tạo sớm nhất. */
const IDENTITY_MATCH_ORDER = [
  { lastActivity: { sort: 'desc', nulls: 'last' } as const },
  { createdAt: 'asc' as const },
];

export async function crmIdentityRoutes(app: FastifyInstance): Promise<void> {
  // ── NghiaCRM → ZaloCRM: push danh tính KH ────────────────────────────────
  app.post<{ Body: unknown }>(
    '/api/v1/crm/sync-identity',
    {
      preHandler: [requireCrmSsoSecret],
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const parsed = parseSyncIdentityBody(request.body);
      if (!parsed.ok) {
        return reply.status(400).send({ error: parsed.error });
      }

      const crmSyncOrgId = getCrmSyncOrgId();

      // Match 1: global identity (zaloGlobalId) — Customer.zaloUid ưu tiên lưu globalId.
      let contact: { id: string } | null = null;
      if (parsed.zaloUid) {
        contact = await prisma.contact.findFirst({
          where: { zaloGlobalId: parsed.zaloUid, mergedInto: null, ...(crmSyncOrgId ? { orgId: crmSyncOrgId } : {}) },
          orderBy: IDENTITY_MATCH_ORDER,
          select: { id: true },
        });
      }
      // Match 2: legacy per-account zaloUid (tương thích KH cũ).
      if (!contact && parsed.zaloUid) {
        contact = await prisma.contact.findFirst({
          where: { zaloUid: parsed.zaloUid, mergedInto: null, ...(crmSyncOrgId ? { orgId: crmSyncOrgId } : {}) },
          orderBy: IDENTITY_MATCH_ORDER,
          select: { id: true },
        });
      }
      // Match 3: phoneNormalized.
      if (!contact && parsed.canonPhone) {
        contact = await prisma.contact.findFirst({
          where: { phoneNormalized: parsed.canonPhone, mergedInto: null, ...(crmSyncOrgId ? { orgId: crmSyncOrgId } : {}) },
          orderBy: IDENTITY_MATCH_ORDER,
          select: { id: true },
        });
      }

      if (!contact) {
        return { matched: false, contactId: null };
      }

      const update = buildContactIdentityUpdate(parsed);
      if (update) {
        try {
          await prisma.contact.update({ where: { id: contact.id }, data: update });
        } catch (err) {
          logger.error('[crm-identity] sync-identity update failed:', err);
          return reply.status(500).send({ error: 'internal_error' });
        }
      }

      logger.info('[crm-identity] sync ok', { matched: true, contactId: contact.id });
      return { matched: true, contactId: contact.id };
    },
  );

  // ── Batch source: NghiaCRM kéo danh sách KH Zalo ──────────────────────────
  app.get<{ Querystring: { limit?: string; offset?: string } }>(
    '/api/v1/crm/contacts',
    {
      preHandler: [requireCrmSsoSecret],
      config: { rateLimit: { max: 300, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const { limit, offset } = parsePageQuery(request.query);

      // Chốt 2026-11-20 (anh yêu cầu "kéo tất cả"): lấy MỌI contact có định danh Zalo
      // (zaloGlobalId — ổn định xuyên account — HOẶC zaloUid per-account; gộp thêm phone
      // chuẩn hoá cho KH CRM thuần), KHÔNG yêu cầu phải có hội thoại.
      // Vẫn loại KH đã merge; nhóm lọc chắc chắn ở JavaScript sau query (metadata JSON
      // có thể là {} hoặc thiếu path, Prisma NOT path không thống nhất giữa Postgres versions).
      const crmSyncOrgId = getCrmSyncOrgId();
      const where: Prisma.ContactWhereInput = {
        mergedInto: null,
        // Ghim org khi có CRM_SYNC_ORG_ID — secret M2M không được đọc chéo tenant.
        ...(crmSyncOrgId ? { orgId: crmSyncOrgId } : {}),
        OR: [
          { zaloGlobalId: { not: null } },
          { zaloUid: { not: null } },
          { phoneNormalized: { not: null } },
        ],
      };

      try {
        const rawItems = await prisma.contact.findMany({
          where,
          select: {
            zaloUid: true,
            zaloGlobalId: true,
            phone: true,
            metadata: true,
            phoneNormalized: true,
            crmName: true,
            fullName: true,
            zaloUsername: true,
            lastInboundAt: true,
            hasZalo: true,
            statusRef: { select: { name: true } },
            // Gom trạng thái kb từ N Friend rows của KH Cha (không filter theo nick).
            friends: { select: { friendshipStatus: true, hasConversation: true } },
          },
          orderBy: [
            { lastInboundAt: { sort: 'desc', nulls: 'last' } },
            { createdAt: 'desc' },
            { id: 'asc' },
          ],
        });
        const items = rawItems.filter((contact) => !isGroupContact(contact.metadata));
        const pageItems = items.slice(offset, offset + limit);

        return {
          items: pageItems.map((c) => ({
            zaloUid: c.zaloUid,
            zaloGlobalId: c.zaloGlobalId,
            phone: c.phone,
            phoneNormalized: c.phoneNormalized,
            displayName: resolveContactDisplayName(c),
            threadType: 'user' as const,
            lastInboundAt: c.lastInboundAt,
            zaloUsername: c.zaloUsername,
            // Khớp quy tắc aggregate display: có Friend row nghĩa là chắc chắn có Zalo.
            // Nếu không, giữ giá trị hasZalo thô để không biến unknown thành false.
            hasZalo: c.friends.length > 0 ? true : c.hasZalo,
            kbStatus: deriveKbStatus(c.friends),
            statusName: c.statusRef?.name ?? null,
          })),
          total: items.length,
        };
      } catch (err) {
        logger.error('[crm-identity] GET /contacts failed:', err);
        return reply.status(500).send({ error: 'internal_error' });
      }
    },
  );
}