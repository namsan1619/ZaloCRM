// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * contact-kb-status.ts — Trạng thái kết bạn (kb) của 1 Contact, gom từ Friend rows.
 *
 * Mỗi Contact (KH Cha) có N Friend rows — mỗi row = 1 "KH Con" theo góc nhìn của
 * 1 nick CRM chăm. Trạng thái kb của KH Cha là TRẠNG THÁI TỐT NHẤT mà bất kỳ
 * nick nào đạt tới, nên phải gom N row rồi mới xếp hạng.
 *
 * Thứ tự ưu tiên (cao → thấp) và lý do:
 *   1. friend        — nick nào đó đã là bạn → KH nhận được đầy đủ, đây là trạng
 *                      thái "mở nhất", KHÔNG được che bởi trạng thái kém hơn ở nick khác.
 *   2. no_receive    — bị từ chối / bị xoá / bị chặn → KH không nhận tin nhắn,
 *                      phải đứng trên "đã gửi kb" để sale không gửi tiếp vô ích.
 *   3. request_sent  — đã gửi / đã nhận lời mời kết bạn → có đường mở nhưng chưa
 *                      là bạn, ưu tiên hơn "đã nhắn tin" (nhắn tin qua số lạ khó hơn).
 *   4. messaged      — đã nhắn tin (không phải bạn) → đã có tương tác, thấp nhất
 *                      trong nhóm "đã chạm".
 *   5. not_sent      — chưa có gì.
 *
 * Dùng chung cho ZaloCRM (hiển thị badge kb) — KHÔNG ghi ngược xuống DB ở đây.
 */

/** Trạng thái kb của 1 Contact (đã gom từ Friend rows). */
export type KbStatus = 'not_sent' | 'request_sent' | 'messaged' | 'no_receive' | 'friend';

/** Nhãn hiển thị cho từng trạng thái kb. */
export const KB_STATUS_LABEL: Record<KbStatus, string> = {
  friend: 'Đã kb',
  no_receive: 'Ko nhận tin nhắn',
  request_sent: 'Đã gửi kb',
  messaged: 'Đã gửi tin nhắn',
  not_sent: 'Chưa gửi kb',
};

/** Shape tối thiểu của 1 Friend row cần cho việc xếp hạng kb. */
export interface KbStatusFriend {
  friendshipStatus?: string | null;
  hasConversation?: boolean | null;
}

/** friendshipStatus nghĩa là KH không nhận được tin nhắn. */
const NO_RECEIVE_STATUSES = new Set(['rejected', 'removed', 'blocked']);

/** friendshipStatus nghĩa là đã gửi/nhận lời mời kết bạn nhưng chưa là bạn. */
const REQUEST_SENT_STATUSES = new Set(['pending_sent', 'pending_received']);

/**
 * Gom trạng thái kb của 1 Contact từ TOÀN BỘ Friend rows của nó.
 *
 * @param friends - danh sách Friend rows (không filter theo nick) của 1 Contact.
 * @returns trạng thái kb theo thứ tự ưu tiên: friend > no_receive > request_sent
 *          > messaged > not_sent.
 */
export function deriveKbStatus(
  friends: Array<{ friendshipStatus?: string | null; hasConversation?: boolean | null }> | null | undefined,
): KbStatus {
  const list = friends ?? [];

  if (list.some((f) => f.friendshipStatus === 'accepted')) return 'friend';

  if (list.some((f) => f.friendshipStatus != null && NO_RECEIVE_STATUSES.has(f.friendshipStatus))) {
    return 'no_receive';
  }

  if (list.some((f) => f.friendshipStatus != null && REQUEST_SENT_STATUSES.has(f.friendshipStatus))) {
    return 'request_sent';
  }

  if (list.some((f) => f.hasConversation === true)) return 'messaged';

  return 'not_sent';
}
