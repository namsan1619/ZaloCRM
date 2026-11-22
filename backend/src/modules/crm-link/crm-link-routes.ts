// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * crm-link-routes.ts — Cầu nối SSO-lite ZaloCRM ↔ NghiaCRM (Phase 3).
 *
 *   GET /api/v1/crm/link?contactId=[&intent=match]  (JWT + requireGrant contact.view_all)
 *       ZaloCRM → CRM: mint SSO token từ SĐT chuẩn hoá + zaloUid + tên KH
 *       (crmName || fullName || zaloUid) của contact,
 *       trả { crmUrl: "<CRM_BASE_URL>/sso?token=<t>" } cho NghiaCRM login chéo.
 *       intent=match (deep link "Tư vấn KB"): gắn next="/customers?tab=match&q=<SĐT>"
 *       để NghiaCRM mở thẳng tab match lọc theo SĐT; không có intent thì giữ nguyên.
 *
 *   GET /api/v1/crm/sso?token=             (PUBLIC — login thay thế)
 *       NghiaCRM → ZaloCRM: verify HMAC + exp (timing-safe), tìm user theo
 *       payload.email, phát access + refresh token GIỐNG /auth/login (frontend
 *       persist qua useAuthStore.persistTokens) → { token, refreshToken, user }.
 *
 *   GET /api/v1/crm/resolve-chat?phone=    (JWT + requireGrant conversation.access)
 *       Sau login SSO, resolve hội thoại theo SĐT khách → { conversationId }
 *       hoặc { search: true } để frontend redirect đúng màn hình.
 *
 * Nguyên tắc: KHÔNG đưa secret xuống browser; KHÔNG copy nội dung tin nhắn;
 * KHÔNG đụng model/schema. Rate-limit nhẹ cho /sso + /resolve-chat.
 *
 * Auth:
 *   - /link        requireGrant('contact', 'view_all') — owner/admin legacy bypass
 *                  qua userHasGrant; nhóm quyền mới cần grant contact.view_all.
 *                  Chỉ level "xem toàn org" mới được bắc cầu sang CRM đối tác.
 *   - /sso         PUBLIC (là login thay thế — có verify HMAC + exp).
 *   - /resolve-chat requireGrant('conversation', 'access') (như GET /conversations).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { config } from '../../config/index.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { getProfile, type JwtPayload } from '../auth/auth-service.js';
import { issueRefreshToken } from '../auth/refresh-token-service.js';
import { auditSecurityAsync } from '../auth/security-audit.js';
import { runSystemQuery } from '../../shared/tenant/tenant-context.js';
import { normalizePhone } from '../../shared/utils/phone.js';
import {
  mintSsoToken,
  verifySsoToken,
  CrmSsoSecretMissingError,
  CrmSsoTokenInvalidError,
  type SsoTokenPayload,
} from './crm-link-service.js';

/** NghiaCRM (CRM đối tác) — base URL mặc định production, override qua CRM_BASE_URL. */
const CRM_BASE_URL = process.env.CRM_BASE_URL || 'https://crm.nghialand.com';

/**
 * Gộp mọi SĐT của contact thành danh sách candidate canonical (84xxx) theo thứ tự
 * độ tin cậy: phoneNormalized → phone → phone2 → phone3 → phonesExtra.
 * Chọn SĐT đầu tiên chuẩn hoá được — NghiaCRM dùng nó để search /khach-hang.
 */
function collectContactPhoneCandidates(contact: {
  phoneNormalized: string | null;
  phone: string | null;
  phone2: string | null;
  phone3: string | null;
  phonesExtra: unknown;
}): string[] {
  const out: string[] = [];
  const push = (value: string | null | undefined) => {
    const canon = normalizePhone(value);
    if (canon && !out.includes(canon)) out.push(canon);
  };
  push(contact.phoneNormalized);
  push(contact.phone);
  push(contact.phone2);
  push(contact.phone3);
  if (Array.isArray(contact.phonesExtra)) {
    for (const item of contact.phonesExtra) {
      if (item && typeof item === 'object' && typeof (item as { phone?: unknown }).phone === 'string') {
        push((item as { phone: string }).phone);
      }
    }
  }
  return out;
}

