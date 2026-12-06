/**
 * Chart tabs ("workspaces"): independent chart contexts above the chart.
 *
 * The whole app runs against ONE market/replay/demo singleton, so a tab is a
 * captured snapshot of those stores rather than a second chart instance:
 *   - symbol + timeframe + the candles already loaded (no re-fetch on return)
 *   - the replay session (active / cutoff / playing / speed / data end)
 *   - whether the demo trading panel is open
 *   - the visible logical range, re-applied once the chart commits the data
 *
 * Switching swaps the singleton state atomically, so every existing consumer
 * (toolbar, indicators, drawings, demo engine, replay engine) keeps working.
 * Indicators/drawings are already stored per symbol, which is what makes them
 * tab-aware for free.
 */
import { defineStore } from "pinia";
import { computed, ref, watch } from "vue";
import type { Candle, Timeframe } from "@traderkomak/shared";
import { isInstrument, isTimeframe, normalizeInstrument } from "@traderkomak/shared";
import { useMarketStore } from "@/stores/market";
import { useReplayStore } from "@/stores/replay";
import { useDemoStore } from "@/stores/demo";
import { useWatchlistStore } from "@/stores/watchlist";

/** Visible logical range captured from the chart adapter. */
export interface TabViewport {
  from: number;
  to: number;
}

export interface TabReplay {
  active: boolean;
  picking: boolean;
  cutoff: number | null;
  playing: boolean;
  speed: 1 | 2 | 5 | 10;
  dataEnd: number | null;
}

export interface ChartTab {
  id: string;
  instrument: string;
  timeframe: Timeframe;
  replay: TabReplay;
  demoOpen: boolean;
  /** Viewport to re-apply when the tab is shown again. */
  view: TabViewport | null;
  /** Full series at the moment the tab was left — restored immediately so a
   *  switch needs no network round-trip (a light tail refresh runs after). */
  candles: Candle[];
  hasMore: boolean;
}

/** Hard cap: every tab keeps its candle series in memory (up to 20k bars). */
export const MAX_TABS = 5;

/**
 * Persistence: only the arrangement (each tab's symbol + timeframe and which
 * tab was active) survives a reload / browser restart. Candle series and
 * viewports are deliberately NOT stored — the series is re-fetched fresh
 * (old history would be stale and its logical indices would drift), so a
 * restored tab opens on the live edge exactly like a first visit.
 */
const STORAGE_KEY = "tk-chart-tabs-v1";
const STORAGE_VERSION = 1;

interface PersistedTab {
  instrument: string;
  timeframe: Timeframe;
}

let tabSeq = 1;
const newId = (): string => `tab-${tabSeq++}`;

