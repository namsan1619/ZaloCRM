// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * outreach-routes.ts — API chiến dịch gửi hàng loạt từ Tệp khách hàng (Community).
 *
 *   GET  /api/v1/customer-lists/:id/campaign-preview
 *        → đếm khách đủ điều kiện trước khi tạo (sale thấy quy mô + thời gian dự kiến).
 *   POST /api/v1/customer-lists/:id/campaigns          → tạo + chạy nền.
 *   GET  /api/v1/customer-lists/:id/campaigns          → chiến dịch gần đây của tệp.
 *   GET  /api/v1/outreach-campaigns/:campaignId        → tiến độ + vài khách gần nhất.
 *   POST /api/v1/outreach-campaigns/:campaignId/pause  → tạm dừng
 *   POST /api/v1/outreach-campaigns/:campaignId/resume → chạy tiếp
 *   POST /api/v1/outreach-campaigns/:campaignId/cancel → huỷ
 *
 * Chỉ đăng ký ở bản Community (app.ts gate khi _ee bundle vắng mặt) — bản Extension
 * có engine Mục tiêu/Sequence riêng.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { checkAccess } from '../zalo/zalo-route-helpers.js';
import { getOwnerScope, applyOwnerScope } from '../rbac/owner-scope.js';
import {
  createOutreachCampaign,
  previewOutreachCampaign,
  setCampaignStatus,
  CAMPAIGN_KIND_LABEL,
  type CampaignKind,
} from './outreach-runner.js';

interface PreviewQuery {
  kind?: string;
  zaloAccountId?: string;
  delaySeconds?: string;
}

interface CreateBody {
  kind?: string;
  zaloAccountId?: string;
  message?: string;
  delaySeconds?: number;
  maxTargets?: number;
}

function parseKind(raw: unknown): CampaignKind | null {
  return raw === 'friend_request' || raw === 'message' ? raw : null;
}

