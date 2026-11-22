<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 Nguyễn Tiến Lộc -->
<template>
  <!--
    ContactProfileView — Trang "Hồ sơ KH tổng hợp".
    Nguồn dữ liệu: GET /api/v1/contacts/:id/profile (backend/src/modules/contacts/profile-routes.ts).
    Hiển thị: thông tin chung (email/địa chỉ/nghề nghiệp/3 SĐT/demographics), danh sách nick
    Zalo per-pair kèm điểm, tags gộp (Contact.tags + UNION Friend.crmTagsPerNick), timeline
    ActivityLog, ghi chú cấp KH.
  -->
  <div class="cp-view">
    <header class="cp-header">
      <button class="back-btn" @click="$router.back()">← Quay lại</button>
      <h1>🧑 Hồ sơ KH tổng hợp</h1>
      <div class="cp-actions">
        <button
          v-if="canOpenInCrm"
          class="back-btn crm-open-btn"
          :disabled="crmLoading"
          title="Mở khách hàng này trong CRM (NghiaCRM)"
          @click="onOpenInCrm"
        >
          {{ crmLoading ? 'Đang mở…' : '↗ Mở trong CRM' }}
        </button>
        <button
          v-if="canOpenInCrm"
          class="back-btn crm-open-btn"
          :disabled="crmMatchLoading"
          title="Tư vấn KB — mở danh sách KH khớp theo SĐT trong CRM (NghiaCRM)"
          @click="onOpenMatchInCrm"
        >
          {{ crmMatchLoading ? 'Đang mở…' : '📚 Tư vấn KB' }}
        </button>
        <span class="cp-id" :title="contactId">ID: {{ contactId.slice(0, 8) }}…</span>
      </div>
    </header>

    <div v-if="loading" class="cp-loading">⏳ Đang tải hồ sơ tổng hợp…</div>

    <div v-else-if="error" class="cp-error">⚠️ {{ error }}</div>

    <div v-else-if="profile" class="cp-content">
      <!-- Tóm tắt -->
      <section class="cp-card">
        <div class="cp-summary">
          <div class="cp-summary-main">
            <div class="cp-info-row">
              <span class="cp-label">Tên hiển thị:</span>
              <span class="cp-value">{{ profile.contact.displayName || profile.contact.fullName || '—' }}</span>
            </div>
            <div class="cp-info-row">
              <span class="cp-label">Phụ trách chính:</span>
              <span class="cp-value">{{ profile.primaryOwner?.userName || '— chưa có —' }}</span>
            </div>
            <div v-if="profile.contact.statusName" class="cp-info-row">
              <span class="cp-label">Trạng thái:</span>
              <span class="cp-value">{{ profile.contact.statusName }}</span>
            </div>
          </div>
          <div class="cp-summary-score">
            <div class="cp-label">Điểm tổng hợp (MAX Friend)</div>
            <div class="cp-value score">{{ profile.aggregateScore }}</div>
          </div>
        </div>
      </section>

      <!-- Tabs -->
      <nav class="cp-tabs">
        <button
          v-for="t in TABS"
          :key="t.key"
          class="cp-tab"
          :class="{ active: activeTab === t.key }"
          @click="activeTab = t.key"
        >
          <span>{{ t.icon }}</span> {{ t.label }}
          <span v-if="t.count !== undefined" class="cp-tab-count">{{ t.count }}</span>
        </button>
      </nav>

      <!-- TAB: Thông tin chung -->
      <section v-show="activeTab === 'info'" class="cp-card">
        <h2>📋 Thông tin chung</h2>
        <div class="cp-info-grid">
          <div class="cp-info-row">
            <span class="cp-label">Email:</span>
            <span class="cp-value">{{ profile.contact.email || '—' }}</span>
          </div>
          <div class="cp-info-row">
            <span class="cp-label">Địa chỉ:</span>
            <span class="cp-value">{{ profile.contact.addressLine || '—' }}</span>
          </div>
          <div class="cp-info-row">
            <span class="cp-label">Nghề nghiệp:</span>
            <span class="cp-value">{{ profile.contact.occupation || '—' }}</span>
          </div>
          <div class="cp-info-row">
            <span class="cp-label">Điện thoại:</span>
            <span class="cp-value">
              <span v-for="(p, i) in phoneList" :key="i" class="cp-phone">{{ p }}</span>
              <span v-if="phoneList.length === 0">—</span>
            </span>
          </div>
          <div class="cp-info-row">
            <span class="cp-label">Ngày sinh:</span>
            <span class="cp-value">{{ birthDateText || '—' }}</span>
          </div>
          <div class="cp-info-row">
            <span class="cp-label">Giới tính:</span>
            <span class="cp-value">{{ genderText }}</span>
          </div>
          <div class="cp-info-row">
            <span class="cp-label">Tỉnh / Quận / Phường:</span>
            <span class="cp-value">{{ addressParts }}</span>
          </div>
          <div class="cp-info-row">
            <span class="cp-label">Tên Zalo:</span>
            <span class="cp-value">{{ profile.contact.fullName || '—' }}</span>
          </div>
          <div class="cp-info-row">
            <span class="cp-label">Tên CRM:</span>
            <span class="cp-value">{{ profile.contact.crmName || '—' }}</span>
          </div>
        </div>
      </section>

      <!-- TAB: Nick Zalo -->
      <section v-show="activeTab === 'friends'" class="cp-card">
        <h2>📱 Nick Zalo ({{ profile.friends.length }})</h2>
        <p v-if="profile.friends.length === 0" class="cp-empty">Chưa có nick Zalo nào gắn với khách hàng này.</p>
        <table v-else class="cp-table">
          <thead>
            <tr>
              <th>Nick / Tên hiển thị</th>
              <th>Tài khoản</th>
              <th>Trạng thái</th>
              <th>Quan hệ</th>
              <th class="cp-num">Điểm</th>
              <th class="cp-num">Tin nhắn</th>
              <th>Tương tác gần nhất</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="f in profile.friends" :key="f.id">
              <td>
                <div class="cp-friend-name">
                  {{ f.displayName || f.accountName || f.zaloUid || '(không tên)' }}
                </div>
                <div v-if="f.aliasInNick" class="cp-friend-alias">alias: {{ f.aliasInNick }}</div>
              </td>
              <td class="cp-muted">{{ f.accountName || '—' }}</td>
              <td>{{ f.statusName || '—' }}</td>
              <td class="cp-muted">{{ relationshipText(f.relationshipKind) }}</td>
              <td class="cp-num cp-score">{{ f.leadScore }}</td>
              <td class="cp-num cp-muted">{{ f.totalInbound }}/{{ f.totalOutbound }}</td>
              <td class="cp-muted">{{ formatDate(f.lastInboundAt) }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <!-- TAB: Tags -->
      <section v-show="activeTab === 'tags'" class="cp-card">
        <h2>🏷️ Tags tổng hợp ({{ profile.aggregateTags.length }})</h2>
        <p v-if="profile.aggregateTags.length === 0" class="cp-empty">Chưa có tag nào.</p>
        <div v-else class="cp-tags">
          <span v-for="t in profile.aggregateTags" :key="t" class="cp-tag">{{ t }}</span>
        </div>
        <p class="cp-hint">
          Tags gộp từ <code>Contact.tags</code> và <code>Friend.crmTagsPerNick</code> (đã dedupe).
        </p>
      </section>

      <!-- TAB: Timeline -->
      <section v-show="activeTab === 'timeline'" class="cp-card">
        <h2>📊 Timeline hoạt động ({{ profile.timeline.length }})</h2>
        <p v-if="profile.timeline.length === 0" class="cp-empty">Chưa có hoạt động nào được ghi nhận.</p>
        <ul v-else class="cp-timeline">
          <li v-for="a in profile.timeline" :key="a.id" class="cp-timeline-item">
            <span class="cp-timeline-dot"></span>
            <div>
              <div class="cp-timeline-action">{{ a.action }}</div>
              <div class="cp-timeline-meta">
                <span v-if="a.category">{{ a.category }}</span>
                <span v-if="a.actorName"> · {{ a.actorName }}</span>
                · {{ formatDate(a.createdAt) }}
              </div>
            </div>
          </li>
        </ul>
      </section>

      <!-- TAB: Ghi chú -->
      <section v-show="activeTab === 'note'" class="cp-card">
        <h2>📝 Ghi chú</h2>
        <p v-if="!contactNote" class="cp-empty">Chưa có ghi chú cấp khách hàng.</p>
        <p v-else class="cp-note">{{ contactNote }}</p>
        <p class="cp-hint">
          Ghi chú cấp khách hàng (hiển thị ở cột 4 của màn hình chat). Ghi chú theo từng nick nằm ở tab
          "Nick Zalo" và timeline.
        </p>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { useContactProfile } from '@/composables/use-contact-profile';
import { useCrmLink } from '@/composables/use-crm-link';
import { useAuthStore } from '@/stores/auth';
import { useToast } from '@/composables/use-toast';
import { api } from '@/api/index';

const route = useRoute();
const contactId = computed(() => String(route.params.id || ''));
const { profile, loading, error, fetchContactProfile } = useContactProfile();
const authStore = useAuthStore();
const toast = useToast();
const {
  loading: crmLoading,
  matchLoading: crmMatchLoading,
  error: crmError,
  openInCrm,
  openMatchInCrm,
} = useCrmLink();
const canOpenInCrm = computed(
  () => authStore.isOwner || authStore.isAdmin || authStore.canAccess('contact', 'access'),
);

async function onOpenInCrm() {
  const url = await openInCrm(contactId.value);
  if (!url && crmError.value) toast.error(crmError.value);
}

async function onOpenMatchInCrm() {
  const url = await openMatchInCrm(contactId.value);
  if (!url && crmError.value) toast.error(crmError.value);
}

const activeTab = ref<'info' | 'friends' | 'tags' | 'timeline' | 'note'>('info');
const contactNote = ref<string | null>(null);

const TABS = computed(() => [
  { key: 'info' as const, icon: '📋', label: 'Thông tin chung' },
  { key: 'friends' as const, icon: '📱', label: 'Nick Zalo', count: profile.value?.friends.length },
  { key: 'tags' as const, icon: '🏷️', label: 'Tags', count: profile.value?.aggregateTags.length },
  { key: 'timeline' as const, icon: '📊', label: 'Timeline', count: profile.value?.timeline.length },
  { key: 'note' as const, icon: '📝', label: 'Ghi chú' },
]);

onMounted(async () => {
  if (!contactId.value) return;
  await fetchContactProfile(contactId.value);
  // Ghi chú cấp KH: lấy từ GET /contacts/:id (field notes).
  try {
    const { data } = await api.get(`/contacts/${contactId.value}`);
    contactNote.value = data?.notes ?? null;
  } catch {
    contactNote.value = null;
  }
});

const phoneList = computed(() =>
  [profile.value?.contact.phone, profile.value?.contact.phone2, profile.value?.contact.phone3].filter(
    (p): p is string => !!p,
  ),
);

const GENDER_LABELS: Record<string, string> = {
  male: 'Nam',
  female: 'Nữ',
  other: 'Khác',
  unknown: 'Chưa xác định',
};

const genderText = computed(() => {
  const g = profile.value?.contact.gender;
  if (!g) return '—';
  return GENDER_LABELS[g] ?? g;
});

const birthDateText = computed(() => {
  const c = profile.value?.contact;
  if (!c) return '';
  if (c.birthDate) {
    const d = new Date(c.birthDate);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
    }
  }
  return c.birthYear ? String(c.birthYear) : '';
});

