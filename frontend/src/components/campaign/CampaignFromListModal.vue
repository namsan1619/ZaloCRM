<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 Nguyễn Tiến Lộc -->
<!--
  CampaignFromListModal — "Tạo chiến dịch từ tệp" (bản Community).

  Vì sao có: ở /marketing/lists, nút "Tạo campain từ tệp này" (icon ✈) và nút
  "Tạo Mục tiêu từ tệp này" trước đây trỏ vào engine Mục tiêu/Sequence của bản
  Extension. Bản Community không có engine đó → bấm không có phản ứng. Modal này
  là luồng thay thế chạy được ở core: chọn KẾT BẠN hoặc NHẮN TIN, chọn nick gửi,
  soạn nội dung, xem trước số khách rồi chạy tuần tự có giãn cách.

  An toàn: mỗi lệnh Zalo đều qua quota/ngày của nick. Hết quota hoặc nick rớt →
  chiến dịch tự TẠM DỪNG (bật lại được), không đánh khách là thất bại.
-->
<template>
  <div v-if="modelValue" class="cfm-overlay" @click.self="close">
    <div class="cfm-modal">
      <div class="cfm-head">
        <h3 class="cfm-title">
          <v-icon size="18">mdi-rocket-launch-outline</v-icon>
          Tạo chiến dịch từ tệp
        </h3>
        <button class="cfm-x" aria-label="Đóng" @click="close">✕</button>
      </div>

      <div class="cfm-body">
        <div class="cfm-sub">
          Tệp: <b>{{ listName || '...' }}</b>
        </div>

        <!-- ───────── Cấu hình ───────── -->
        <template v-if="!campaignId">
          <div class="cfm-field">
            <label class="cfm-label">Loại chiến dịch</label>
            <div class="cfm-kind">
              <button
                type="button"
                class="cfm-kind-btn"
                :class="{ 'is-active': kind === 'friend_request' }"
                @click="setKind('friend_request')"
              >
                <v-icon size="16">mdi-account-plus-outline</v-icon>
                Kết bạn
                <small>Gửi lời mời kết bạn + tin chào</small>
              </button>
              <button
                type="button"
                class="cfm-kind-btn"
                :class="{ 'is-active': kind === 'message' }"
                @click="setKind('message')"
              >
                <v-icon size="16">mdi-message-text-outline</v-icon>
                Nhắn tin
                <small>Chỉ khách đã có trong CRM</small>
              </button>
            </div>
          </div>

          <div class="cfm-field">
            <label class="cfm-label">Nick gửi</label>
            <select v-model="zaloAccountId" class="cfm-input">
              <option value="" disabled>— Chọn nick Zalo —</option>
              <option v-for="acc in accounts" :key="acc.id" :value="acc.id">
                {{ acc.displayName || acc.phone || acc.id }}
                {{ acc.status === 'connected' ? '' : `(${statusLabel(acc.status)})` }}
              </option>
            </select>
            <div v-if="pickedAccount && pickedAccount.status !== 'connected'" class="cfm-warn">
              Nick này chưa kết nối — vào “Quản lý nick” kết nối lại trước khi chạy.
            </div>
          </div>

          <div class="cfm-field">
            <label class="cfm-label">
              Nội dung
              <span class="cfm-pill" :title="tokenHintTitle">{{ tokenHint }}</span>
            </label>
            <textarea
              v-model="message"
              class="cfm-textarea"
              rows="4"
              :placeholder="placeholderText"
            ></textarea>
            <div class="cfm-chips">
              <button
                v-for="t in quickTemplates"
                :key="t.label"
                type="button"
                class="cfm-chip"
                @click="message = t.text"
              >{{ t.label }}</button>
            </div>
          </div>

          <div class="cfm-row">
            <div class="cfm-field cfm-field-sm">
              <label class="cfm-label">Giãn cách mỗi khách</label>
              <select v-model.number="delaySeconds" class="cfm-input">
                <option :value="15">15 giây</option>
                <option :value="30">30 giây</option>
                <option :value="60">1 phút</option>
                <option :value="120">2 phút</option>
                <option :value="300">5 phút</option>
              </select>
            </div>
            <div class="cfm-field cfm-field-sm">
              <label class="cfm-label">Giới hạn lần này</label>
              <input
                v-model.number="maxTargets"
                type="number"
                min="0"
                class="cfm-input"
                placeholder="0 = toàn bộ tệp"
              />
            </div>
          </div>

          <div class="cfm-preview">
            <template v-if="previewLoading">Đang đếm khách đủ điều kiện…</template>
            <template v-else-if="preview">
              <b>{{ preview.eligible.toLocaleString('vi-VN') }}</b> khách đủ điều kiện
              <span class="cfm-muted">
                / {{ preview.totalInList.toLocaleString('vi-VN') }} dòng trong tệp
              </span>
              · dự kiến <b>{{ preview.estimatedMinutes }}</b> phút
              <div v-if="preview.needLookup > 0" class="cfm-muted">
                {{ preview.needLookup }} khách chưa biết Zalo — hệ thống tra SĐT trước khi gửi
                (tính vào hạn mức tra cứu của nick).
              </div>
            </template>
            <template v-else>Chọn nick để xem số khách đủ điều kiện.</template>
          </div>

          <div v-if="error" class="cfm-error">{{ error }}</div>

          <div class="cfm-actions">
            <button class="btn btn-ghost btn-sm" @click="close">Huỷ</button>
            <button
              class="btn btn-primary btn-sm"
              :disabled="!canStart || creating"
              @click="onStart"
            >
              <v-icon size="16">mdi-play</v-icon>
              {{ creating ? 'Đang tạo…' : 'Bắt đầu chiến dịch' }}
            </button>
          </div>
        </template>

        <!-- ───────── Tiến độ ───────── -->
        <template v-else-if="detail">
          <div class="cfm-progress-head">
            <span class="cfm-status" :class="`is-${detail.campaign.status}`">
              {{ statusLabelCampaign(detail.campaign.status) }}
            </span>
            <span class="cfm-muted">{{ detail.campaign.kindLabel }}</span>
          </div>

          <div class="cfm-bar">
            <i
              class="cfm-bar-fill"
              :style="{ width: donePct + '%' }"
            ></i>
          </div>
          <div class="cfm-counts">
            <span>Đã gửi <b>{{ detail.counts.sent }}</b></span>
            <span>Lỗi <b>{{ detail.counts.failed }}</b></span>
            <span>Bỏ qua <b>{{ detail.counts.skipped }}</b></span>
            <span>Còn lại <b>{{ detail.counts.pending }}</b></span>
          </div>

          <div v-if="detail.campaign.lastError" class="cfm-warn">
            {{ detail.campaign.lastError }}
          </div>

          <div v-if="detail.recentTargets.length" class="cfm-targets">
            <div class="cfm-targets-title">Khách vừa xử lý</div>
            <div
              v-for="t in detail.recentTargets"
              :key="t.id"
              class="cfm-target-row"
            >
              <span class="cfm-t-name">{{ t.name || t.phone || '—' }}</span>
              <span class="cfm-t-status" :class="`is-${t.status}`">{{ targetLabel(t) }}</span>
            </div>
          </div>

          <div class="cfm-actions">
            <button
              v-if="detail.campaign.status === 'running'"
              class="btn btn-ghost btn-sm"
              @click="onControl('pause')"
            >Tạm dừng</button>
            <button
              v-if="detail.campaign.status === 'paused'"
              class="btn btn-primary btn-sm"
              @click="onControl('resume')"
            >Chạy tiếp</button>
            <button
              v-if="detail.campaign.status === 'running' || detail.campaign.status === 'paused'"
              class="btn btn-ghost btn-sm"
              @click="onControl('cancel')"
            >Huỷ chiến dịch</button>
            <button class="btn btn-ghost btn-sm" @click="close">Đóng</button>
          </div>
          <div class="cfm-hint">
            Đóng cửa sổ này không dừng chiến dịch — hệ thống chạy nền và tự dừng khi hết danh sách
            hoặc hết hạn mức gửi của nick.
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useOutreachCampaign, type CampaignDetail, type CampaignKind } from '@/composables/use-outreach-campaign';
import { useZaloAccounts } from '@/composables/use-zalo-accounts';
import { useToast } from '@/composables/use-toast';