export async function outreachCampaignRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  /** Scope tệp theo quyền chủ sở hữu (giống list-routes) trước khi thao tác. */
  async function findListForUser(request: FastifyRequest, listId: string) {
    const user = request.user!;
    const ownerScope = await getOwnerScope({
      userId: user.id,
      orgId: user.orgId,
      legacyRole: user.role,
      resource: 'customer_list',
    });
    const where: Record<string, unknown> = { id: listId, orgId: user.orgId };
    Object.assign(where, applyOwnerScope(ownerScope));
    return prisma.customerList.findFirst({ where: where as never, select: { id: true, name: true } });
  }

  // ─── GET /customer-lists/:id/campaign-preview ───
  app.get<{ Params: { id: string }; Querystring: PreviewQuery }>(
    '/api/v1/customer-lists/:id/campaign-preview',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { kind: rawKind, zaloAccountId, delaySeconds } = request.query as PreviewQuery;
      const kind = parseKind(rawKind);
      if (!kind) return reply.status(400).send({ error: 'kind_invalid' });
      if (!zaloAccountId) return reply.status(400).send({ error: 'zaloAccountId_required' });

      const list = await findListForUser(request, id);
      if (!list) return reply.status(404).send({ error: 'list_not_found' });
      if (!(await checkAccess(request, reply, zaloAccountId, 'chat'))) return;

      const preview = await previewOutreachCampaign({
        orgId: request.user!.orgId,
        listId: id,
        kind,
        zaloAccountId,
        delaySeconds: Number(delaySeconds) || 30,
      });
      return reply.send({ ...preview, kindLabel: CAMPAIGN_KIND_LABEL[kind] });
    },
  );

  // ─── POST /customer-lists/:id/campaigns ───
  app.post<{ Params: { id: string }; Body: CreateBody }>(
    '/api/v1/customer-lists/:id/campaigns',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user!;
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as CreateBody;
      const kind = parseKind(body.kind);
      if (!kind) return reply.status(400).send({ error: 'kind_invalid' });
      if (!body.zaloAccountId) return reply.status(400).send({ error: 'zaloAccountId_required' });
      if (!body.message?.trim()) return reply.status(400).send({ error: 'message_required' });

      const list = await findListForUser(request, id);
      if (!list) return reply.status(404).send({ error: 'list_not_found' });
      if (!(await checkAccess(request, reply, body.zaloAccountId, 'chat'))) return;

      try {
        const campaign = await createOutreachCampaign({
          orgId: user.orgId,
          userId: user.id,
          listId: id,
          kind,
          zaloAccountId: body.zaloAccountId,
          message: body.message,
          delaySeconds: Number(body.delaySeconds) || 30,
          maxTargets: Number(body.maxTargets) || 0,
        });
        return reply.status(201).send({ ok: true, ...campaign });
      } catch (err) {
        const code = String((err as Error)?.message ?? err);
        const known: Record<string, string> = {
          no_eligible_targets: 'Tệp không có khách nào đủ điều kiện cho chiến dịch này.',
          message_required: 'Chưa nhập nội dung tin nhắn.',
          list_not_found: 'Không tìm thấy tệp khách hàng.',
          nick_not_found: 'Nick Zalo không hợp lệ hoặc đã bị xoá.',
        };
        if (known[code]) return reply.status(400).send({ error: code, detail: known[code] });
        logger.error({ err, listId: id }, '[outreach] create failed');
        return reply.status(500).send({ error: 'internal_error' });
      }
    },
  );

  // ─── GET /customer-lists/:id/campaigns ───
  app.get<{ Params: { id: string } }>(
    '/api/v1/customer-lists/:id/campaigns',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user!;
      const { id } = request.params as { id: string };
      const list = await findListForUser(request, id);
      if (!list) return reply.status(404).send({ error: 'list_not_found' });

      const rows = await prisma.outreachCampaign.findMany({
        where: { orgId: user.orgId, customerListId: id },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: {
          id: true, name: true, kind: true, status: true, message: true,
          totalTargets: true, sentCount: true, failedCount: true, skippedCount: true,
          lastError: true, createdAt: true, finishedAt: true,
        },
      });
      return reply.send({ campaigns: rows });
    },
  );

  /** Chiến dịch do user/org tạo — dùng cho cả progress lẫn nút điều khiển. */
  async function findCampaignForUser(request: FastifyRequest, campaignId: string) {
    return prisma.outreachCampaign.findFirst({
      where: { id: campaignId, orgId: request.user!.orgId },
      select: { id: true, status: true, customerListId: true },
    });
  }

  // ─── GET /outreach-campaigns/:campaignId ───
  app.get<{ Params: { campaignId: string } }>(
    '/api/v1/outreach-campaigns/:campaignId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { campaignId } = request.params as { campaignId: string };
      const campaign = await prisma.outreachCampaign.findFirst({
        where: { id: campaignId, orgId: request.user!.orgId },
      });
      if (!campaign) return reply.status(404).send({ error: 'campaign_not_found' });

      // Đếm trực tiếp từ target để progress không lệch nếu runner đang chạy dở.
      const grouped = await prisma.outreachCampaignTarget.groupBy({
        by: ['status'],
        where: { campaignId },
        _count: true,
      });
      const counts = Object.fromEntries(grouped.map((g) => [g.status, g._count]));
      const recent = await prisma.outreachCampaignTarget.findMany({
        where: { campaignId, status: { not: 'pending' } },
        orderBy: { processedAt: 'desc' },
        take: 20,
        select: {
          id: true, name: true, phone: true, status: true,
          errorCode: true, errorDetail: true, processedAt: true,
        },
      });

      return reply.send({
        campaign: {
          id: campaign.id,
          name: campaign.name,
          kind: campaign.kind,
          kindLabel: CAMPAIGN_KIND_LABEL[campaign.kind as CampaignKind] ?? campaign.kind,
          status: campaign.status,
          message: campaign.message,
          delaySeconds: campaign.delaySeconds,
          totalTargets: campaign.totalTargets,
          createdAt: campaign.createdAt,
          finishedAt: campaign.finishedAt,
          lastError: campaign.lastError,
        },
        counts: {
          pending: counts.pending ?? 0,
          sent: counts.sent ?? 0,
          failed: counts.failed ?? 0,
          skipped: counts.skipped ?? 0,
        },
        recentTargets: recent,
      });
    },
  );

  // ─── POST /outreach-campaigns/:campaignId/{pause|resume|cancel} ───
  app.post<{ Params: { campaignId: string } }>(
    '/api/v1/outreach-campaigns/:campaignId/pause',
    async (request, reply) => {
      const { campaignId } = request.params as { campaignId: string };
      const found = await findCampaignForUser(request, campaignId);
      if (!found) return reply.status(404).send({ error: 'campaign_not_found' });
      const result = await setCampaignStatus(request.user!.orgId, campaignId, 'pause');
      return reply.send(result);
    },
  );

  app.post<{ Params: { campaignId: string } }>(
    '/api/v1/outreach-campaigns/:campaignId/resume',
    async (request, reply) => {
      const { campaignId } = request.params as { campaignId: string };
      const found = await findCampaignForUser(request, campaignId);
      if (!found) return reply.status(404).send({ error: 'campaign_not_found' });
      const result = await setCampaignStatus(request.user!.orgId, campaignId, 'resume');
      return reply.send(result);
    },
  );

  app.post<{ Params: { campaignId: string } }>(
    '/api/v1/outreach-campaigns/:campaignId/cancel',
    async (request, reply) => {
      const { campaignId } = request.params as { campaignId: string };
      const found = await findCampaignForUser(request, campaignId);
      if (!found) return reply.status(404).send({ error: 'campaign_not_found' });
      const result = await setCampaignStatus(request.user!.orgId, campaignId, 'cancel');
      return reply.send(result);
    },
  );
}
