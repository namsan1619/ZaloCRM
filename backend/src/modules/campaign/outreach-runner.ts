// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * outreach-runner.ts — Engine chiến dịch gửi hàng loạt từ Tệp khách hàng (Community).
 *
 * Vì sao có file này: 2 nút "Tạo campain từ tệp này" / "Tạo Mục tiêu từ tệp này" trong
 * /marketing/lists vốn trỏ vào engine Mục tiêu của bản Extension. Ở bản Community
 * (không có bundle _ee) chúng không có đích đến → sale bấm không có phản ứng. Runner
 * này là bản rút gọn chạy được ở core: chụp danh sách khách của tệp thành từng target,
 * rồi gửi TUẦN TỰ qua đúng 1 nick Zalo.
 *
 * Nguyên tắc an toàn:
 *  - Tuần tự + giãn cách (delaySeconds) — không bắn song song hàng loạt.
 *  - Mọi lệnh Zalo đi qua zaloOps → tự áp quota/ngày theo nick (zaloRateLimiter).
 *    Chạm RATE_LIMITED hoặc nick mất kết nối → TẠM DỪNG chiến dịch (paused) để sale
 *    bật lại sau, KHÔNG đánh target là thất bại.
 *  - personalNote của từng dòng (nếu có) được ưu tiên làm nội dung riêng cho khách đó.
 *  - Template hỗ trợ {{name}}/{{ten}} và {{phone}}/{{sdt}}.
 */
import { prisma } from '../../shared/database/prisma-client.js';
import { zaloOps, ZaloOpError } from '../../shared/zalo-operations.js';
import { logger } from '../../shared/utils/logger.js';
import { randomUUID } from 'node:crypto';
import type { Server } from 'socket.io';
import { markFriendRequestSent } from '../zalo/friend-event-handler.js';
import { onPhoneUidResolved } from '../lists/list-event-handlers.js';
import { recomputeListCounters } from '../lists/list-entry-routes.js';
import { extractZaloMsgId } from '../chat/chat-media-helpers.js';
import { emitChatMessage } from '../../shared/realtime/emit-chat.js';
import { withTenant, runSystemQuery } from '../../shared/tenant/tenant-context.js';

export type CampaignKind = 'friend_request' | 'message';

export const CAMPAIGN_KIND_LABEL: Record<CampaignKind, string> = {
  friend_request: 'Kết bạn',
  message: 'Nhắn tin',
};

const MIN_DELAY_SEC = 10;
const MAX_DELAY_SEC = 600;
const MAX_TARGETS = 5000;

let ioRef: Server | null = null;
/** app.ts gọi sau khi tạo socket server để runner đẩy tin mới lên UI realtime. */
export function setOutreachIo(io: Server | null): void {
  ioRef = io;
}

// ── Vòng chạy đang hoạt động (chống chạy trùng 1 chiến dịch 2 lần) ───────────
const running = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isFatalNickError(err: unknown): err is ZaloOpError {
  return (
    err instanceof ZaloOpError &&
    (err.code === 'RATE_LIMITED' || err.code === 'NOT_CONNECTED')
  );
}

function renderTemplate(raw: string, vars: { name?: string | null; phone?: string | null }): string {
  const name = (vars.name ?? '').trim();
  const phone = (vars.phone ?? '').trim();
  return raw
    .replace(/\{\{\s*(name|ten)\s*\}\}/gi, name)
    .replace(/\{\{\s*(phone|sdt)\s*\}\}/gi, phone);
}

// ── Preview ─────────────────────────────────────────────────────────────────
export interface CampaignPreview {
  kind: CampaignKind;
  eligible: number;
  totalInList: number;
  /** Số khách sẽ phải tra Zalo trước khi gửi (tốn quota friend_lookup). */
  needLookup: number;
  estimatedMinutes: number;
}

function eligibilityWhere(listId: string, kind: CampaignKind): Record<string, unknown> {
  const base: Record<string, unknown> = {
    customerListId: listId,
    phoneValid: true,
    status: { notIn: ['invalid', 'skipped'] },
  };
  if (kind === 'friend_request') {
    // hasZalo=false đã được xác nhận không có Zalo → không tốn công gửi lại.
    base.OR = [{ hasZalo: null }, { hasZalo: true }];
  } else {
    // Nhắn tin chỉ hợp lý với khách đã map sang CRM contact.
    base.contactId = { not: null };
    base.OR = [{ hasZalo: null }, { hasZalo: true }];
  }
  return base;
}

