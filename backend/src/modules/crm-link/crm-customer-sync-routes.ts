// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * crm-customer-sync-routes.ts — ZaloCRM KÉO khách hàng từ NghiaCRM (M2M).
 *
 *   POST /api/v1/crm/sync-customers   (JWT + requireGrant contact.create)
 *       ZaloCRM chủ động kéo danh sách khách của NghiaCRM về, ghi vào Contact.
 *
 *   Ai gọi:  user CRM trong ZaloCRM (quản trị viên/đồng bộ tay) hoặc job nội bộ
 *            ZaloCRM bấm "Đồng bộ KH từ NghiaCRM". Endpoint phía ZaloCRM xác thực
 *            bằng JWT + grant contact.create (quyền của user); ngược lại ZaloCRM
 *            gọi NghiaCRM bằng secret M2M dùng chung (header x-crm-sso-secret) để
 *            NghiaCRM nhận ra đối tác tin cậy.
 *       Trả:    { ok: true, result: { created, updated, skipped, errors, total } }.
 *               total = số KH CRM đã xử lý trong lần chạy này.
 *
 *   RANH GIỚI SỞ HỮU DỮ LIỆU (quan trọng — tránh 2 hệ ghi đè lẫn nhau):
 *     • NghiaCRM SỞ HỮU: statusCode (trạng thái lead), name, phone.
 *       → ZaloCRM áp quy tắc "CRM thắng": chỉ ghi tên khi giá trị mới KHÁC giá trị
 *         đang có; chỉ ghi SĐT khi ZaloCRM đang TRỐNG; chỉ ghi status khi tên
 *         status tương ứng ĐÃ CÓ trong bảng Status của org (KHÔNG tự tạo Status).
 *     • ZaloCRM SỞ HỮU: kbStatus (trạng thái kết bạn) — suy ra từ Friend rows cục
 *       bộ. Route này KHÔNG ghi kbStatus; giá trị hiển thị được đọc lại từ dữ liệu
 *       Friend ở lần đọc kế tiếp (GET /api/v1/crm/contacts).
 *
 *   Rollback: env CRM_SYNC_ENABLED=false → 503 crm_sync_disabled (tắt cả chiều
 *             push lẫn chiều pull của cầu nối CRM).
 *
 *   Nguyên tắc: KHÔNG log secret/header; KHÔNG tạo Status mới; lỗi 1 dòng KH KHÔNG
 *   được làm hỏng cả lô (đếm errors rồi đi tiếp).
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { normalizePhone } from '../../shared/utils/phone.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { getCrmSsoSecret } from './crm-link-service.js';

/** Tắt cầu nối (rollback) — mặc định BẬT khi không set. */
function isCrmSyncEnabled(): boolean {
  return process.env.CRM_SYNC_ENABLED !== 'false';
}

/** NghiaCRM (CRM đối tác) — base URL mặc định production, override qua CRM_BASE_URL. */
const CRM_BASE_URL_DEFAULT = 'https://crm.nghialand.com';

/** Số KH mỗi trang kéo về từ NghiaCRM. */
const BATCH = 100;
/** Trần số trang — chống vòng lặp vô hạn khi total lệch. */
const MAX_PAGES = 500;
/** Timeout mỗi lần gọi NghiaCRM. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * NghiaCRM statusCode → tên Status của ZaloCRM.
 * Bảng Status mặc định của org có 8 dòng: Mới/Tiếp cận/Hẹn gặp/Nóng/Tiềm năng/
 * Chốt/Thất Bại/Mất. Tên KHÔNG có trong bảng Status → BỎ QUA ghi status (không tạo).
 */
const CRM_STATUS_NAME_BY_CODE: Record<string, string> = {
  NEW: 'Mới',
  CONTACTED: 'Tiếp cận',
  CONSULTED: 'Tiếp cận',
  MEETING_SCHEDULED: 'Hẹn gặp',
  HOT: 'Nóng',
  POTENTIAL: 'Tiềm năng',
  CONSIDERING: 'Tiềm năng',
  WON: 'Chốt',
  LOST: 'Thất Bại',
  LOST_DEAD: 'Mất',
};

/** Shape 1 KH trả về từ GET /api/v1/crm/customers của NghiaCRM. */
interface CrmCustomerItem {
  name?: string | null;
  phone?: string | null;
  zaloUid?: string | null;
  hasZalo?: boolean | null;
  statusCode?: string | null;
}

/** Shape payload phân trang của NghiaCRM. */
interface CrmCustomersPayload {
  items?: unknown;
  total?: unknown;
}

