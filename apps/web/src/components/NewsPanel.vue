<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { useNewsStore } from "@/stores/news";
import { currencyFlagUrl } from "@/utils/flags";
import type { NewsItem } from "@/services/newsService";

const news = useNewsStore();

function timeLabel(ts: number): string {
  const d = new Date(ts);
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function flagFor(country: string): string | null {
  return currencyFlagUrl(country);
}

function impactClass(impact: NewsItem["impact"]): string {
  return impact === "High" ? "high" : impact === "Medium" ? "med" : "hol";
}

/** Countdown / status for one news row. */
function rowState(it: NewsItem): { label: string; cls: string } {
  const diff = it.date - news.now;
  if (diff > 0) {
    const total = Math.ceil(diff / 1000);
    const p2 = (x: number) => String(x).padStart(2, "0");
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (diff <= 15 * 60_000) return { label: `${p2(h)}:${p2(m)}:${p2(s)}`, cls: "alarm" };
    if (diff <= 60 * 60_000) return { label: `in ${m}m`, cls: "soon" };
    return { label: `in ${Math.floor(diff / 3600_000)}h`, cls: "far" };
  }
  // released: show the actual the moment the refreshed feed carries it
  // (the server fast-refreshes the calendar after High releases, usually
  // within a few minutes). Until then the row simply reads "released".
  if (it.actual) return { label: `A: ${it.actual}`, cls: "actual" };
  return { label: "released", cls: "released" };
}

/** Is the selected day OUTSIDE the loaded calendar's coverage? The free
 *  Forex Factory feed only carries the CURRENT week, so past/future weeks
 *  are always empty — shown as an informational note, not a "retry" error. */
const outOfFeedRange = computed(() => {
  if (!news.items.length) return false;
  const min = Math.min(...news.items.map((i) => i.date));
  const max = Math.max(...news.items.map((i) => i.date));
  const minDay = new Date(min);
  const minStart = new Date(minDay.getFullYear(), minDay.getMonth(), minDay.getDate()).getTime();
  const maxDay = new Date(max);
  const maxStart = new Date(maxDay.getFullYear(), maxDay.getMonth(), maxDay.getDate()).getTime();
  return news.selectedStart < minStart || news.selectedStart > maxStart;
});

const panelEl = ref<HTMLElement | null>(null);

/** True when the viewed day is the real today — today always gets the
 *  plain "no news on this day" empty state, never the out-of-range note. */
const isToday = computed(() => {
  const d = new Date();
  const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return news.selectedStart === todayStart;
});
function closePanel(): void {
  news.setOpen(false);
}

// open → refresh immediately
onMounted(() => {
  if (news.open) void news.refresh();
});
</script>

<template>
  <div class="news-panel" :class="{ open: news.open }">
    <div class="news-inner">
      <div class="news-head">
        <span class="news-title">Economic News</span>
        <span class="news-sub">ForexFactory · med/high</span>
      </div>

      <!-- Day navigation -->
      <div class="day-nav">
        <button class="day-arrow" aria-label="Previous day" @click="news.shiftDay(-1)">◀</button>
        <span class="day-label">{{ news.selectedDay?.label ?? "—" }}</span>
        <button class="day-arrow" aria-label="Next day" @click="news.shiftDay(1)">▶</button>
      </div>

      <div class="news-list" ref="panelEl">
        <div v-if="news.error" class="news-empty">
          ⚠ {{ news.error }}
          <button class="retry-btn" @click="news.refresh()">Retry</button>
        </div>
        <div v-else-if="news.dayItems.length === 0 && outOfFeedRange && !isToday" class="news-empty">
          📅 Only the current week's calendar is available.
          <button class="retry-btn" @click="news.goToRelevantDay()">Back to today</button>
        </div>
        <div v-else-if="news.dayItems.length === 0" class="news-empty">
          No medium/high impact news on this day
          <button class="retry-btn" @click="news.refresh()">Retry</button>
        </div>
        <div v-for="it in news.dayItems" :key="it.title + it.date" class="news-row" :class="impactClass(it.impact)">
          <div class="row-time">
            <img v-if="flagFor(it.country)" :src="flagFor(it.country)!" class="row-flag" :alt="it.country" />
            <span class="row-time-text">{{ timeLabel(it.date) }}</span>
          </div>
          <div class="row-main">
            <span class="row-title">{{ it.title }}</span>
            <span class="row-vals">
              <span v-if="it.actual" class="val actual">A: {{ it.actual }}</span>
              <span v-if="it.forecast" class="val">F: {{ it.forecast }}</span>
              <span v-if="it.previous" class="val">P: {{ it.previous }}</span>
              <span v-if="!it.forecast && !it.previous && !it.actual" class="val muted">—</span>
            </span>
          </div>
          <div class="row-side">
            <span class="impact-badge" :class="impactClass(it.impact)">{{ it.impact === "Holiday" ? "HOL" : it.impact === "High" ? "HIGH" : "MED" }}</span>
            <span class="row-timer" :class="rowState(it).cls">{{ rowState(it).label }}</span>
          </div>
        </div>
      </div>


    </div>
  </div>
</template>

<style scoped>
.news-panel {
  width: 0;
  min-width: 0;
  max-width: 320px;
  background: var(--bg-watchlist);
  backdrop-filter: blur(20px) saturate(1.3);
  -webkit-backdrop-filter: blur(20px) saturate(1.3);
  border-left: 1px solid transparent;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  position: relative;
  transition:
    width 420ms cubic-bezier(0.32, 0.72, 0, 1),
    min-width 420ms cubic-bezier(0.32, 0.72, 0, 1),
    border-color 300ms cubic-bezier(0.4, 0, 0.2, 1);
  pointer-events: none;
}
.news-panel.open {
  width: 320px;
  min-width: 320px;
  border-left-color: var(--border);
  pointer-events: auto;
}
.news-inner {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  opacity: 0;
  transform: translateX(-18px);
  transition:
    opacity 220ms cubic-bezier(0.4, 0, 0.2, 1),
    transform 340ms cubic-bezier(0.32, 0.72, 0, 1);
}
.news-panel.open .news-inner {
  opacity: 1;
  transform: translateX(0);
  transition-delay: 90ms;
}
.news-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 12px 12px 8px;
  flex-shrink: 0;
}
.news-title {
  font-weight: 800;
  font-size: 13px;
}
.news-sub {
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-muted);
}
.day-nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 0 12px 8px;
  flex-shrink: 0;
}
.day-arrow {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: 1px solid var(--glass-border);
  background: var(--glass-bg);
  color: var(--text);
  cursor: pointer;
  font-size: 10px;
}
.day-arrow:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.day-label {
  font-weight: 800;
  font-size: 12px;
}
.news-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.news-empty {
  font-size: 11px;
  color: var(--text-muted);
  text-align: center;
  padding: 20px 10px;
}
.news-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px;
  border-radius: var(--radius-md);
  border: 1px solid var(--glass-border);
  background: var(--glass-bg);
}
.news-row.high {
  border-left: 3px solid #ef4444;
}
.news-row.med {
  border-left: 3px solid #fb923c;
}
.news-row.hol {
  border-left: 3px solid var(--text-muted);
}
.row-time {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.row-flag {
  width: 15px;
  height: 15px;
  border-radius: 50%;
  object-fit: contain;
}
.row-time-text {
  font-size: 11px;
  font-weight: 800;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.row-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--text);
  line-height: 1.3;
}
.row-vals {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 8px;
}
.val {
  font-size: 10px;
  font-weight: 700;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.val.actual {
  color: var(--live);
  font-weight: 800;
}
.val.waiting {
  color: var(--reconnecting);
}
.val.muted {
  opacity: 0.6;
}
.row-side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  flex-shrink: 0;
}
.impact-badge {
  font-size: 8px;
  font-weight: 900;
  letter-spacing: 0.05em;
  padding: 1px 5px;
  border-radius: 99px;
  color: #fff;
}
.impact-badge.high {
  background: #ef4444;
}
.impact-badge.med {
  background: #fb923c;
}
.impact-badge.hol {
  background: var(--text-muted);
}
.row-timer {
  font-size: 10px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}