const props = defineProps<{
  modelValue: boolean;
  listId: string;
  listName?: string;
}>();
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'created'): void;
}>();

const toast = useToast();
const { loading: creating, fetchPreview, createCampaign, fetchCampaign, controlCampaign } =
  useOutreachCampaign();
const { accounts, fetchAccounts } = useZaloAccounts();

const kind = ref<CampaignKind>('friend_request');
const zaloAccountId = ref('');
const message = ref('');
const delaySeconds = ref(30);
const maxTargets = ref(0);

const preview = ref<Awaited<ReturnType<typeof fetchPreview>>>(null);
const previewLoading = ref(false);
const error = ref('');
const campaignId = ref('');
const detail = ref<CampaignDetail | null>(null);
let pollTimer: ReturnType<typeof setInterval> | null = null;

const quickTemplates = [
  {
    label: 'Chào làm quen',
    text: 'Chào {{name}}, mình là tư vấn bên công ty. Kết bạn để mình gửi thông tin dự án phù hợp nhé!',
  },
  {
    label: 'Gửi bảng giá',
    text: 'Chào {{name}}, mình gửi anh/chị bảng giá và mặt bằng mới nhất. Cần thêm thông tin cứ nhắn mình nhé!',
  },
  {
    label: 'Hẹn xem nhà',
    text: 'Chào {{name}}, cuối tuần này bên mình có lịch xem nhà mẫu. Anh/chị sắp xếp được thời gian nào để mình đón?',
  },
];