export async function previewOutreachCampaign(args: {
  orgId: string;
  listId: string;
  kind: CampaignKind;
  zaloAccountId: string;
  delaySeconds: number;
}): Promise<CampaignPreview> {
  const delay = Math.min(MAX_DELAY_SEC, Math.max(MIN_DELAY_SEC, args.delaySeconds || 30));
  const [totalInList, rows] = await Promise.all([
    prisma.customerListEntry.count({ where: { customerListId: args.listId } }),
    prisma.customerListEntry.findMany({
      where: eligibilityWhere(args.listId, args.kind) as never,
      select: { phoneE164: true, zaloUid: true, resolvedByNickId: true },
      take: MAX_TARGETS,
    }),
  ]);

  // Gộp theo số điện thoại — 1 khách 1 lần dù tệp có nhiều dòng trùng.
  const byPhone = new Map<string, { hasUidForNick: boolean }>();
  for (const row of rows) {
    const key = row.phoneE164 ?? '';
    if (!key) continue;
    const hasUidForNick = !!row.zaloUid && row.resolvedByNickId === args.zaloAccountId;
    const prev = byPhone.get(key);
    byPhone.set(key, { hasUidForNick: prev?.hasUidForNick || hasUidForNick });
  }

  const eligible = byPhone.size;
  const needLookup = Array.from(byPhone.values()).filter((v) => !v.hasUidForNick).length;
  return {
    kind: args.kind,
    eligible,
    totalInList,
    needLookup,
    estimatedMinutes: Math.ceil((eligible * delay) / 60),
  };
}

// ── Tạo chiến dịch ──────────────────────────────────────────────────────────
export interface CreateCampaignInput {
  orgId: string;
  userId: string;
  listId: string;
  kind: CampaignKind;
  zaloAccountId: string;
  message: string;
  delaySeconds: number;
  /** Giới hạn số khách cho lần chạy này (0/undefined = toàn bộ tệp). */
  maxTargets?: number;
}

export async function createOutreachCampaign(input: CreateCampaignInput) {
  const kind = input.kind;
  const delaySeconds = Math.min(MAX_DELAY_SEC, Math.max(MIN_DELAY_SEC, input.delaySeconds || 30));
  const message = input.message.trim();
  if (!message) throw new Error('message_required');

  const list = await prisma.customerList.findFirst({
    where: { id: input.listId, orgId: input.orgId, archivedAt: null },
    select: { id: true, name: true },
  });
  if (!list) throw new Error('list_not_found');

  const nick = await prisma.zaloAccount.findFirst({
    where: { id: input.zaloAccountId, orgId: input.orgId, archivedAt: null },
    select: { id: true, displayName: true },
  });
  if (!nick) throw new Error('nick_not_found');

  const entries = await prisma.customerListEntry.findMany({
    where: eligibilityWhere(input.listId, kind) as never,
    select: {
      id: true,
      phoneE164: true,
      phoneLocal: true,
      nameRaw: true,
      contactId: true,
      zaloUid: true,
      resolvedByNickId: true,
    },
    orderBy: { rowIndex: 'asc' },
    take: MAX_TARGETS,
  });

  // Gộp trùng số trong cùng tệp: giữ dòng có UID sẵn theo nick (nếu có).
  const seen = new Map<string, (typeof entries)[number]>();
  for (const entry of entries) {
    const key = entry.phoneE164 ?? entry.id;
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, entry);
      continue;
    }
    const prevReady = !!prev.zaloUid && prev.resolvedByNickId === input.zaloAccountId;
    const nextReady = !!entry.zaloUid && entry.resolvedByNickId === input.zaloAccountId;
    if (!prevReady && nextReady) seen.set(key, entry);
  }

  const limit = input.maxTargets && input.maxTargets > 0 ? input.maxTargets : seen.size;
  const targets = Array.from(seen.values()).slice(0, limit);
  if (targets.length === 0) throw new Error('no_eligible_targets');

  const campaign = await prisma.outreachCampaign.create({
    data: {
      orgId: input.orgId,
      customerListId: input.listId,
      zaloAccountId: input.zaloAccountId,
      createdById: input.userId,
      name: `${CAMPAIGN_KIND_LABEL[kind]} · ${list.name}`,
      kind,
      message,
      delaySeconds,
      status: 'running',
      totalTargets: targets.length,
      targets: {
        createMany: {
          data: targets.map((t) => ({
            entryId: t.id,
            contactId: t.contactId,
            phone: t.phoneLocal ?? t.phoneE164,
            name: t.nameRaw,
          })),
        },
      },
    },
    select: { id: true, totalTargets: true },
  });

  void runCampaign(campaign.id);
  return campaign;
}