const addressParts = computed(() => {
  const c = profile.value?.contact;
  if (!c) return '—';
  const parts = [c.province, c.district, c.ward].filter(Boolean);
  return parts.length ? parts.join(' / ') : '—';
});

const RELATIONSHIP_LABELS: Record<string, string> = {
  none: 'Chưa xác định',
  friend: 'Bạn bè',
  customer: 'Khách hàng',
  lead: 'Khách tiềm năng',
  stranger: 'Người lạ',
  ghost: 'Ẩn',
};

function relationshipText(kind: string) {
  return RELATIONSHIP_LABELS[kind] ?? kind;
}

function formatDate(value: string | null | undefined) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
</script>

<style scoped>
.cp-view {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px;
  font-family: -apple-system, "Segoe UI", "Inter", system-ui, sans-serif;
}
.cp-header {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 24px;
}
.cp-header h1 {
  font-size: 22px;
  font-weight: 700;
  margin: 0;
  flex: 1;
  color: #111827;
}
.back-btn {
  background: white;
  border: 1px solid #E5E7EB;
  padding: 8px 14px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  color: #4B5563;
  font-family: inherit;
}
.back-btn:hover {
  border-color: #6366F1;
  color: #4338CA;
}
.crm-open-btn {
  font-size: 12px;
  white-space: nowrap;
}
.crm-open-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
.cp-id {
  font-size: 11px;
  color: #9CA3AF;
  font-family: ui-monospace, monospace;
}
.cp-loading,
.cp-error {
  background: white;
  border-radius: 12px;
  padding: 48px;
  text-align: center;
  color: #6B7280;
}
.cp-error {
  color: #DC2626;
}
.cp-content {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.cp-card {
  background: white;
  border-radius: 12px;
  padding: 20px 24px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}
.cp-card h2 {
  font-size: 16px;
  font-weight: 700;
  margin: 0 0 12px;
  color: #111827;
}
.cp-summary {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
}
.cp-summary-main {
  flex: 1;
}
.cp-summary-score {
  text-align: right;
  flex-shrink: 0;
}
.cp-info-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cp-info-row {
  display: grid;
  grid-template-columns: 220px 1fr;
  gap: 12px;
  align-items: center;
  font-size: 13px;
}
.cp-label {
  font-weight: 600;
  color: #6B7280;
}
.cp-value {
  color: #111827;
}
.cp-value.score {
  display: inline-block;
  font-size: 16px;
  font-weight: 700;
  color: #10B981;
  background: #ECFDF5;
  padding: 2px 12px;
  border-radius: 8px;
  width: fit-content;
}
.cp-phone {
  display: inline-block;
  margin-right: 8px;
  font-family: ui-monospace, monospace;
}
.cp-tabs {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  background: white;
  border-radius: 12px;
  padding: 6px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}
.cp-tab {
  background: transparent;
  border: none;
  padding: 8px 14px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  color: #6B7280;
  font-family: inherit;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.cp-tab:hover {
  background: #F3F4F6;
}
.cp-tab.active {
  background: #ECFDF5;
  color: #047857;
}
.cp-tab-count {
  background: #E5E7EB;
  color: #4B5563;
  border-radius: 10px;
  padding: 0 6px;
  font-size: 11px;
  font-weight: 700;
}
.cp-tab.active .cp-tab-count {
  background: #10B981;
  color: white;
}
.cp-empty {
  color: #9CA3AF;
  font-size: 13px;
  margin: 8px 0 0;
}
.cp-muted {
  color: #9CA3AF;
}
.cp-num {
  text-align: right;
}
.cp-score {
  font-weight: 700;
  color: #10B981;
}
.cp-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.cp-table th {
  text-align: left;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: #9CA3AF;
  padding: 6px 8px;
  border-bottom: 1px solid #F3F4F6;
}
.cp-table td {
  padding: 8px;
  border-bottom: 1px solid #F9FAFB;
  vertical-align: top;
}
.cp-friend-name {
  font-weight: 600;
  color: #111827;
}
.cp-friend-alias {
  font-size: 11px;
  color: #9CA3AF;
}
.cp-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}
.cp-tag {
  background: #F3F4F6;
  color: #4B5563;
  border-radius: 12px;
  padding: 3px 10px;
  font-size: 12px;
  font-weight: 500;
}
.cp-timeline {
  list-style: none;
  margin: 0;
  padding: 0;
}
.cp-timeline-item {
  display: flex;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid #F9FAFB;
}
.cp-timeline-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #10B981;
  margin-top: 6px;
  flex-shrink: 0;
}
.cp-timeline-action {
  font-size: 13px;
  font-weight: 600;
  color: #111827;
}
.cp-timeline-meta {
  font-size: 11px;
  color: #9CA3AF;
}
.cp-note {
  white-space: pre-wrap;
  font-size: 13px;
  color: #374151;
  background: #F9FAFB;
  border-radius: 8px;
  padding: 12px;
  margin: 0;
}
.cp-hint {
  background: #F9FAFB;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12px;
  color: #6B7280;
  margin-top: 12px;
}
.cp-hint code {
  background: rgba(0, 0, 0, 0.06);
  padding: 1px 6px;
  border-radius: 4px;
  font-family: ui-monospace, monospace;
  font-size: 11px;
}
</style>