// Chèn biến vào nội dung: dùng chuỗi ghép để template Vue không hiểu nhầm "{{" là interpolation.
const tokenHint = `ℹ️ ${'{{'}name}} · ${'{{'}phone}}`;
const tokenHintTitle =
  'Dùng được {{name}} và {{phone}}. Dòng nào có cột Ghi chú khi nhập CSV/Excel sẽ dùng ghi chú đó thay cho mẫu này.';

const placeholderText = computed(() =>
  kind.value === 'friend_request'
    ? `Chào ${'{{'}name}}, mình là … bên … Kết bạn để mình gửi thông tin dự án nhé!`
    : `Chào ${'{{'}name}}, mình gửi anh/chị thông tin dự án …`,
);

const pickedAccount = computed(() => accounts.value.find((a) => a.id === zaloAccountId.value) || null);
const canStart = computed(
  () => !!zaloAccountId.value && message.value.trim().length > 0 && (preview.value?.eligible ?? 0) > 0,
);
const donePct = computed(() => {
  const d = detail.value;
  if (!d || d.campaign.totalTargets === 0) return 0;
  const done = d.counts.sent + d.counts.failed + d.counts.skipped;
  return Math.min(100, Math.round((done / d.campaign.totalTargets) * 100));
});

function statusLabel(status: string): string {
  const map: Record<string, string> = {
    connected: 'đã kết nối',
    disconnected: 'mất kết nối',
    connecting: 'đang kết nối',
    error: 'lỗi',
  };
  return map[status] ?? status;
}

function statusLabelCampaign(status: string): string {
  const map: Record<string, string> = {
    running: 'Đang chạy',
    paused: 'Tạm dừng',
    done: 'Hoàn tất',
    cancelled: 'Đã huỷ',
  };
  return map[status] ?? status;
}

function targetLabel(t: { status: string; errorCode: string | null }): string {
  if (t.status === 'sent') return 'Đã gửi';
  if (t.status === 'skipped') {
    if (t.errorCode === 'no_zalo') return 'Không có Zalo';
    if (t.errorCode === 'already_friend') return 'Đã là bạn';
    if (t.errorCode === 'already_sent') return 'Đã gửi lời mời';
    if (t.errorCode === 'blocked') return 'Đã chặn nick';
    return 'Bỏ qua';
  }
  if (t.errorCode === 'RATE_LIMITED') return 'Hết hạn mức';
  return 'Lỗi';
}

function setKind(k: CampaignKind) {
  kind.value = k;
  void refreshPreview();
}

async function refreshPreview() {
  if (!zaloAccountId.value) {
    preview.value = null;
    return;
  }
  previewLoading.value = true;
  preview.value = await fetchPreview(props.listId, {
    kind: kind.value,
    zaloAccountId: zaloAccountId.value,
    delaySeconds: delaySeconds.value,
  });
  previewLoading.value = false;
}

watch([zaloAccountId, delaySeconds], () => void refreshPreview());

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) {
      stopPolling();
      return;
    }
    resetState();
    if (accounts.value.length === 0) await fetchAccounts();
  },
);

function resetState() {
  campaignId.value = '';
  detail.value = null;
  error.value = '';
  preview.value = null;
  maxTargets.value = 0;
  if (!message.value.trim()) message.value = quickTemplates[0].text;
}

async function onStart() {
  error.value = '';
  try {
    const created = await createCampaign(props.listId, {
      kind: kind.value,
      zaloAccountId: zaloAccountId.value,
      message: message.value.trim(),
      delaySeconds: delaySeconds.value,
      maxTargets: maxTargets.value || undefined,
    });
    if (!created) throw new Error('create_failed');
    campaignId.value = created.id;
    toast.success(`Đã tạo chiến dịch cho ${created.totalTargets} khách`);
    emit('created');
    await loadDetail();
    startPolling();
  } catch (err) {
    error.value = (err as Error)?.message === 'create_failed'
      ? 'Không tạo được chiến dịch — thử lại.'
      : String((err as Error)?.message ?? err);
  }
}

