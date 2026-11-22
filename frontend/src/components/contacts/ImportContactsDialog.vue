<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 Nguyễn Tiến Lộc -->
<template>
  <v-dialog v-model="open" max-width="620" persistent>
    <v-card>
      <v-card-title class="d-flex align-center justify-space-between">
        <span>📥 Import khách hàng</span>
        <v-btn icon="mdi-close" variant="text" size="small" @click="close" />
      </v-card-title>

      <v-card-text>
        <!-- Bước 1: chọn file -->
        <div class="mb-4">
          <div class="text-body-2 mb-2">
            Tải file mẫu để xem định dạng cột, điền xong rồi upload lên:
          </div>
          <!--
            KHÔNG dùng <a href>: token ZaloCRM nằm trong localStorage (header Authorization
            qua axios), trình duyệt tải thẳng <a href> sẽ không có header → 401.
            Phải tải qua axios rồi mới tạo blob URL.
          -->
          <button
            type="button"
            class="text-primary text-body-2"
            style="text-decoration: underline; background: none; border: none; padding: 0; cursor: pointer"
            :disabled="downloadingTemplate"
            @click="downloadTemplate"
          >
            ⬇ {{ downloadingTemplate ? 'Đang tải…' : 'Tải file mẫu (.xlsx)' }}
          </button>
        </div>

        <v-file-input
          v-model="file"
          label="Chọn file Excel (.xlsx) hoặc CSV (.csv)"
          accept=".xlsx,.csv"
          prepend-icon=""
          prepend-inner-icon="mdi-file-excel-outline"
          show-size
          density="compact"
          variant="outlined"
          class="mb-3"
        />

        <v-alert v-if="error" type="error" density="compact" variant="tonal" class="mb-3 text-body-2">
          {{ error }}
        </v-alert>

        <!-- Kết quả import -->
        <template v-if="result">
          <v-alert type="success" density="compact" variant="tonal" class="mb-3 text-body-2">
            Đã tạo <strong>{{ result.created }}</strong> khách hàng
            <template v-if="result.skipped"> · bỏ qua <strong>{{ result.skipped }}</strong> (trùng SĐT)</template>
            <template v-if="result.errors"> · lỗi <strong>{{ result.errors }}</strong></template>
          </v-alert>

          <v-expansion-panels v-if="hasDetails" density="compact" variant="accordion">
            <v-expansion-panel v-if="result.details?.skipped?.length">
              <v-expansion-panel-title>
                <span class="text-body-2">Danh sách bỏ qua ({{ result.details.skipped.length }})</span>
              </v-expansion-panel-title>
              <v-expansion-panel-text>
                <div class="text-caption text-medium-emphasis" style="max-height: 180px; overflow-y: auto">
                  <div v-for="(s, i) in result.details.skipped" :key="i">
                    Dòng {{ s.row }}: {{ s.reason }}
                    <span v-if="s.name"> — {{ s.name }}</span>
                  </div>
                </div>
              </v-expansion-panel-text>
            </v-expansion-panel>

            <v-expansion-panel v-if="result.details?.errors?.length">
              <v-expansion-panel-title>
                <span class="text-body-2 text-error">Dòng lỗi ({{ result.details.errors.length }})</span>
              </v-expansion-panel-title>
              <v-expansion-panel-text>
                <div class="text-caption text-error" style="max-height: 180px; overflow-y: auto">
                  <div v-for="(e, i) in result.details.errors" :key="i">
                    Dòng {{ e.row }}: {{ e.message }}
                  </div>
                </div>
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
        </template>
      </v-card-text>

      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="close">{{ result ? 'Đóng' : 'Huỷ' }}</v-btn>
        <v-btn
          v-if="!result"
          color="primary"
          variant="flat"
          :loading="loading"
          :disabled="!file"
          @click="runImport"
        >
          Import
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api } from '@/api/index';
import { useToast } from '@/composables/use-toast';

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void; (e: 'imported'): void }>();

const toast = useToast();
const open = ref(props.modelValue);
const file = ref<File | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const result = ref<{
  total: number;
  created: number;
  skipped: number;
  errors: number;
  details?: { skipped?: { row: number; reason: string; name?: string }[]; errors?: { row: number; message: string }[] };
} | null>(null);
const downloadingTemplate = ref(false);

/** Tải file mẫu — qua axios (kèm Authorization) rồi mới tạo blob URL. */
async function downloadTemplate() {
  if (downloadingTemplate.value) return;
  downloadingTemplate.value = true;
  error.value = null;
  try {
    const res = await api.get('/contacts/import/template', { responseType: 'blob' });
    const url = URL.createObjectURL(res.data as Blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mau-import-khach-hang.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err: unknown) {
    const e = err as { response?: { status?: number; data?: { error?: string } } };
    error.value = e.response?.data?.error || 'Không tải được file mẫu';
    toast.error(error.value);
  } finally {
    downloadingTemplate.value = false;
  }
}

const hasDetails = computed(
  () => !!(result.value?.details?.skipped?.length || result.value?.details?.errors?.length),
);

watch(
  () => props.modelValue,
  (v) => {
    open.value = v;
    if (v) {
      file.value = null;
      error.value = null;
      result.value = null;
    }
  },
);

function close() {
  emit('update:modelValue', false);
}

async function runImport() {
  if (!file.value) return;
  loading.value = true;
  error.value = null;
  try {
    const formData = new FormData();
    formData.append('file', file.value);
    // Không set Content-Type thủ công: interceptor giữ nguyên FormData để axios
    // tự sinh boundary multipart.
    const res = await api.post('/contacts/import', formData);
    const data = res.data;
    result.value = data;
    if (data.created > 0) {
      toast.success(`✓ Đã import ${data.created} khách hàng`);
      emit('imported');
    } else if (data.skipped > 0 && data.created === 0) {
      toast.warning('Không có khách hàng mới — tất cả SĐT đã tồn tại');
    }
  } catch (err: unknown) {
    const e = err as { response?: { status?: number; data?: { error?: string } } };
    error.value = e.response?.data?.error || 'Import thất bại';
    toast.error(error.value);
  } finally {
    loading.value = false;
  }
}
</script>