// ── Điều khiển ──────────────────────────────────────────────────────────────
export async function setCampaignStatus(
  orgId: string,
  campaignId: string,
  action: 'pause' | 'resume' | 'cancel',
): Promise<{ ok: boolean; status?: string }> {
  const campaign = await prisma.outreachCampaign.findFirst({
    where: { id: campaignId, orgId },
    select: { id: true, status: true },
  });
  if (!campaign) return { ok: false };
  if (campaign.status === 'done' || campaign.status === 'cancelled') {
    return { ok: false, status: campaign.status };
  }

  if (action === 'pause') {
    await prisma.outreachCampaign.update({
      where: { id: campaignId },
      data: { status: 'paused' },
    });
    return { ok: true, status: 'paused' };
  }
  if (action === 'cancel') {
    await prisma.outreachCampaign.update({
      where: { id: campaignId },
      data: { status: 'cancelled', finishedAt: new Date() },
    });
    return { ok: true, status: 'cancelled' };
  }
  await prisma.outreachCampaign.update({
    where: { id: campaignId },
    data: { status: 'running', lastError: null },
  });
  void runCampaign(campaignId);
  return { ok: true, status: 'running' };
}

/** Boot: chiến dịch đang 'running' dang dở (server restart) → chạy tiếp. */
export async function resumeRunningCampaigns(): Promise<void> {
  // Ngoài request → không có tenant context. Đọc bằng runSystemQuery (bypass RLS)
  // chỉ để lấy id, sau đó runCampaign tự vào withTenant(orgId).
  const rows = await runSystemQuery(() =>
    prisma.outreachCampaign.findMany({
      where: { status: 'running' },
      select: { id: true },
      take: 50,
    }),
  );
  for (const row of rows) void runCampaign(row.id);
  if (rows.length > 0) {
    logger.info(`[outreach] resume ${rows.length} campaign(s) sau restart`);
  }
}

// ── Vòng chạy ───────────────────────────────────────────────────────────────
async function runCampaign(campaignId: string): Promise<void> {
  if (running.has(campaignId)) return;

  // Runner chạy nền (không có request context) → phải tự vào tenant context của
  // org sở hữu chiến dịch, nếu không RLS chặn mọi query org-scoped.
  const head = await runSystemQuery(() =>
    prisma.outreachCampaign.findUnique({
      where: { id: campaignId },
      select: { orgId: true },
    }),
  );
  if (!head) return;

  running.add(campaignId);
  try {
    await withTenant(head.orgId, () => runLoop(campaignId));
  } finally {
    running.delete(campaignId);
  }
}

async function runLoop(campaignId: string): Promise<void> {
  try {
    for (;;) {
      const campaign = await prisma.outreachCampaign.findUnique({
        where: { id: campaignId },
        select: {
          id: true, orgId: true, kind: true, message: true,
          delaySeconds: true, status: true, zaloAccountId: true,
        },
      });
      if (!campaign) return;
      if (campaign.status !== 'running') return;

      const target = await prisma.outreachCampaignTarget.findFirst({
        where: { campaignId, status: 'pending' },
        orderBy: { id: 'asc' },
      });
      if (!target) {
        await finalizeCampaign(campaignId);
        return;
      }

      const shouldContinue = await processTarget(campaign, target);
      if (!shouldContinue) return; // bị tạm dừng do quota / nick mất kết nối

      const pendingLeft = await prisma.outreachCampaignTarget.count({
        where: { campaignId, status: 'pending' },
      });
      if (pendingLeft === 0) {
        await finalizeCampaign(campaignId);
        return;
      }
      await sleep(campaign.delaySeconds * 1000);
    }
  } catch (err) {
    logger.error({ err, campaignId }, '[outreach] runner crashed');
    await prisma.outreachCampaign
      .update({
        where: { id: campaignId },
        data: { status: 'paused', lastError: String((err as Error)?.message ?? err) },
      })
      .catch(() => {});
  }
}