/** Metadata thiết bị để gắn vào refresh token (#7) — giống deviceMeta trong auth-routes. */
function deviceMeta(request: FastifyRequest) {
  return {
    ip: request.ip,
    userAgent: (request.headers['user-agent'] as string | undefined) ?? null,
  };
}

export async function crmLinkRoutes(app: FastifyInstance): Promise<void> {
  // ── ZaloCRM → NghiaCRM: mint SSO link ────────────────────────────────────
  app.get<{ Querystring: { contactId?: string; intent?: string } }>(
    '/api/v1/crm/link',
    { preHandler: [authMiddleware, requireGrant('contact', 'view_all')] },
    async (request, reply) => {
      const contactId = (request.query.contactId ?? '').trim();
      if (!contactId) {
        return reply.status(400).send({ error: 'Thiếu contactId' });
      }
      const intent = (request.query.intent ?? '').trim();
      const orgId = request.authCtx?.orgId ?? request.user?.orgId;
      if (!orgId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }

      const contact = await prisma.contact.findFirst({
        where: { id: contactId, orgId, mergedInto: null },
        select: {
          phone: true,
          phoneNormalized: true,
          phone2: true,
          phone3: true,
          phonesExtra: true,
          zaloUid: true,
          zaloGlobalId: true,
          fullName: true,
          crmName: true,
        },
      });
      if (!contact) {
        return reply.status(404).send({ error: 'Không tìm thấy khách hàng' });
      }

      // JWT access token CHỈ mang { id, orgId, role, typ, ... } — KHÔNG có claim email.
      // Phải đọc email thật từ DB (cùng user id trong org) để NghiaCRM tìm đúng owner.
      // Fallback: email ?? phone ?? id — khớp rule email claim của auth-service.
      const ssoUser = await prisma.user.findFirst({
        where: { id: request.user.id, orgId },
        select: { email: true, phone: true },
      });
      const ssoEmail = ssoUser?.email?.trim().toLowerCase() || ssoUser?.phone?.trim() || request.user.id;

      const phones = collectContactPhoneCandidates(contact);
      // Deep link "Tư vấn KB": NghiaCRM mở thẳng tab match lọc theo SĐT canonical đầu tiên
      // (q rỗng khi KH chưa có SĐT). Đường dẫn tương đối an toàn — NghiaCRM /sso chỉ
      // redirect khi next bắt đầu "/" và không phải "//".
      const next = intent === 'match'
        ? `/customers?tab=match&q=${encodeURIComponent(phones[0] ?? '')}`
        : null;
      let ssoToken: string;
      try {
        ssoToken = mintSsoToken({
          email: ssoEmail,
          phone: phones[0] ?? null,
          // Chốt 2026-11-20: uid = zaloGlobalId (ổn định xuyên account) TRƯỚC, fallback zaloUid.
          uid: contact.zaloGlobalId?.trim() || contact.zaloUid?.trim() || null,
          name: contact.crmName?.trim() || contact.fullName?.trim() || contact.zaloGlobalId?.trim() || contact.zaloUid?.trim() || null,
          next,
        });
      } catch (err) {
        if (err instanceof CrmSsoSecretMissingError) {
          return reply.status(503).send({ error: err.message, code: err.code });
        }
        throw err;
      }

      const crmUrl = `${CRM_BASE_URL.replace(/\/+$/, '')}/sso?token=${encodeURIComponent(ssoToken)}`;
      return { crmUrl };
    },
  );

  // ── NghiaCRM → ZaloCRM: login thay thế qua SSO token ─────────────────────
  // PUBLIC — không cần JWT (đây chính là login). Rate-limit nhẹ 20 req/min/IP.
  app.get<{ Querystring: { token?: string } }>(
    '/api/v1/crm/sso',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const rawToken = (request.query.token ?? '').trim();
      if (!rawToken) {
        return reply.status(400).send({ error: 'Thiếu token' });
      }

      let payload: SsoTokenPayload;
      try {
        payload = verifySsoToken(rawToken);
      } catch (err) {
        if (err instanceof CrmSsoTokenInvalidError) {
          return reply.status(401).send({ error: err.message, code: err.code });
        }
        if (err instanceof CrmSsoSecretMissingError) {
          return reply.status(503).send({ error: err.message, code: err.code });
        }
        throw err;
      }

      // Tìm user theo email KHI CHƯA biết org → runSystemQuery (như /auth/login).
      const user = await runSystemQuery(() =>
        prisma.user.findUnique({ where: { email: payload.email } }),
      );
      if (!user || !user.isActive) {
        return reply.status(401).send({ error: 'Tài khoản không tồn tại hoặc đã bị khoá', code: 'user_inactive' });
      }

      // Phát access + refresh token y hệt /auth/login — tái dùng auth-service,
      // KHÔNG tái sinh logic (shape giữ nguyên cho useAuthStore.persistTokens).
      const jwtPayload: JwtPayload = {
        id: user.id,
        email: user.email ?? user.phone ?? user.id,
        role: user.role,
        orgId: user.orgId,
        tv: user.jwtTokenVersion,
      };
      const token = app.jwt.sign({ ...jwtPayload, typ: 'access' }, { expiresIn: config.accessTokenTtl });
      const refresh = await issueRefreshToken(user.id, deviceMeta(request));
      const profile = await getProfile(user.id);
      auditSecurityAsync({
        action: 'login_success',
        orgId: user.orgId,
        userId: user.id,
        details: { method: 'crm_sso', ip: request.ip },
      });
      // Payload SSO mang thông tin KHÁCH HÀNG (phone/name) — trả riêng ở top-level
      // để frontend resolve đúng hội thoại, KHÔNG lẫn với phone của user đăng nhập.
      // Cả `phone` (frontend hiện tại) lẫn `ssoPhone` (tên rõ nghĩa) đều trỏ cùng giá trị.
      return {
        token,
        refreshToken: refresh.token,
        user: { ...jwtPayload, ...profile },
        phone: payload.phone ?? null,
        ssoPhone: payload.phone ?? null,
        ssoName: payload.name ?? null,
      };
    },
  );

  // ── Sau SSO: resolve hội thoại theo SĐT khách ────────────────────────────
  app.get<{ Querystring: { phone?: string } }>(
    '/api/v1/crm/resolve-chat',
    {
      preHandler: [authMiddleware, requireGrant('conversation', 'access')],
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const canon = normalizePhone(request.query.phone ?? '');
      if (!canon) {
        return reply.status(400).send({ error: 'SĐT không hợp lệ' });
      }
      const orgId = request.authCtx?.orgId ?? request.user?.orgId;
      if (!orgId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }

      // Contact khớp: ưu tiên phoneNormalized (canonical), fallback phone2/phone3.
      const contact = await prisma.contact.findFirst({
        where: {
          orgId,
          mergedInto: null,
          OR: [{ phoneNormalized: canon }, { phone2: canon }, { phone3: canon }],
        },
        select: {
          id: true,
          conversations: {
            where: { deletedAt: null },
            orderBy: { lastMessageAt: 'desc' },
            take: 1,
            select: { id: true },
          },
        },
      });

      // Chỉ trả conversationId (metadata) — KHÔNG bao giờ nội dung tin nhắn.
      const conversationId = contact?.conversations?.[0]?.id ?? null;
      return conversationId ? { conversationId } : { search: true };
    },
  );
}