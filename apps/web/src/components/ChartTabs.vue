<script setup lang="ts">
import { displayInstrument, TIMEFRAME_LABELS, type Timeframe } from "@traderkomak/shared";
import { useChartTabsStore } from "@/stores/chartTabs";

const tabs = useChartTabsStore();

/** Same TradingView-style labels as the toolbar: 1d/1w/1M render as D/W/M. */
function tfLabel(tf: Timeframe): string {
  return TIMEFRAME_LABELS[tf] ?? tf;
}

function onAuxClick(ev: MouseEvent, id: string, index: number): void {
  // Middle-click closes a secondary tab (browser-tab muscle memory).
  if (ev.button === 1 && index > 0) {
    ev.preventDefault();
    void tabs.closeTab(id);
  }
}
</script>

<template>
  <div class="chart-tabs" role="tablist" aria-label="Open charts">
    <div class="tabs-track">
      <div
        v-for="(tab, idx) in tabs.tabs"
        :key="tab.id"
        class="chart-tab"
        :class="{ active: tab.id === tabs.activeId }"
      >
        <button
          type="button"
          class="tab-main"
          role="tab"
          :aria-selected="tab.id === tabs.activeId"
          :title="`${displayInstrument(tab.instrument)} · ${tfLabel(tab.timeframe)}`"
          @click="tabs.switchTo(tab.id)"
          @auxclick="onAuxClick($event, tab.id, idx)"
        >
          <span class="tab-symbol">{{ displayInstrument(tab.instrument) }}</span>
          <span class="tab-tf">{{ tfLabel(tab.timeframe) }}</span>
        </button>
        <button
          v-if="idx > 0"
          type="button"
          class="tab-close"
          title="Close chart"
          :aria-label="`Close ${displayInstrument(tab.instrument)} chart`"
          @click.stop="tabs.closeTab(tab.id)"
        >
          <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
    </div>
    <!-- At the 5-tab cap the "+" disappears entirely (no dead button); it
         comes back as soon as a tab is closed. -->
    <button
      v-if="tabs.canAdd"
      type="button"
      class="tab-add"
      title="Open a new chart tab"
      aria-label="Open a new chart tab"
      @click="tabs.addTab()"
    >
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
        <path d="M12 5v14M5 12h14" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
.chart-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  height: 34px;
  padding: 0 8px;
  min-width: 0;
}
.tabs-track {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
  padding: 2px 0 4px;
}
.chart-tab {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--btn-bg);
  transition: background 150ms, border-color 150ms;
}
.chart-tab:hover {
  background: var(--btn-hover);
  border-color: var(--border-strong);
}
.chart-tab.active {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: color-mix(in srgb, var(--accent) 14%, var(--bg-panel-solid));
}
.tab-main {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 100%;
  padding: 0 8px;
  border: 0;
  background: none;
  /* Muted-but-AA: `--text-muted` alone lands at ~4.4:1 on the light tab
     surface (below the 4.5 floor). Mixing a third of the strong text color
     in keeps the inactive/active hierarchy while clearing AA in both themes. */
  color: color-mix(in srgb, var(--text) 35%, var(--text-muted));
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.chart-tab.active .tab-main {
  color: var(--text);
}
.tab-symbol {
  letter-spacing: 0.1px;
}
.tab-tf {
  font-size: 11px;
  font-weight: 500;
  /* Inherits the tab-main color: a separate muted tone fell below AA at 11px. */
  color: inherit;
}
.tab-close {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  margin-right: 3px;
  border: 0;
  border-radius: 5px;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 0;
  /* Hidden until the tab is hovered/focused, but the space stays reserved so
     the strip never shifts under the pointer. */
  opacity: 0;
  transition: opacity 120ms, background 150ms, color 150ms;
}
.chart-tab:hover .tab-close,
.chart-tab:focus-within .tab-close {
  opacity: 1;
}
.tab-close:hover {
  background: var(--btn-hover);
  color: var(--text);
}
/* Touch devices have no hover: show the close affordance permanently. */
@media (hover: none) {
  .tab-close {
    opacity: 1;
  }
}
.tab-add {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--btn-bg);
  color: var(--text-muted);
  cursor: pointer;
  padding: 0;
  transition: background 150ms, color 150ms, border-color 150ms;
}
.tab-add:hover {
  background: var(--btn-hover);
  border-color: var(--border-strong);
  color: var(--text);
}
</style>
