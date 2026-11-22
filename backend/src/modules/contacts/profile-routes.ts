/**
 * profile-routes.ts — Endpoint "Hồ sơ KH tổng hợp" (ContactProfileView).
 *
 * Endpoint:
 *   GET /api/v1/contacts/:id/profile
 *     - contact: demo fields mở rộng (email/address/occupation/3 SĐT/demographics)
 *     - friends: toàn bộ nick Zalo (per-pair, ghost + archived loại trừ) kèm điểm/trạng thái
 *     - aggregateScore: MAX(leadScore) các nick (fallback Contact.leadScore)
 *     - aggregateTags: UNION(Contact.tags, Friend.crmTagsPerNick) dedupe
 *     - primaryOwner: owner của nick có điểm cao nhất + tương tác 14 ngày
 *     - timeline: ActivityLog của contact (entityType='contact', top 50)
 *
 * Auth: giống GET /contacts/:id — RBAC contact/access + assertContactVisible + zalo scope
 * + redact PII (contentClass 'mixed' vì chứa email/phone).
 *
 * LƯU Ý: register trong app.ts dưới tên `contactProfileRoutes` để tránh trùng
 * `profileRoutes` của module zalo (zalo-accounts/:accountId/profile).
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { assertContactVisible } from './contact-scope.js';
import { AGGREGATE_INCLUDE } from './contact-aggregate-display.js';
import { getZaloScope } from '../zalo/zalo-scope.js';
import { type FriendRow } from '../../shared/friend-serializer.js';

/** Đọc mảng chuỗi từ field Json (tags / crmTagsPerNick). */
function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim());
}

export async function contactProfileRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  app.get('/api/v1/contacts/:id/profile', {
    config: { contentClass: 'mixed' as const, rbacResource: 'contact' as const, rbacAction: 'access' as const },
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!;
      const { id } = request.params as { id: string };

      const visible = await assertContactVisible({
        userId: user.id, orgId: user.orgId, legacyRole: user.role, contactId: id,
      });
      if (!visible) return reply.status(404).send({ error: 'Contact not found' });

      // AGGREGATE_INCLUDE đã gồm: statusRef + friends (filter ghost/archived qua
      // FRIEND_INCLUDE + where) + contactAccess — dùng đúng chuẩn GET /:id.
      const contact = await prisma.contact.findFirst({
        where: { id, orgId: user.orgId },
        include: {
          assignedUser: { select: { id: true, fullName: true } },
          ...AGGREGATE_INCLUDE,
        },
      });
      if (!contact) return reply.status(404).send({ error: 'Contact not found' });

      // Filter nick theo quyền xem zalo scope của viewer (giống GET /:id)
      const isAdmin = user.role === 'owner' || user.role === 'admin';
      const zScope = isAdmin ? null : await getZaloScope(user.id, user.orgId, user.role);
      const visibleZaloIds: Set<string> | null = zScope ? new Set(zScope.accessibleIds) : null;
      const friendsRaw = (contact as unknown as { friends?: FriendRow[] }).friends ?? [];
      const visibleFriends = visibleZaloIds
        ? friendsRaw.filter((f) => visibleZaloIds.has(f.zaloAccountId))
        : friendsRaw;

      // displayName tổng hợp: crmName || fullName (như header cột 4)
      const displayName = contact.crmName ?? contact.fullName ?? contact.zaloUid ?? contact.id;

      // Tags UNION
      const tagSet = new Set<string>();
      for (const t of readStringArray(contact.tags)) tagSet.add(t);
      for (const f of visibleFriends) {
        for (const t of readStringArray(f.crmTagsPerNick)) tagSet.add(t);
      }
      const aggregateTags = [...tagSet].sort((a, b) => a.localeCompare(b));

      // Score: MAX(leadScore) các nick; nếu Contact.leadScore đã cache cao hơn thì dùng nó
      const aggregateScore = visibleFriends.length > 0
        ? Math.max(contact.leadScore, ...visibleFriends.map((f) => f.leadScore ?? 0))
        : contact.leadScore;

      // primaryOwner: owner của nick có điểm cao + inbound 14 ngày gần nhất
      const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      const ranked = [...visibleFriends].sort((a, b) => b.leadScore - a.leadScore);
      const topRecent = ranked.find((f) => f.lastInboundAt && f.lastInboundAt >= fourteenDaysAgo) ?? ranked[0];
      const primaryOwner = topRecent?.zaloAccount?.owner
        ? { userId: topRecent.zaloAccount.owner.id, userName: topRecent.zaloAccount.owner.fullName }
        : contact.assignedUser
          ? { userId: contact.assignedUser.id, userName: contact.assignedUser.fullName }
          : null;

      // Timeline: ActivityLog của contact
      const activities = await prisma.activityLog.findMany({
        where: { orgId: user.orgId, entityType: 'contact', entityId: id },
        select: {
          id: true, action: true, category: true, createdAt: true,
          user: { select: { id: true, fullName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });

      // PII redaction
      const { buildPrivacyContext, shouldRedactContactPii, redactContact } = await import('../privacy/redact.js');
      const privacyCtx = await buildPrivacyContext(request);
      const shouldRedact = await shouldRedactContactPii(contact.id, privacyCtx);

      const payload = {
        contact: {
          id: contact.id,
          displayName,
          fullName: contact.fullName,
          crmName: contact.crmName,
          email: contact.email,
          addressLine: contact.addressLine,
          occupation: contact.occupation,
          phone: contact.phone,
          phone2: contact.phone2,
          phone3: contact.phone3,
          gender: contact.gender,
          birthDate: contact.birthDate,
          birthYear: contact.birthYear,
          province: contact.province,
          district: contact.district,
          ward: contact.ward,
          leadScore: contact.leadScore,
          statusId: contact.statusId,
          statusName: contact.statusRef?.name ?? null,
          avatarUrl: contact.avatarUrl,
        },
        // Map đúng shape contract (không trả raw Friend row — tránh lộ field nội bộ
        // như crmTagsPerNick / scoreBreakdown / preview tin nhắn).
        friends: visibleFriends.map((f) => ({
          id: f.id,
          zaloUid: f.zaloUidInNick,
          accountId: f.zaloAccountId,
          accountName: f.zaloAccount?.displayName ?? null,
          displayName: f.zaloDisplayName,
          aliasInNick: f.aliasInNick,
          leadScore: f.leadScore ?? 0,
          statusName: f.statusRef?.name ?? null,
          relationshipKind: f.relationshipKind,
          totalInbound: f.totalInbound,
          totalOutbound: f.totalOutbound,
          lastInboundAt: f.lastInboundAt,
        })),
        aggregateScore,
        aggregateTags,
        primaryOwner,
        timeline: activities.map((a) => ({
          id: a.id,
          action: a.action,
          category: a.category,
          createdAt: a.createdAt,
          actorName: a.user?.fullName ?? null,
        })),
      };

      return shouldRedact ? redactContact(payload as any, privacyCtx) : payload;
    } catch (err) {
      logger.error('[profile] Get contact profile error:', err);
      return reply.status(500).send({ error: 'Failed to fetch contact profile' });
    }
  });
}