async function finalizeCampaign(campaignId: string): Promise<void> {
  const counts = await prisma.outreachCampaignTarget.groupBy({
    by: ['status'],
    where: { campaignId },
    _count: true,
  });
  const n = (s: string) => counts.find((c) => c.status === s)?._count ?? 0;
  const unfinished = await prisma.outreachCampaignTarget.count({
    where: { campaignId, status: 'pending' },
  });
  await prisma.outreachCampaign.update({
    where: { id: campaignId },
    data: {
      sentCount: n('sent'),
      failedCount: n('failed'),
      skippedCount: n('skipped'),
      finishedAt: unfinished === 0 ? new Date() : null,
    },
  });
}

/**
 * Xử lý 1 khách. Trả về false khi chiến dịch phải TẠM DỪNG (quota / nick rớt),
 * true khi được phép đi tiếp.
 */
async function processTarget(
  campaign: {
    id: string; orgId: string; kind: string; message: string; zaloAccountId: string;
  },
  target: {
    id: string; entryId: string; contactId: string | null;
    phone: string | null; name: string | null;
  },
): Promise<boolean> {
  const nickId = campaign.zaloAccountId;
  const kind = campaign.kind as CampaignKind;

  const entry = await prisma.customerListEntry.findUnique({
    where: { id: target.entryId },
    select: {
      id: true, customerListId: true, phoneE164: true, phoneLocal: true,
      nameRaw: true, personalNote: true, contactId: true,
      zaloUid: true, resolvedByNickId: true, hasZalo: true,
    },
  });
  if (!entry) {
    await markTarget(target.id, 'skipped', { errorCode: 'entry_deleted' });
    return true;
  }

  const contactId = target.contactId ?? entry.contactId;
  const phoneLocal = entry.phoneLocal ?? target.phone ?? '';
  const displayName = (entry.nameRaw ?? target.name ?? '').trim();

  // Nội dung riêng của dòng (cột "Ghi chú" khi nhập CSV/Excel) ưu tiên hơn template.
  const body = entry.personalNote?.trim()
    ? entry.personalNote.trim()
    : renderTemplate(campaign.message, { name: displayName, phone: phoneLocal });

  // Trạng thái quan hệ đã biết → bỏ qua sớm, không tốn quota Zalo:
  // đã là bạn / đã gửi lời mời / khách chặn nick.
  if (contactId) {
    const rel = await prisma.friend.findFirst({
      where: { orgId: campaign.orgId, contactId, zaloAccountId: nickId },
      select: { friendshipStatus: true },
    });
    const status = rel?.friendshipStatus;
    if (status === 'blocked') {
      await markTarget(target.id, 'skipped', { errorCode: 'blocked', errorDetail: 'Khách đã chặn nick này' });
      return true;
    }
    if (kind === 'friend_request' && (status === 'accepted' || status === 'pending_sent')) {
      await markTarget(target.id, 'skipped', {
        errorCode: status === 'accepted' ? 'already_friend' : 'already_sent',
        errorDetail: status === 'accepted' ? 'Đã là bạn' : 'Đã gửi lời mời trước đó',
      });
      return true;
    }
  }

  try {
    const uid = await resolveUidInNick({
      orgId: campaign.orgId,
      nickId,
      contactId,
      phoneE164: entry.phoneE164,
      entryUid: entry.zaloUid,
      entryResolvedByNick: entry.resolvedByNickId,
    });

    if (!uid) {
      // Tra không ra = số không có Zalo (anh đã chốt: find-zalo không ra thì đánh dấu).
      await prisma.customerListEntry.updateMany({
        where: { id: entry.id },
        data: { hasZalo: false, status: 'enriched', enrichedAt: new Date() },
      });
      await markTarget(target.id, 'skipped', { errorCode: 'no_zalo', errorDetail: 'SĐT không có Zalo' });
      await bumpEntryCounters(entry.customerListId);
      return true;
    }

    if (kind === 'friend_request') {
      await zaloOps.sendFriendRequest(nickId, body, uid);
      await prisma.customerListEntry.updateMany({
        where: { id: entry.id },
        data: {
          hasZalo: true,
          zaloUid: uid,
          resolvedByNickId: nickId,
          status: 'enriched',
          enrichedAt: new Date(),
        },
      });
      if (contactId) {
        await upsertFriendshipAttempt({
          orgId: campaign.orgId, nickId, contactId, uid, message: body,
        });
        await markFriendRequestSent(nickId, uid, contactId).catch(() => {});
      }
      await markTarget(target.id, 'sent');
      await bumpEntryCounters(entry.customerListId);
      return true;
    }

    // kind = message
    const conversationId = await ensureConversation({
      orgId: campaign.orgId,
      nickId,
      uid,
      contactId,
    });
    const sdkResult = await zaloOps.sendMessage(nickId, uid, 0, { msg: body }, ioRef);
    await persistOutgoingMessage({
      campaignId: campaign.id,
      conversationId,
      nickId,
      text: body,
      sdkResult,
    });
    await markTarget(target.id, 'sent');
    return true;
  } catch (err) {
    if (isFatalNickError(err)) {
      // Quota hết / nick rớt → tạm dừng, giữ target ở pending để chạy tiếp sau.
      await prisma.outreachCampaign.update({
        where: { id: campaign.id },
        data: {
          status: 'paused',
          lastError:
            err.code === 'RATE_LIMITED'
              ? 'Nick đã chạm giới hạn gửi trong ngày — chiến dịch tạm dừng, bật lại vào ngày mai.'
              : 'Nick Zalo mất kết nối — chiến dịch tạm dừng, kết nối lại rồi bật tiếp.',
        },
      });
      logger.warn(`[outreach] campaign ${campaign.id} paused: ${err.code}`);
      return false;
    }

    const code = err instanceof ZaloOpError ? err.code : 'SEND_FAILED';
    const detail = String((err as Error)?.message ?? err);
    logger.warn(`[outreach] target ${target.id} failed [${code}]: ${detail}`);
    await markTarget(target.id, 'failed', { errorCode: code, errorDetail: detail.slice(0, 500) });
    return true;
  }
}