/** Prio/ổn định khi identity trùng nhiều row: hoạt động gần nhất, tạo sớm nhất. */
const CONTACT_MATCH_ORDER = [
  { lastActivity: { sort: 'desc', nulls: 'last' } as const },
  { createdAt: 'asc' as const },
];

/** Field cần đọc khi match + so sánh "đã thay đổi chưa". */
const CONTACT_MATCH_SELECT = {
  id: true,
  crmName: true,
  phone: true,
  statusId: true,
  hasZalo: true,
} as const;

type ContactMatch = {
  id: string;
  crmName: string | null;
  phone: string | null;
  statusId: string | null;
  hasZalo: boolean | null;
};

/** Kết quả 1 dòng KH sau khi upsert. */
type UpsertOutcome = 'created' | 'updated' | 'skipped';

/**
 * Chuẩn hoá 1 dòng payload từ NghiaCRM về shape nội bộ.
 * Không tin input: thiếu/sai kiểu → rỗng/null.
 */
function readCrmCustomerItem(raw: unknown): CrmCustomerItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  return {
    name: str(r.name),
    phone: str(r.phone),
    zaloUid: str(r.zaloUid),
    hasZalo: bool(r.hasZalo),
    statusCode: str(r.statusCode),
  };
}

/**
 * Match 1 Contact theo thứ tự khóa: zaloGlobalId → zaloUid → phoneNormalized.
 * NghiaCRM lưu global id trong `zaloUid` (cùng quy tắc với POST /sync-identity).
 * Mọi query giới hạn theo org + mergedInto=null (contact đã merge không phải đích ghi).
 */
async function findExistingContact(
  orgId: string,
  zaloUid: string | null,
  canonPhone: string | null,
): Promise<ContactMatch | null> {
  if (zaloUid) {
    const byGlobalId = await prisma.contact.findFirst({
      where: { orgId, mergedInto: null, zaloGlobalId: zaloUid },
      orderBy: CONTACT_MATCH_ORDER,
      select: CONTACT_MATCH_SELECT,
    });
    if (byGlobalId) return byGlobalId;
  }
  if (zaloUid) {
    const byZaloUid = await prisma.contact.findFirst({
      where: { orgId, mergedInto: null, zaloUid },
      orderBy: CONTACT_MATCH_ORDER,
      select: CONTACT_MATCH_SELECT,
    });
    if (byZaloUid) return byZaloUid;
  }
  if (canonPhone) {
    const byPhone = await prisma.contact.findFirst({
      where: { orgId, mergedInto: null, phoneNormalized: canonPhone },
      orderBy: CONTACT_MATCH_ORDER,
      select: CONTACT_MATCH_SELECT,
    });
    if (byPhone) return byPhone;
  }
  return null;
}

/**
 * Upsert 1 KH từ NghiaCRM vào Contact.
 *
 * Match → chỉ cập nhật field nào THÊM thông tin (tên khác, SĐT đang trống, status
 * khác, hasZalo chưa biết). Không có gì đổi → 'skipped'.
 * Không match → tạo mới với source='crm_sync'.
 */
async function upsertContact(
  item: CrmCustomerItem,
  orgId: string,
  statusByName: Map<string, string>,
): Promise<UpsertOutcome> {
  const name = item.name ?? null;
  const phone = item.phone ?? null;
  // NghiaCRM chuẩn hoá SĐT theo kiểu +84xxx, ZaloCRM dùng 84xxx → normalize về
  // canonical của ZaloCRM trước khi so khớp/ghi.
  const canonPhone = phone ? normalizePhone(phone) ?? phone : null;
  const zaloUid = item.zaloUid ?? null;

  const statusName = item.statusCode ? CRM_STATUS_NAME_BY_CODE[item.statusCode] : undefined;
  // Tên status không có trong bảng Status của org → bỏ qua ghi status (KHÔNG tạo mới).
  const statusId = statusName ? statusByName.get(statusName) ?? null : null;

  const contact = await findExistingContact(orgId, zaloUid, canonPhone);

  if (!contact) {
    await prisma.contact.create({
      data: {
        orgId,
        source: 'crm_sync',
        crmName: name,
        fullName: null,
        phone,
        phoneNormalized: canonPhone,
        zaloUid,
        zaloGlobalId: zaloUid,
        hasZalo: item.hasZalo ?? (zaloUid ? true : null),
        statusId,
      },
    });
    return 'created';
  }

  const data: Prisma.ContactUncheckedUpdateInput = {};
  let changed = false;

  // Tên: CRM thắng khi khác giá trị đang có.
  if (name && name !== contact.crmName) {
    data.crmName = name;
    changed = true;
  }
  // SĐT: chỉ điền khi ZaloCRM đang TRỐNG (không ghi đè SĐT đang có).
  if (phone && !contact.phone) {
    data.phone = phone;
    data.phoneNormalized = canonPhone;
    changed = true;
  }
  // Trạng thái lead: CRM thắng khi resolve được và khác trạng thái hiện tại.
  if (statusId && statusId !== contact.statusId) {
    data.statusId = statusId;
    changed = true;
  }
  // hasZalo: chỉ điền khi chưa biết (null).
  if (contact.hasZalo === null && item.hasZalo !== null && item.hasZalo !== undefined) {
    data.hasZalo = item.hasZalo;
    changed = true;
  }

  if (!changed) return 'skipped';

  await prisma.contact.update({ where: { id: contact.id }, data });
  return 'updated';
}