async function loadDetail() {
  if (!campaignId.value) return;
  const d = await fetchCampaign(campaignId.value);
  if (d) detail.value = d;
  if (d && (d.campaign.status === 'done' || d.campaign.status === 'cancelled')) {
    stopPolling();
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => void loadDetail(), 4000);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function onControl(action: 'pause' | 'resume' | 'cancel') {
  if (!campaignId.value) return;
  await controlCampaign(campaignId.value, action);
  await loadDetail();
  if (action === 'resume') startPolling();
}

function close() {
  stopPolling();
  emit('update:modelValue', false);
}

onBeforeUnmount(stopPolling);
</script>

<style scoped>
.cfm-overlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 15, 25, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2200;
  padding: 16px;
}
.cfm-modal {
  width: 100%;
  max-width: 600px;
  max-height: 88vh;
  overflow: auto;
  background: var(--surface, #fff);
  border-radius: 14px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.28);
}
.cfm-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 18px;
  border-bottom: 1px solid var(--border, rgba(0, 0, 0, 0.08));
}
.cfm-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 600;
  margin: 0;
}
.cfm-x {
  border: 0;
  background: transparent;
  font-size: 15px;
  cursor: pointer;
  color: var(--text-muted, #667);
}
.cfm-body {
  padding: 16px 18px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.cfm-sub {
  font-size: 13px;
  color: var(--text-muted, #667);
}
.cfm-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cfm-row {
  display: flex;
  gap: 12px;
}
.cfm-field-sm {
  flex: 1;
}
.cfm-label {
  font-size: 12.5px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}
.cfm-pill {
  font-weight: 400;
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(99, 102, 241, 0.1);
  color: #5457c9;
}
.cfm-input,
.cfm-textarea {
  width: 100%;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 13px;
  background: var(--surface, #fff);
  color: inherit;
  font-family: inherit;
}
.cfm-textarea {
  resize: vertical;
  min-height: 84px;
}
.cfm-kind {
  display: flex;
  gap: 10px;
}
.cfm-kind-btn {
  flex: 1;
  text-align: left;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  border-radius: 10px;
  padding: 10px 12px;
  background: transparent;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
  font-weight: 600;
  color: inherit;
}
.cfm-kind-btn small {
  font-weight: 400;
  font-size: 11.5px;
  color: var(--text-muted, #667);
}
.cfm-kind-btn.is-active {
  border-color: #4f46e5;
  background: rgba(79, 70, 229, 0.07);
}
.cfm-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.cfm-chip {
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  background: transparent;
  cursor: pointer;
  color: inherit;
}
.cfm-preview {
  font-size: 12.5px;
  background: rgba(16, 185, 129, 0.07);
  border: 1px solid rgba(16, 185, 129, 0.2);
  border-radius: 10px;
  padding: 10px 12px;
}
.cfm-muted {
  color: var(--text-muted, #667);
}
.cfm-warn {
  font-size: 12.5px;
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(245, 158, 11, 0.28);
  border-radius: 8px;
  padding: 8px 10px;
}
.cfm-error {
  font-size: 12.5px;
  color: var(--error, #c62828);
}
.cfm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
.cfm-hint {
  font-size: 11.5px;
  color: var(--text-muted, #667);
}
.cfm-progress-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cfm-status {
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(99, 102, 241, 0.12);
}
.cfm-status.is-done {
  background: rgba(16, 185, 129, 0.15);
  color: #047857;
}
.cfm-status.is-paused {
  background: rgba(245, 158, 11, 0.18);
  color: #b45309;
}
.cfm-status.is-cancelled {
  background: rgba(148, 163, 184, 0.25);
}
.cfm-bar {
  height: 8px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.25);
  overflow: hidden;
}
.cfm-bar-fill {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #6366f1, #22c55e);
  transition: width 0.4s ease;
}
.cfm-counts {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12.5px;
}
.cfm-targets {
  border: 1px solid var(--border, rgba(0, 0, 0, 0.08));
  border-radius: 10px;
  padding: 8px 10px;
  max-height: 190px;
  overflow: auto;
}
.cfm-targets-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted, #667);
  margin-bottom: 6px;
}
.cfm-target-row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
  padding: 3px 0;
}
.cfm-t-status.is-sent {
  color: #15803d;
}
.cfm-t-status.is-failed {
  color: #b91c1c;
}
.cfm-t-status.is-skipped {
  color: var(--text-muted, #667);
}
</style>