export const useChartTabsStore = defineStore("chartTabs", () => {
  const market = useMarketStore();
  const replay = useReplayStore();
  const demo = useDemoStore();
  const watchlist = useWatchlistStore();

  const tabs = ref<ChartTab[]>([]);
  const activeId = ref("");

  /** True while a switch writes the singleton stores — their watchers must
   *  not echo the write back into the wrong tab. Depth-counted so overlapping
   *  switches (a slow history load + a quick tab click) cannot unlock it
   *  early. */
  let applying = false;
  let applyDepth = 0;
  function beginApply(): void {
    applyDepth++;
    applying = true;
  }
  function endApply(): void {
    applyDepth = Math.max(0, applyDepth - 1);
    if (applyDepth === 0) applying = false;
  }

  /** A viewport waiting for the chart to commit the restored series. */
  const pendingView = ref<(TabViewport & { token: number }) | null>(null);
  let viewToken = 0;

  const active = computed(() => tabs.value.find((t) => t.id === activeId.value) ?? null);
  const canAdd = computed(() => tabs.value.length < MAX_TABS);
  const canClose = computed(() => tabs.value.length > 1);

  function emptyReplay(): TabReplay {
    return { active: false, picking: false, cutoff: null, playing: false, speed: 1, dataEnd: null };
  }

  /** Read the last saved tab arrangement, dropping anything malformed or no
   *  longer supported (a symbol removed from the app must not resurrect a
   *  broken tab). Returns null when there is nothing usable. */
  function loadPersisted(): { tabs: PersistedTab[]; active: number } | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { v?: number; active?: unknown; tabs?: unknown };
      if (!parsed || parsed.v !== STORAGE_VERSION || !Array.isArray(parsed.tabs)) return null;
      const list: PersistedTab[] = [];
      for (const item of parsed.tabs) {
        if (!item || typeof item !== "object") continue;
        const { instrument, timeframe } = item as Partial<PersistedTab>;
        if (typeof instrument !== "string" || !isInstrument(instrument)) continue;
        if (typeof timeframe !== "string" || !isTimeframe(timeframe)) continue;
        list.push({ instrument: normalizeInstrument(instrument), timeframe });
        if (list.length >= MAX_TABS) break;
      }
      if (list.length === 0) return null;
      const active =
        typeof parsed.active === "number" &&
        Number.isInteger(parsed.active) &&
        parsed.active >= 0 &&
        parsed.active < list.length
          ? parsed.active
          : 0;
      return { tabs: list, active };
    } catch {
      return null;
    }
  }

  /** Write the arrangement back (quota-safe: a full/blocked storage must
   *  never break a tab action). */
  function persist(): void {
    try {
      const active = tabs.value.findIndex((t) => t.id === activeId.value);
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          v: STORAGE_VERSION,
          active: active >= 0 ? active : 0,
          tabs: tabs.value.slice(0, MAX_TABS).map((t) => ({
            instrument: t.instrument,
            timeframe: t.timeframe,
          })),
        })
      );
    } catch {}
  }

  function replaySnapshot(): TabReplay {
    return {
      active: replay.active,
      picking: replay.picking,
      cutoff: replay.cutoff,
      playing: replay.playing,
      speed: replay.speed,
      dataEnd: replay.dataEnd,
    };
  }

  function applyReplay(s: TabReplay): void {
    replay.active = s.active;
    replay.picking = s.picking;
    replay.cutoff = s.cutoff;
    replay.playing = s.playing;
    replay.speed = s.speed;
    replay.dataEnd = s.dataEnd;
  }

  /** Current visible range straight from the chart (the adapter publishes
   *  itself on `window.__tkChartAdapter` while mounted). */
  function currentView(): TabViewport | null {
    try {
      const ad = (window as unknown as { __tkChartAdapter?: { getLogicalRange?: () => { from: number; to: number } | null } }).__tkChartAdapter;
      const r = ad?.getLogicalRange?.();
      if (r && Number.isFinite(r.from) && Number.isFinite(r.to)) return { from: r.from, to: r.to };
    } catch {}
    return null;
  }

  function setPending(view: TabViewport | null): void {
    pendingView.value = view ? { token: ++viewToken, from: view.from, to: view.to } : null;
  }

  /** Fold the live singleton state into one tab. */
  function captureTab(tab: ChartTab | null, view: TabViewport | null): void {
    if (!tab) return;
    tab.instrument = market.instrument;
    tab.timeframe = market.timeframe;
    tab.replay = replaySnapshot();
    tab.demoOpen = demo.active;
    tab.candles = market.candles;
    tab.hasMore = market.hasMore;
    if (view) tab.view = view;
  }

  /** Fold the live singleton state into the active tab. */
  function capture(view: TabViewport | null = currentView()): void {
    captureTab(active.value, view);
  }

  /** Restore the last saved tab arrangement, or create the first (main) tab
   *  from the persisted symbol/timeframe. Runs before market.init(), so the
   *  singleton stores are pointed at the restored ACTIVE tab first and its
   *  history loads as the normal first page load. */
  function init(): void {
    if (tabs.value.length > 0) return;
    const saved = loadPersisted();
    if (saved) {
      const restored: ChartTab[] = saved.tabs.map((t) => ({
        id: newId(),
        instrument: t.instrument,
        timeframe: t.timeframe,
        replay: emptyReplay(),
        demoOpen: false,
        view: null,
        // No cached series: showTab() fetches the tab's history on demand.
        candles: [],
        hasMore: true,
      }));
      tabs.value = restored;
      const activeTab = restored[Math.min(saved.active, restored.length - 1)]!;
      activeId.value = activeTab.id;
      // Keep the singleton (market.init, URL/toolbar, persistence) in step
      // with the restored active tab before anything starts loading.
      market.instrument = activeTab.instrument;
      market.timeframe = activeTab.timeframe;
      return;
    }
    const tab: ChartTab = {
      id: newId(),
      instrument: market.instrument,
      timeframe: market.timeframe,
      replay: replaySnapshot(),
      demoOpen: demo.active,
      view: null,
      candles: market.candles,
      hasMore: market.hasMore,
    };
    tabs.value = [tab];
    activeId.value = tab.id;
  }

  async function showTab(target: ChartTab): Promise<void> {
    activeId.value = target.id;
    beginApply();
    try {
      // Replay first: the history loaded around a cut is only meaningful when
      // the replay store already knows the cut. (restoreView keeps the saved
      // series, but this also keeps the replay overlays in step.)
      applyReplay(target.replay);
      demo.active = target.demoOpen;
      setPending(target.view);
      if (target.candles.length === 0) {
        // Never painted / its load was abandoned mid-switch: fetch properly.
        await market.setView(target.instrument, target.timeframe);
      } else {
        await market.restoreView(target.instrument, target.timeframe, target.candles, target.hasMore);
      }
    } finally {
      endApply();
    }
  }

  async function switchTo(id: string, view: TabViewport | null = currentView()): Promise<void> {
    if (id === activeId.value) return;
    const target = tabs.value.find((t) => t.id === id);
    if (!target) return;
    capture(view);
    await showTab(target);
  }

  /** The instrument the "+" should open: the watchlist row immediately
   *  below the MAIN (first) tab's symbol, skipping symbols that already have
   *  a tab. Falls back to wrapping around the list when every row is open. */
  function nextInstrument(): string {
    const list = watchlist.instruments;
    if (list.length === 0) return market.instrument;
    const used = new Set(tabs.value.map((t) => t.instrument));
    const anchor = tabs.value[0]?.instrument ?? market.instrument;
    const idx = list.indexOf(anchor);
    const order = idx >= 0 ? [...list.slice(idx + 1), ...list.slice(0, idx + 1)] : list;
    return order.find((i) => !used.has(i)) ?? order[0]!;
  }

  async function addTab(view: TabViewport | null = currentView()): Promise<void> {
    if (!canAdd.value) return;
    capture(view);
    const timeframe = market.timeframe;
    const tab: ChartTab = {
      id: newId(),
      instrument: nextInstrument(),
      timeframe,
      replay: emptyReplay(),
      demoOpen: demo.active,
      view: null,
      candles: [],
      hasMore: true,
    };
    tabs.value = [...tabs.value, tab];
    await showTab(tab);
  }

  async function closeTab(id: string, view: TabViewport | null = currentView()): Promise<void> {
    const idx = tabs.value.findIndex((t) => t.id === id);
    // The main (first) tab is permanent.
    if (idx <= 0) return;
    const wasActive = activeId.value === id;
    const fallback = tabs.value[idx - 1] ?? tabs.value[idx + 1];
    if (wasActive) capture(view);
    tabs.value = tabs.value.filter((t) => t.id !== id);
    if (wasActive && fallback) await showTab(fallback);
  }

  /** True while the chart may jump to a restored viewport instead of the
   *  standard live edge after a fresh data commit. */
  function hasPendingView(): boolean {
    return pendingView.value !== null;
  }

  function clearPendingView(token?: number): void {
    if (token !== undefined && pendingView.value?.token !== token) return;
    pendingView.value = null;
  }

  /* Keep the active tab's label in step with toolbar/watchlist switches. */
  watch(
    () => market.instrument,
    (v) => {
      if (applying) return;
      const tab = active.value;
      if (tab) tab.instrument = v;
    }
  );
  watch(
    () => market.timeframe,
    (v) => {
      if (applying) return;
      const tab = active.value;
      if (tab) tab.timeframe = v;
    }
  );

  /* Persist the arrangement on every change: open/close, switch, and symbol/
   * timeframe edits folded into the active tab above. A flat signature keeps
   * this cheap — a deep watch would traverse the (huge) candle arrays on
   * every live tick. */
  watch(
    () => tabs.value.map((t) => `${t.instrument}:${t.timeframe}`).join("|") + `#${activeId.value}`,
    () => persist()
  );

  return {
    tabs,
    activeId,
    active,
    canAdd,
    canClose,
    pendingView,
    init,
    capture,
    switchTo,
    addTab,
    closeTab,
    hasPendingView,
    clearPendingView,
  };
});
