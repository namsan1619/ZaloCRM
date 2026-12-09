<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 Nguyễn Tiến Lộc -->
<template>
  <div class="scroll-controls">
    <button
      type="button"
      class="scroll-control"
      aria-label="Cuộn lên đầu trang"
      title="Cuộn lên đầu trang"
      :disabled="isAtTop"
      @click="scrollToTop"
    >
      <ArrowUp :size="17" :stroke-width="2.25" aria-hidden="true" />
    </button>
    <button
      type="button"
      class="scroll-control"
      aria-label="Cuộn xuống cuối trang"
      title="Cuộn xuống cuối trang"
      :disabled="isAtBottom"
      @click="scrollToBottom"
    >
      <ArrowDown :size="17" :stroke-width="2.25" aria-hidden="true" />
    </button>
  </div>
</template>

<script setup lang="ts">
// Nút "lên đầu / xuống cuối" dùng chung cho mọi màn hình đã đăng nhập.
// LƯU Ý kiến trúc: app khoá cuộn cấp trang (main.css: html, body { overflow: hidden }),
// nên mỗi màn hình tự cuộn trong vùng bên trong (.rpt-shell > .rpt-scope, .mkt-main,
// MessageThread, ...). Vì vậy không gọi window.scrollTo; component dò vùng cuộn thật:
//   1) nghe scroll ở pha capture trên vùng main → nhớ đúng vùng user vừa cuộn;
//   2) khi vùng đó unmount/không còn cuộn được (đổi route) → dò lại toàn vùng main.
import { ArrowDown, ArrowUp } from 'lucide-vue-next';
import { onBeforeUnmount, onMounted, ref } from 'vue';

const isAtTop = ref(true);
const isAtBottom = ref(true);
let target: HTMLElement | null = null;
let mainRegion: HTMLElement | null = null;
let observer: MutationObserver | null = null;
let resizeTimer: ReturnType<typeof setTimeout> | null = null;

function findMainRegion(): HTMLElement | null {
  // Chỉ một layout được mount tại một thời điểm (DefaultLayout hoặc MobileLayout).
  return document.querySelector<HTMLElement>('.smax-main, .v-main');
}

function isScrollable(el: HTMLElement): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false;
  const style = window.getComputedStyle(el);
  return /(auto|scroll|overlay)/.test(`${style.overflowY} ${style.overflow}`);
}

function syncState(): void {
  const el = target;
  if (!el || !el.isConnected || !isScrollable(el)) {
    isAtTop.value = true;
    isAtBottom.value = true;
    return;
  }
  isAtTop.value = el.scrollTop <= 1;
  isAtBottom.value = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
}

function pickLargestScroller(): HTMLElement | null {
  if (!mainRegion?.isConnected) mainRegion = findMainRegion();
  if (!mainRegion) return null;
  let best: HTMLElement | null = null;
  let bestDistance = 0;
  const nodes = [mainRegion, ...Array.from(mainRegion.querySelectorAll<HTMLElement>('*'))];
  for (const el of nodes) {
    if (!isScrollable(el)) continue;
    const distance = el.scrollHeight - el.clientHeight;
    if (distance > bestDistance) {
      best = el;
      bestDistance = distance;
    }
  }
  return best;
}

function refreshTarget(): void {
  if (target?.isConnected && isScrollable(target)) {
    syncState();
    return;
  }
  target = pickLargestScroller();
  syncState();
}

function onScroll(event: Event): void {
  const el = event.target;
  if (el instanceof HTMLElement && el !== mainRegion && isScrollable(el)) target = el;
  syncState();
}

function scrollTo(position: 'top' | 'bottom'): void {
  refreshTarget();
  const el = target;
  if (!el) return;
  const top = position === 'top' ? 0 : el.scrollHeight;
  try {
    el.scrollTo({ top, behavior: 'smooth' });
  } catch {
    el.scrollTop = top;
  }
  syncState();
}

function scrollToTop(): void {
  scrollTo('top');
}

function scrollToBottom(): void {
  scrollTo('bottom');
}

function onResize(): void {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    mainRegion = findMainRegion();
    target = null;
    refreshTarget();
  }, 150);
}

onMounted(() => {
  mainRegion = findMainRegion();
  mainRegion?.addEventListener('scroll', onScroll, { capture: true, passive: true });
  refreshTarget();
  // Không quét toàn bộ DOM mỗi mutation (chat cập nhật liên tục) — chỉ dò lại khi
  // vùng cuộn hiện tại đã rời DOM (đổi route/màn hình).
  observer = new MutationObserver(() => {
    if (!target?.isConnected) refreshTarget();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', onResize);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  if (resizeTimer) clearTimeout(resizeTimer);
  window.removeEventListener('resize', onResize);
  mainRegion?.removeEventListener('scroll', onScroll, { capture: true });
});
</script>

<style scoped>
.scroll-controls {
  position: fixed;
  right: 14px;
  bottom: max(20px, env(safe-area-inset-bottom));
  z-index: 20;
  display: flex;
  flex-direction: column;
  gap: 6px;
  pointer-events: none;
}

.scroll-control {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid rgba(14, 68, 90, 0.2);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.94);
  color: #0e445a;
  box-shadow: 0 2px 8px rgba(15, 42, 55, 0.16);
  cursor: pointer;
  pointer-events: auto;
  transition: background 0.15s, color 0.15s, opacity 0.15s;
}

.scroll-control:hover:not(:disabled) {
  background: #0e445a;
  color: #fff;
}

.scroll-control:disabled {
  cursor: default;
  opacity: 0.42;
}

/* Mobile: né BottomNav (cao 72px) + safe-area */
@media (max-width: 600px) {
  .scroll-controls {
    right: 10px;
    bottom: max(78px, calc(72px + env(safe-area-inset-bottom)));
  }

  .scroll-control {
    width: 32px;
    height: 32px;
  }
}
</style>