export async function crmCustomerSyncRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/v1/crm/sync-customers',
    {
      preHandler: [authMiddleware, requireGrant('contact', 'create')],
      config: { rateLimit: { max: 4, timeWindow: '1 minute' } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!isCrmSyncEnabled()) {
        return reply.status(503).send({ error: 'crm_sync_disabled' });
      }

      let secret: string;
      try {
        secret = getCrmSsoSecret();
      } catch {
        // Không tiết lộ chi tiết cấu hình ra ngoài — chỉ báo chưa cấu hình.
        return reply.status(503).send({ error: 'crm_sso_not_configured' });
      }

      const orgId = request.authCtx?.orgId ?? request.user?.orgId;
      if (!orgId) {
        return reply.status(401).send({ error: 'unauthorized' });
      }

      const crmBase = (process.env.CRM_BASE_URL || CRM_BASE_URL_DEFAULT).replace(/\/+$/, '');

      // Bọc trong tenant scope tường minh — mọi prisma call bên dưới đều thuộc org
      // của request (RLS đọc app.current_org từ context này).
      return withTenant(orgId, async () => {
        // Bảng status của org — dựng 1 lần trước vòng lặp (Map name -> id).
        const statusRows = await prisma.status.findMany({
          where: { orgId },
          select: { id: true, name: true },
        });
        const statusByName = new Map<string, string>();
        for (const s of statusRows) statusByName.set(s.name, s.id);

        let created = 0;
        let updated = 0;
        let skipped = 0;
        let errors = 0;
        let total = 0;

        let offset = 0;
        let pages = 0;

        while (pages < MAX_PAGES) {
          pages += 1;

          let res: Response;
          try {
            res = await fetch(`${crmBase}/api/v1/crm/customers?limit=${BATCH}&offset=${offset}`, {
              headers: { 'x-crm-sso-secret': secret },
              cache: 'no-store',
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
          } catch (err) {
            logger.error('[crm-customer-sync] không gọi được NghiaCRM:', err);
            return reply.status(502).send({ error: 'CRM_UNREACHABLE' });
          }

          if (!res.ok) {
            logger.error('[crm-customer-sync] NghiaCRM trả lỗi', { status: res.status, offset });
            return reply.status(502).send({ error: 'CRM_FETCH_FAILED' });
          }

          let payload: CrmCustomersPayload;
          try {
            payload = (await res.json()) as CrmCustomersPayload;
          } catch (err) {
            logger.error('[crm-customer-sync] payload NghiaCRM không parse được:', err);
            return reply.status(502).send({ error: 'CRM_FETCH_FAILED' });
          }

          const rawItems = Array.isArray(payload.items) ? payload.items : [];
          const crmTotal = typeof payload.total === 'number' ? payload.total : rawItems.length;

          for (const raw of rawItems) {
            const item = readCrmCustomerItem(raw);
            if (!item) {
              errors += 1;
              total += 1;
              continue;
            }
            try {
              const outcome = await upsertContact(item, orgId, statusByName);
              if (outcome === 'created') created += 1;
              else if (outcome === 'updated') updated += 1;
              else skipped += 1;
            } catch (err) {
              errors += 1;
              logger.error('[crm-customer-sync] lỗi upsert 1 KH:', err);
            }
            total += 1;
          }

          if (rawItems.length === 0) break;
          offset += rawItems.length;
          if (offset >= crmTotal) break;
        }

        logger.info('[crm-customer-sync] hoàn tất', {
          created,
          updated,
          skipped,
          errors,
          total,
        });
        return { ok: true, result: { created, updated, skipped, errors, total } };
      });
    },
  );
}