async function markTarget(
  targetId: string,
  status: 'sent' | 'failed' | 'skipped',
  extra?: { errorCode?: string; errorDetail?: string },
): Promise<void> {
  await prisma.outreachCampaignTarget.update({
    where: { id: targetId },
    data: {
      status,
      processedAt: new Date(),
      attempts: { increment: 1 },
      ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra?.errorDetail ? { errorDetail: extra.errorDetail } : {}),
    },
  });
}

async function bumpEntryCounters(listId: string): Promise<void> {
  await recomputeListCounters(listId).catch(() => {});
}

/** UID của khách theo góc nhìn nick đang gửi. */
async function resolveUidInNick(args: {
  orgId: string;
  nickId: string;
  contactId: string | null;
  phoneE164: string | null;
  entryUid: string | null;
  entryResolvedByNick: string | null;
}): Promise<string | null> {
  const { orgId, nickId, contactId, phoneE164, entryUid, entryResolvedByNick } = args;

  if (entryUid && entryResolvedByNick === nickId) return entryUid;

  if (contactId) {
    const friend = await prisma.friend.findFirst({
      where: { orgId, contactId, zaloAccountId: nickId },
      select: { zaloUidInNick: true },
    });
    if (friend?.zaloUidInNick) return friend.zaloUidInNick;
  }

  const phone = (phoneE164 ?? '').replace(/\D/g, '');
  if (!phone) return null;

  // findUser = 1 lần tra/thủ công qua SDK, tính vào quota friend_lookup của nick.
  const result = (await zaloOps.findUser(nickId, phone)) as Record<string, unknown> | null;
  const uid = String(result?.uid || result?.userId || '') || null;
  if (!uid) return null;

  const zaloGlobalId = String(result?.globalId || '') || null;
  const zaloDisplayName =
    String(result?.zaloName || result?.displayName || result?.display_name || '') || null;
  // Reverse-update entry cùng SĐT ở mọi tệp (idempotent, fire-and-forget).
  void onPhoneUidResolved({
    orgId,
    phoneNormalized: phone,
    zaloUidInNick: uid,
    zaloAccountId: nickId,
    zaloGlobalId,
    zaloDisplayName,
  });
  return uid;
}