.row-timer.alarm {
  color: var(--offline);
  animation: newsAlarm 1s steps(2, start) infinite;
}
.row-timer.soon {
  color: var(--reconnecting);
}
.row-timer.actual {
  color: var(--live);
  font-weight: 800;
}
@keyframes newsAlarm {
  50% {
    opacity: 0.35;
  }
}
.news-foot {
  padding: 6px 12px 10px;
  flex-shrink: 0;
}
.news-updated {
  font-size: 9px;
  color: var(--text-muted);
}
.news-err {
  font-size: 10px;
  font-weight: 700;
  color: var(--offline);
}
/* Phones: overlay like the watchlist */
.retry-btn {
  display: inline-block;
  margin-top: 8px;
  padding: 4px 12px;
  border-radius: 8px;
  border: 1px solid var(--glass-border);
  background: var(--glass-bg);
  color: var(--text);
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}
.retry-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
/* Snap mode (see ChartPane's glide gate): one layout step per toggle, one
   chart resize — no per-frame candle chase on machines that cannot keep up. */
@media (min-width: 769px) {
  :global(.no-edge-glide .news-panel) {
    transition: none;
  }
}
@media (max-width: 768px) {
/* Phone: slide with transform (GPU) instead of animating width —
     animating width + backdrop-filter repaints every frame (laggy). */
  .news-panel {
    position: absolute;
    top: 0;
    right: 36px;
    bottom: 0;
    width: min(320px, calc(100vw - 60px));
    min-width: min(320px, calc(100vw - 60px));
    transform: translateX(130%);
    transition: transform 320ms cubic-bezier(0.32, 0.72, 0, 1);
    pointer-events: none;
    will-change: transform;
  }
  .news-panel.open {
    transform: translateX(0);
    pointer-events: auto;
    z-index: 50; /* above chart overlays (settings gear 40) */
    border-left: 1px solid var(--border);
    box-shadow: -12px 0 28px rgba(0, 0, 0, 0.28);
  }

}
</style>