async function upsertFriendshipAttempt(args: {
  orgId: string;
  nickId: string;
  contactId: string;
  uid: string;
  message: string;
}): Promise<void> {
  const { orgId, nickId, contactId, uid, message } = args;
  const now = new Date();
  await prisma.friendshipAttempt.upsert({
    where: { zaloAccountId_contactId: { zaloAccountId: nickId, contactId } },
    create: {
      orgId,
      zaloAccountId: nickId,
      contactId,
      state: 'sent',
      source: 'automation',
      zaloUidFound: uid,
      requestMsg: message,
      lookedUpAt: now,
      sentAt: now,
    },
    update: {
      state: 'sent',
      zaloUidFound: uid,
      requestMsg: message,
      sentAt: now,
      errorCode: null,
      errorDetail: null,
    },
  });
}

async function ensureConversation(args: {
  orgId: string;
  nickId: string;
  uid: string;
  contactId: string | null;
}): Promise<string> {
  const { orgId, nickId, uid, contactId } = args;
  const existing = await prisma.conversation.findFirst({
    where: { zaloAccountId: nickId, externalThreadId: uid },
    select: { id: true, contactId: true, deletedAt: true },
  });
  if (existing) {
    if (existing.deletedAt || (!existing.contactId && contactId)) {
      await prisma.conversation.update({
        where: { id: existing.id },
        data: {
          ...(existing.deletedAt ? { deletedAt: null } : {}),
          ...(!existing.contactId && contactId ? { contactId } : {}),
        },
      });
    }
    return existing.id;
  }
  const created = await prisma.conversation.create({
    data: {
      orgId,
      zaloAccountId: nickId,
      contactId,
      threadType: 'user',
      externalThreadId: uid,
      lastMessageAt: new Date(),
    },
    select: { id: true },
  });
  return created.id;
}

async function persistOutgoingMessage(args: {
  campaignId: string;
  conversationId: string;
  nickId: string;
  text: string;
  sdkResult: unknown;
}): Promise<void> {
  const { campaignId, conversationId, nickId, text, sdkResult } = args;
  const zaloMsgId = extractZaloMsgId(sdkResult);
  const account = await prisma.zaloAccount.findUnique({
    where: { id: nickId },
    select: { zaloUid: true, privacyMode: true, ownerUserId: true },
  });

  const created = await prisma.message.create({
    data: {
      id: randomUUID(),
      conversationId,
      zaloMsgId: zaloMsgId || null,
      zaloMsgIdNum: zaloMsgId && /^\d+$/.test(zaloMsgId) ? BigInt(zaloMsgId) : null,
      senderType: 'self',
      senderUid: account?.zaloUid || '',
      senderName: 'Chiến dịch',
      content: text,
      contentType: 'text',
      sentAt: new Date(),
      sentVia: 'automation',
      metadata: { campaignId },
    },
    select: {
      id: true, content: true, contentType: true, sentAt: true, zaloMsgId: true,
      zaloMsgIdNum: true, senderType: true, senderUid: true, senderName: true,
      conversationId: true, repliedByUserId: true, sentVia: true, metadata: true,
      albumKey: true, albumIndex: true, albumTotal: true,
    },
  });

  await prisma.conversation.update({
    where: { id: conversationId },
    data: { lastMessageAt: created.sentAt, isReplied: true, unreadCount: 0 },
  });

  await emitChatMessage({
    io: ioRef,
    orgId: (await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { orgId: true },
    }))?.orgId ?? '',
    accountId: nickId,
    conversationId,
    message: { ...created, zaloMsgIdNum: created.zaloMsgIdNum?.toString() ?? null },
    privacyMode: account?.privacyMode ?? 'sub',
    ownerUserId: account?.ownerUserId ?? null,
  });
}
