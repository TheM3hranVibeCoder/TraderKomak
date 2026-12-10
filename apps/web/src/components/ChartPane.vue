<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount, nextTick, computed, onUnmounted, type Ref } from "vue";
import { createChartAdapter, type ChartAdapter } from "@/chart/chartAdapter";
import { computeRsi, computeSma, computeEma } from "@/chart/indicators";
import { computeVolumeProfile, type VpCandle } from "@/chart/volumeProfile";
import { getVolume, missingCount } from "@/services/volumeFeed";
import { fetchCandles } from "@/services/api";
import { toTimeStr, pnlClass, fmtMoney, relLuma, mixHex } from "@/chart/format";
import { useThemeStore } from "@/stores/theme";
import { chartRestorePending } from "@/services/cloudSync";
import { useMarketStore, sanitizeCandles, isSaneCandle } from "@/stores/market";
import { useDrawingsStore, type DrawingRect, type DrawingTrend, type DrawingPoly, type DrawingPosition, type DrawingHLine, type DrawingHRay, type DrawingVLine, type SingleKind, type SingleDrawing, type DashStyle } from "@/stores/drawings";
import { useReplayStore } from "@/stores/replay";
import { useDemoStore, demoValuePerPrice, type DemoSide, type DemoStatus, type DemoKind } from "@/stores/demo";
import { useIndicatorsStore, sessionKindAt, nextBoundaryAfter, boundaryEpoch, CHAIN_NEXT, tzOffsetMin, inSession, localMinutesOfDay, type SessionDef, type CustomSession } from "@/stores/indicators";
import { usePineStore } from "@/stores/pine";
import { useChartTabsStore } from "@/stores/chartTabs";
import { compile, PineError, type PineVM, type PineInputDecl } from "@/pine";
import { PineTailError } from "@/chart/chartAdapter";
import PineEditor from "./PineEditor.vue";
import DemoPanel from "./DemoPanel.vue";
import type { Candle } from "@traderkomak/shared";
import { currencyFlagUrl, commodityIcon, generatedCoinIcon, symbolParts } from "@/utils/flags";
import { TIMEFRAME_SECONDS, instrumentPrecision, instrumentPipSize, instrumentPipUnit, providerOf, binanceBucketStart, oandaDailyBucketStart, oandaH4BucketStart, oandaWeeklyBucketStart, oandaMonthlyBucketStart } from "@traderkomak/shared";

const props = defineProps<{
  candles: Candle[];
  isLoading: boolean;
  error: string | null;
  instrument?: string;
}>();

const market = useMarketStore();
const drawingsStore = useDrawingsStore();
const replay = useReplayStore();
const demo = useDemoStore();
const indicators = useIndicatorsStore();
const chartTabs = useChartTabsStore();

/* ── Sessions indicator: market-session background boxes ─────────────── */
interface SessionBoxPx {
  key: string;
  name: string;
  color: string;
  left: number;
  width: number;
  top: number;
  height: number;
  showLabel: boolean;
  /** vertical offset of the name inside the box (label anti-collision) */
  labelTop: number;
}
const sessionPixels = ref<SessionBoxPx[]>([]);
const indSettingsOpen = ref(false);
/** Which SMA/EMA instance's settings popup is open in the legend. */
const maSettingsId = ref<number | null>(null);
/** Which Pine script's inputs popup is open in the legend (declared here
 *  so the shared outside-close watcher above can reference it). */
const pineSettingsId = ref<string | null>(null);
const vpSettingsOpen = ref(false);

/** While the settings popup is open, any pointerdown outside it (the chart,
 *  watchlist, news…) closes it. The legend buttons are excluded — the gear
 *  toggles itself. */
function indSettingsOutside(e: PointerEvent): void {
  const pop = document.querySelector(".ind-settings");
  if (pop && pop.contains(e.target as Node)) return;
  const legend = document.querySelector(".indicator-legend");
  if (legend && legend.contains(e.target as Node)) return;
  maSettingsId.value = null;
  indSettingsOpen.value = false;
  vpSettingsOpen.value = false;
  pineSettingsId.value = null;
}
watch([indSettingsOpen, maSettingsId, vpSettingsOpen, pineSettingsId], (states) => {
  if (states.some(Boolean)) document.addEventListener("pointerdown", indSettingsOutside, true);
  else document.removeEventListener("pointerdown", indSettingsOutside, true);
});

/** Groups candles into contiguous runs of each session and projects each
 *  run to a box spanning the run's high→low, TradingView Sessions-style.
 *  Built-ins are a CHAIN of market-open boundaries (DST-aware, see store);
 *  the run currently in progress extends right to its SCHEDULED end —
 *  e.g. the NY&LN box reaches 17:30, New York's reaches the next Sydney
 *  open — projecting into the future whitespace past the last candle. */
/** The heavy part: one scan of all candles per session producing TIME-based
 *  runs (no chart coordinates). Cached — recomputed only when the candle
 *  data or the session config actually changes, never on pan/zoom/mouse
 *  events (they only re-PROJECT the cached runs, which is ~40 ops). */
interface SessionRun {
  id: string;
  name: string;
  color: string;
  t1: number;
  t2: number;
  high: number;
  low: number;
  extendTo: number | null; // scheduled end for the in-progress run (live)
}
let runsCache: { key: string; runs: SessionRun[] } | null = null;
let lastBoxesJson = "";
/** Rescan throttle: the run scan is O(candles × sessions) and the cache key
 *  changes with EVERY live tick (last candle high/low) — without a throttle
 *  it saturated the main thread on big charts (laggy pans after lazy
 *  loads). Session boxes are wide, slow shading: a 400ms rescans is ample. */
let lastScanAt = 0;

function computeSessionBoxes(): void {
  if (!indicators.sessionsAdded || !indicators.sessionsVisible || !adapter) {
    if (sessionPixels.value.length) setPixels(sessionPixels, []);
    lastBoxesJson = "";
    return;
  }
  const c = props.candles;
  const n = c.length;
  if (n < 2) {
    if (sessionPixels.value.length) setPixels(sessionPixels, []);
    lastBoxesJson = "";
    return;
  }
  const chartW = (containerRef.value?.clientWidth ?? 0) - axisRightW.value;
  // bar interval for extending a run to the end of its last candle
  const tfSec = (TIMEFRAME_SECONDS as Record<string, number>)[market.timeframe] ?? Math.max(1, (c[n - 1]!.time - c[n - 2]!.time));

  // ── Run scan (cached) ────────────────────────────────────────────────
  // The last candle's high/low are in the key: a forming candle's range
  // grows tick by tick, and the in-progress box must follow it.
  const cfgKey = JSON.stringify([
    indicators.defs.map((d) => [d.id, d.name, d.color]),
    indicators.customs.map((d) => [d.id, d.name, d.color]),
    indicators.sessionsEnabled,
  ]);
  const cacheKey = [
    market.instrument,
    market.timeframe,
    n,
    c[0]!.time,
    c[n - 1]!.time,
    c[n - 1]!.high,
    c[n - 1]!.low,
    cfgKey,
  ].join("|");
  if ((!runsCache || runsCache.key !== cacheKey) && performance.now() - (lastScanAt ?? 0) > 400) {
    lastScanAt = performance.now();
    const runs: SessionRun[] = [];

    /** End time of the run that contains the LAST candle: its scheduled
     *  session end (future) — the box draws up to it, not just to the last
     *  candle. Built-ins: the NEXT LINK of the chain (New York ends at
     *  Sydney's open, NY&LN at New York's open…) — extending to the
     *  session's own next occurrence would draw a whole extra day. */
    const scheduledEndFor = (def: SessionDef, t: number): number => {
      const nextId = CHAIN_NEXT[def.id];
      const nextDef = nextId ? indicators.defs.find((d) => d.id === nextId) : undefined;
      return nextDef ? nextBoundaryAfter(nextDef, t) : nextBoundaryAfter(def, t);
    };
    const scheduledEndCustom = (def: CustomSession, t: number): number => {
      const d = Math.floor(t / 86400);
      for (const day of [d, d + 1]) {
        const end = day * 86400 + (def.end - tzOffsetMin(def.tz, day)) * 60;
        if (end > t) return end;
      }
      return t;
    };

    /** One contiguous-run scan over `member`: true = candle belongs to the
     *  session. Runs record TIME + high/low only. */
    const scanRuns = (
      member: (i: number) => boolean,
      endT: (lastTime: number) => number,
      id: string,
      name: string,
      color: string
    ): void => {
      let runStart = -1;
      let runHigh = -Infinity;
      let runLow = Infinity;
      const closeRun = (endIdx: number): void => {
        if (runStart < 0) return;
        const lastIdx = endIdx - 1;
        const t1 = c[runStart]!.time;
        // The scheduled-end extension applies ONLY while data is actually
        // streaming — when the market is closed (weekend/after close) the
        // box must stop at the last candle, not reach into the blank area.
        const streaming =
          lastIdx === n - 1 &&
          Date.now() / 1000 - c[lastIdx]!.time < Math.max(tfSec * 2, 120);
        const t2 = c[lastIdx]!.time + tfSec;
        const extendTo = lastIdx === n - 1 && streaming ? endT(c[lastIdx]!.time) : null;
        runStart = -1;
        runs.push({ id, name, color, t1, t2, high: runHigh, low: runLow, extendTo });
      };
      for (let i = 0; i <= n; i++) {
        const isIn = i < n && member(i);
        if (isIn) {
          if (runStart < 0) {
            runStart = i;
            runHigh = -Infinity;
            runLow = Infinity;
          }
          runHigh = Math.max(runHigh, c[i]!.high);
          runLow = Math.min(runLow, c[i]!.low);
        } else {
          closeRun(i);
        }
      }
    };

    // Built-ins: membership by chained market-open boundaries
    for (const def of indicators.defs) {
      if (!indicators.isEnabled(def.id)) continue;
      scanRuns(
        (i) => sessionKindAt(c[i]!.time) === def.id,
        (t) => scheduledEndFor(def, t),
        def.id,
        def.name,
        def.color
      );
    }
    // Custom sessions: free windows in the visitor's local clock
    for (const def of indicators.customs) {
      if (!indicators.isEnabled(def.id)) continue;
      scanRuns(
        (i) => inSession(def, localMinutesOfDay(def.tz, c[i]!.time)),
        (t) => scheduledEndCustom(def, t),
        def.id,
        def.name,
        def.color
      );
    }
    runsCache = { key: cacheKey, runs };
  }

  // ── Projection (cheap: ~40 runs → pixels) ────────────────────────────
  const out: SessionBoxPx[] = [];
  const activeRuns = runsCache?.runs ?? [];
  for (const run of activeRuns) {
    const x1 = adapter.timeToX(run.t1);
    const x2 = adapter.timeToX(run.extendTo ?? run.t2);
    const top = adapter.getPriceY(run.high);
    const bottom = adapter.getPriceY(run.low);
    if (x1 === null || x2 === null || top === null || bottom === null) continue;
    const left = Math.max(-2, Math.min(x1, x2));
    const right = Math.min(chartW + 2, Math.max(x1, x2));
    const width = right - left;
    if (width < 1) continue;
    const yTop = Math.min(top, bottom);
    const yBot = Math.max(top, bottom);
    out.push({
      key: run.id + "-" + run.t1,
      name: run.name,
      color: run.color,
      left,
      width,
      top: yTop,
      height: Math.max(2, yBot - yTop),
      showLabel: width > 56 && indicators.sessionsLabels,
      labelTop: 3,
    });
  }
  // Label anti-collision: two sessions sharing the same time region and a
  // similar high would put their names on top of each other — stack the
  // later label lower inside its own box (hide it if the box is too short).
  const LABEL_H = 12;
  const placed: { l: number; r: number; t: number; b: number }[] = [];
  for (const b of [...out].sort((a, b) => a.left - b.left)) {
    if (!b.showLabel) continue;
    const l = b.left;
    const r = b.left + b.width;
    let lt = 3;
    while (placed.some((p) => l < p.r && r > p.l && b.top + lt < p.b && b.top + lt + LABEL_H > p.t)) {
      lt += LABEL_H + 2;
    }
    if (lt + LABEL_H > b.height) {
      b.showLabel = false;
      continue;
    }
    placed.push({ l, r, t: b.top + lt, b: b.top + lt + LABEL_H });
    b.labelTop = lt;
  }
  // Only touch the DOM when the geometry actually changed — this function
  // runs on every mouse move / pan frame, and re-rendering identical divs
  // hundreds of times per second is what made the chart feel heavy.
  const j = JSON.stringify(out);
  if (j !== lastBoxesJson) {
    lastBoxesJson = j;
    setPixels(sessionPixels, out);
  }
}

/** "09:00" ↔ minutes-of-day helpers for the settings time inputs. */
/** Time formatting + color math (toTimeStr / pnlClass / fmtMoney / relLuma /
 *  mixHex) live in @/chart/format — imported above. */
function onCustomTimeChange(s: CustomSession, which: "start" | "end", ev: Event): void {
  const v = (ev.target as HTMLInputElement).value; // "HH:MM"
  const [h = 0, m = 0] = v.split(":").map(Number);
  if (Number.isFinite(h) && Number.isFinite(m)) s[which] = h * 60 + m;
}

/** A built-in session's current window, rendered in the VISITOR's own
 *  local clock (e.g. "01:30 – 03:30"). Boundaries are chained market
 *  opens, so this text shifts by an hour when DST changes anywhere. */
function sessionWindowLocal(def: SessionDef): string {
  const now = Math.floor(Date.now() / 1000);
  const day = Math.floor(now / 86400);
  // boundary instances within ±36h of now, sorted
  const bounds: { t: number; id: SessionDef["id"] }[] = [];
  for (const dd of [day - 2, day - 1, day, day + 1, day + 2]) {
    for (const d of indicators.defs) {
      const t = boundaryEpoch(d, dd * 86400);
      if (t > now - 36 * 3600 && t < now + 36 * 3600) bounds.push({ t, id: d.id });
    }
  }
  bounds.sort((a, b) => a.t - b.t);
  // the window that contains now, else the next one to start
  let si = bounds.findIndex((b, i) => b.id === def.id && b.t <= now && (i + 1 >= bounds.length || bounds[i + 1]!.t > now));
  if (si < 0) si = bounds.findIndex((b) => b.id === def.id && b.t > now);
  if (si < 0 || si + 1 >= bounds.length) return "—";
  const fmt = (t: number): string =>
    new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const startT = bounds[si]!.t;
  const endT = bounds[si + 1]!.t;
  const wrap = endT <= startT ? " +1" : "";
  return fmt(startT) + " – " + fmt(endT) + wrap;
}

/** New-custom-session form state (the settings popup's add row). */
const newSessName = ref("");
const newSessColor = ref("#7bd88f");
const newSessStart = ref("08:00");
const newSessEnd = ref("12:00");
function onAddSession(): void {
  const parse = (v: string): number => {
    const [h = 0, m = 0] = v.split(":").map(Number);
    return h * 60 + m;
  };
  if (indicators.addCustomSession(newSessName.value, parse(newSessStart.value), parse(newSessEnd.value), newSessColor.value)) {
    newSessName.value = "";
  }
}

/* ── RSI indicator (sub-pane under the chart) ────────────────────────── */


// Indicator toggle/* ── RSI indicator (native LWC v5 sub-pane) ──────────────────────────── */
/** Measured pixel height of every pane (index-aligned with LWC panes).
 *  Overlay anchors (sessions/VP/drawings in the MAIN pane) offset by the
 *  total height of the sub-panes BELOW the main pane — with any number of
 *  RSI + Pine sub-panes, not just RSI alone. */
const subPaneHeights = ref<number[]>([]);
function refreshPaneHeights(): void {
  subPaneHeights.value = adapter?.paneHeights() ?? [];
}
const heightAt = (idx: number): number => subPaneHeights.value[idx] ?? 0;
const overlayBottom = computed(() => {
  let h = axisBottomH.value;
  if (indicators.rsiAdded && indicators.rsiVisible) h += heightAt(1);
  for (const id of pine.currentAdded()) {
    const entry = pineRuntimes.get(id);
    if (!entry || entry.ownPane === null) continue;
    if (pine.isVisible(market.instrument, id)) h += heightAt(entry.ownPane);
  }
  return h;
});
/** The built-in RSI legend anchors to the TOP of the RSI pane — which is
 *  only `rsiPaneH` above the time axis when RSI is the LAST pane. With
 *  Pine sub-panes below it, their heights must be counted too. */
const rsiLegendBottom = computed(() => {
  let h = axisBottomH.value;
  for (let i = 2; i < subPaneHeights.value.length; i++) h += subPaneHeights.value[i]!;
  return h;
});
/** Indicator math (computeRsi / computeSma / computeEma) lives in
 *  @/chart/indicators — imported above. */

function pushMaData(): void {
  if (!adapter) return;
  const candles = displayCandles.value;
  const closes = candles.map((c) => c.close);
  const toPoints = (vals: (number | null)[]) => {
    const pts: { time: number; value: number }[] = [];
    for (let i = 0; i < candles.length; i++) {
      const v = vals[i];
      if (v == null || !Number.isFinite(v)) continue;
      pts.push({ time: candles[i]!.time, value: v });
    }
    return pts;
  };
  for (const m of indicators.maCurrentList()) {
    const id = `ma-${m.id}`;
    adapter.setMaStyle(id, m.color);
    adapter.setMaVisible(id, m.visible);
    const pts = toPoints(m.kind === "sma" ? computeSma(closes, m.length) : computeEma(closes, m.length));
    commitWhenStable(() => adapter?.setMaData(id, pts));
  }
}

/** The one source of truth for MA series on the chart: creates, restyles,
 *  feeds and prunes a series per instance of the CURRENT symbol. */
function syncAllMas(): void {
  if (!adapter) return;
  const insts = indicators.maCurrentList();
  const keep: string[] = [];
  const candles = displayCandles.value;
  const closes = candles.map((c) => c.close);
  for (const m of insts) {
    const id = `ma-${m.id}`;
    keep.push(id);
    adapter.setMaStyle(id, m.color); // ensures the series exists
    adapter.setMaVisible(id, m.visible);
    const vals = m.kind === "sma" ? computeSma(closes, m.length) : computeEma(closes, m.length);
    const pts: { time: number; value: number }[] = [];
    for (let i = 0; i < candles.length; i++) {
      const v = vals[i];
      if (v == null || !Number.isFinite(v)) continue;
      pts.push({ time: candles[i]!.time, value: v });
    }
    adapter.setMaData(id, pts);
  }
  adapter.pruneMas(keep);
}

watch(
  () => [indicators.maInstances, market.instrument],
  () => syncAllMas(),
  { deep: true }
);

function pushRsiData(): void {
  if (!indicators.rsiAdded || !adapter) return;
  const candles = displayCandles.value;
  const closes = candles.map((c) => c.close);
  const rsi = computeRsi(closes, indicators.rsiLength);
  const points: { time: number; value: number }[] = [];
  for (let i = 0; i < candles.length; i++) {
    const v = rsi[i];
    if (v == null || !Number.isFinite(v)) continue;
    points.push({ time: candles[i]!.time, value: v });
  }
  commitWhenStable(() => adapter?.setRsiData(points));
  nextTick(refreshPaneHeights);
}

function syncRsiIndicator(): void {
  if (!adapter) return;
  if (indicators.rsiAdded) {
    adapter.setRsiStyle(indicators.rsiColor);
    adapter.setRsiLevels(indicators.rsiUpper, indicators.rsiLower, indicators.rsiLevelColor);
    pushRsiData();
  } else {
    adapter.removeRsi();
    nextTick(refreshPaneHeights);
  }
}
// RSI STYLE/LEVEL changes only — the rsiAdded toggle is owned by the pine
// pane rebuild below (one atomic structure rebuild avoids pane collisions).
watch(
  () => [indicators.rsiLength, indicators.rsiColor, indicators.rsiUpper, indicators.rsiLower, indicators.rsiLevelColor],
  () => {
    if (!indicators.rsiAdded || !adapter) return;
    adapter.setRsiStyle(indicators.rsiColor);
    adapter.setRsiLevels(indicators.rsiUpper, indicators.rsiLower, indicators.rsiLevelColor);
    pushRsiData();
  }
);
watch(() => indicators.rsiVisible, () => syncRsiIndicator());
// Keep the overlay layers above the LWC pane separator when the user drags it
watch(() => indicators.rsiAdded, () => { nextTick(refreshPaneHeights); });

/* ── Pine Script user indicators (stores/pine + @/pine engine) ──────────
 * Each added script owns a PineVM (incremental bar-loop runtime). ANY pane
 * structure change (script add/remove/edit, RSI toggle, symbol switch)
 * triggers ONE atomic rebuild: RSI series + all pine series are removed,
 * panes are trimmed back to the main pane, then re-added in a fixed order
 * (RSI pane 1, non-overlay pine panes 2…) and re-filled. Positional pane
 * indices in LWC shift when panes disappear — the atomic rebuild is what
 * keeps built-in RSI + custom pine RSIs from colliding in one pane. */
const pine = usePineStore();
const pineEditorOpen = computed(() => pine.editorOpen);

interface PineEntry {
  vm: PineVM;
  overlay: boolean;
  /** Plot channel ids this entry owns (adapter series). */
  plotIds: number[];
  ownPane: number | null;
  /** Script code the VM was compiled from — changed code → recompile. */
  codeSnapshot: string;
  /** Declared inputs (for the legend's settings popup). */
  inputs: PineInputDecl[];
  /** The script creates drawing objects (box/label/line) — they recompute
   *  statelessly per bar close instead of incrementally per tick. */
  usesObjects: boolean;
  lastObjRunTime: number;
}
const pineRuntimes = new Map<string, PineEntry>();

function pineScriptName(id: string): string {
  return pine.scripts.find((s) => s.id === id)?.name ?? "Script";
}

function pineInputsFor(id: string): PineInputDecl[] {
  return pineRuntimes.get(id)?.inputs ?? [];
}

/**
 * ONE atomic pane-structure rebuild: everything off the main pane is
 * removed, panes trimmed to 1, then RSI (pane 1) and pine scripts (pane 0
 * for overlay / 2+ for sub-panes) come back in a deterministic order with
 * fresh series and full data.
 */
function rebuildAllPanes(): void {
  if (!adapter) return;
  // 1) tear down every non-main series
  adapter.removeRsi();
  for (const entry of pineRuntimes.values()) {
    for (const plotId of entry.plotIds) adapter.removePine(plotId);
  }
  pineRuntimes.clear();
  adapter.trimPanes(1);
  // 2) RSI first — it owns pane 1 when enabled
  if (indicators.rsiAdded) {
    adapter.setRsiStyle(indicators.rsiColor);
    adapter.setRsiLevels(indicators.rsiUpper, indicators.rsiLower, indicators.rsiLevelColor);
    pushRsiData();
  }
  // 3) compile + place pine scripts
  let nextPane = indicators.rsiAdded ? 2 : 1;
  for (const id of pine.currentAdded()) {
    const script = pine.scripts.find((s) => s.id === id);
    if (!script) continue;
    const res = compile(script.code);
    if (!res.ok) continue; // broken code — the editor shows the error
    const vm = res.script.vm;
    vm.setInputValues(pine.inputValuesFor(id));
    vm.setChartInfo({
      timeframe: market.timeframe,
      mintick: Math.pow(10, -instrumentPrecision(market.instrument)),
      precisionDigits: instrumentPrecision(market.instrument),
      ticker: market.instrument,
    });
    vm.reset();
    const entry: PineEntry = {
      vm,
      overlay: res.script.overlay,
      plotIds: [],
      ownPane: null,
      codeSnapshot: script.code,
      inputs: res.script.inputs,
      usesObjects: /\b(box|label|line|linefill|table)\./.test(script.code),
      lastObjRunTime: 0,
    };
    pineRuntimes.set(id, entry);
    const ownPane = res.script.overlay ? null : nextPane++;
    entry.ownPane = ownPane;
    for (const plot of vm.currentPlots()) {
      entry.plotIds.push(plot.id);
      adapter.addPineSeries(plot.id, {
        paneIndex: res.script.overlay ? 0 : ownPane!,
        style: plot.style,
        color: plot.color,
        lineWidth: plot.lineWidth,
      });
      adapter.setPineVisible(plot.id, pine.isVisible(market.instrument, id));
    }
  }
  // 4) data for every fresh series (VMs run incrementally; the series are
  //    brand new so the full commit is forced)
  pushPineData(true, true);
  adapter.trimPanes(1 + (indicators.rsiAdded ? 1 : 0) + pineRuntimes.size);
  nextTick(refreshPaneHeights);
}

/** Runs every active VM and commits plots. `full` = whole-series commit
 *  (structure changed / history changed); otherwise tail-only. `force`
 *  pushes data even when the VM reports nothing changed (fresh series). */
function pushPineData(full: boolean, force = false): void {
  if (!adapter) return;
  const candles = sanitizeCandles(displayCandles.value);
  const lastTime = candles.length ? candles[candles.length - 1]!.time : 0;
  for (const id of pine.currentAdded()) {
    const entry = pineRuntimes.get(id);
    if (!entry) continue;
    entry.vm.setInputValues(pine.inputValuesFor(id));
    // Object scripts (box/label/line) recompute on BAR CLOSE only — not on
    // intra-bar ticks. This matches Pine's execution model (drawing objects
    // are finalized per bar) and prevents the chart from glitching.
    if (!full && entry.usesObjects) {
      if (entry.lastObjRunTime === lastTime) continue;
      entry.vm.reset();
      entry.lastObjRunTime = lastTime;
    }
    let ran: boolean;
    try {
      ran = entry.vm.run(candles);
      pine.setRuntimeError(id, null);
    } catch (err) {
      // A script the VM cannot execute must not abort the whole chart commit
      // (that used to trip the "commit failed" rebuild path and blank the
      // indicator with no explanation). Keep the chart healthy, clear this
      // script's series, and surface line + message in the legend + editor.
      const line = err instanceof PineError ? err.line : 1;
      const message = err instanceof Error ? err.message : String(err);
      entry.vm.reset();
      for (const plot of entry.vm.currentPlots()) adapter.setPineData(plot.id, []);
      pine.setRuntimeError(id, { line, message });
      continue;
    }
    if (!ran && !full && !force && !entry.usesObjects) continue;
    for (const plot of entry.vm.currentPlots()) {
      if (full || entry.usesObjects) {
        adapter.setPineData(plot.id, plot.data);
      } else {
        const last = plot.data[plot.data.length - 1];
        if (!last) continue;
        try {
          adapter.updatePineLast(plot.id, last);
        } catch (err) {
          if (err instanceof PineTailError) {
            adapter.setPineData(plot.id, plot.data);
          }
        }
      }
    }
  }
  recalcPineObjects();
}

// Structure watcher: chart membership, script edits, and the built-in RSI
// toggle all go through the one atomic rebuild.
watch(
  () => [pine.currentAdded().join(","), pine.scripts.map((s) => `${s.id}:${s.code}`).join("|"), indicators.rsiAdded],
  () => rebuildAllPanes()
);
// Eye toggles — cheap per-series option, no rebuild
watch(
  () => JSON.stringify(pine.visibleMap),
  () => {
    if (!adapter) return;
    for (const id of pine.currentAdded()) {
      const entry = pineRuntimes.get(id);
      if (!entry) continue;
      const on = pine.isVisible(market.instrument, id);
      for (const plotId of entry.plotIds) adapter.setPineVisible(plotId, on);
    }
  }
);
// Input values changed (editor dock or legend popup) — recompute from scratch
watch(
  () => JSON.stringify(pine.currentAdded().map((id) => pine.inputValuesFor(id))),
  () => {
    for (const id of pine.currentAdded()) {
      const entry = pineRuntimes.get(id);
      if (entry) entry.vm.reset();
    }
    pushPineData(true);
  }
);
// Symbol/timeframe switch: fresh history → VMs must reset (their data is
// per symbol+timeframe).
watch(
  () => [market.instrument, market.timeframe],
  () => {
    for (const entry of pineRuntimes.values()) entry.vm.reset();
    nextTick(() => pushPineData(true));
  }
);

// Indicator toggles don't move the chart — re-project the boxes directly
watch(
  () => [indicators.sessionsAdded, indicators.sessionsVisible, indicators.sessionsLabels, indicators.sessionsEnabled, indicators.defs, indicators.customs],
  () => recalcRects(),
  { deep: true }
);

/* ── Fixed Range Volume Profile (TradingView-style) ──────────────────────
 * Two draggable time anchors define the profile window; the up/down volume
 * histogram grows LEFTWARD from the window's right edge, with the POC and
 * Value Area lines spanning the window (like TV's Fixed Range VP). Volume
 * comes from the sidecar (services/volumeFeed — Binance base volume /
 * OANDA tick volume) and a lazy backfill fetches candles the registry is
 * still missing. Visuals sit BEHIND the candles (.vp-layer, z-0 — same
 * stacking as the session boxes); only the two anchor strips and the
 * window body capture the pointer (.vp-hit-layer above the candles, below
 * the drawing hit layer so selected drawings keep pointer priority). */

interface VpBarPx {
  key: string;
  top: number;
  height: number;
  /** Bars anchor at the range's LEFT edge and grow rightward (TV style). */
  left: number;
  width: number;
  /** Two-tone fill: up-volume colour up to `upPct`, down-volume after it. */
  upColor: string;
  downColor: string;
  upPct: number;
  /** Value Area rows render brighter than the rest (TV-style). */
  opacity: number;
}
interface VpLinePx {
  top: number;
  left: number;
  width: number;
}
interface VpPixels {
  bars: VpBarPx[];
  window: { left: number; width: number } | null;
  anchors: { start: number; end: number } | null;
  poc: VpLinePx | null;
  vah: VpLinePx | null;
  val: VpLinePx | null;
  /** "POC <price>" tag at the line's right end (price already formatted). */
  pocLabel: { top: number; text: string; ink: string } | null;
  /** Sidecar has no volume for this window — hint instead of empty bars. */
  noData: boolean;
}
const EMPTY_VP: VpPixels = { bars: [], window: null, anchors: null, poc: null, vah: null, val: null, pocLabel: null, noData: false };
const vpPixels = ref<VpPixels>(EMPTY_VP);
let vpPixelsJson = "";

function setVpPixels(next: VpPixels): void {
  const json = JSON.stringify(next);
  if (json === vpPixelsJson) return;
  vpPixelsJson = json;
  vpPixels.value = next;
}

/** First-use default: the most recent 150 candles, clamped to the data. */
const VP_DEFAULT_BARS = 150;
function ensureVpRange(candles: Candle[]): { start: number; end: number } | null {
  const n = candles.length;
  if (n < 2) return null;
  const first = candles[0]!.time;
  const last = candles[n - 1]!.time;
  const stored = indicators.getVpRange(market.instrument, market.timeframe);
  if (stored) {
    const start = Math.min(Math.max(stored.start, first), last);
    const end = Math.min(Math.max(stored.end, first), last);
    if (end > start) {
      if (start !== stored.start || end !== stored.end) {
        indicators.setVpRange(market.instrument, market.timeframe, start, end);
      }
      return { start, end };
    }
    // The stored window fell entirely OUTSIDE the loaded data — the live
    // edge advanced past it (a visit days later) or the initial history on
    // fast second-timeframes (5s/10s/15s/30s, capped source walk) doesn't
    // reach it. Clamping collapses it to a point, so the profile would
    // render nothing forever — until lazy-loading happened to reach that
    // old region. Re-anchor at the LIVE edge instead: adding always shows
    // the profile on every timeframe (the anchors stay draggable).
  }
  const start = candles[Math.max(0, n - VP_DEFAULT_BARS)]!.time;
  indicators.setVpRange(market.instrument, market.timeframe, start, last);
  return { start, end: last };
}

function vpRangeTimes(): { start: number; end: number } | null {
  if (vpDragRange.value) return vpDragRange.value;
  return indicators.getVpRange(market.instrument, market.timeframe);
}

/* ── Volume backfill: candles inside the window whose volume the sidecar
 *    is missing (localStorage-restored history, lazy-loaded bars, the
 *    just-closed live candle on OANDA / sub-minute crypto). fetchCandles
 *    routes through the direct services, which record volumes as they
 *    parse — one fetch fills the gap. */
let vpBackfillInFlight = false;
let vpBackfillKey = "";
let vpBackfillAt = 0;
const VP_BACKFILL_MIN_MS = 10000;

function vpVolumeProvider(): boolean {
  const p = providerOf(market.instrument);
  return p === "binance" || p === "oanda";
}

async function ensureVpVolumes(): Promise<void> {
  if (!indicators.vpAdded || vpBackfillInFlight || !vpVolumeProvider()) return;
  const inst = market.instrument;
  const tf = market.timeframe;
  const range = vpRangeTimes();
  if (!range) return;
  const inRange = displayCandles.value.filter((c) => c.time >= range.start && c.time <= range.end);
  if (inRange.length === 0) return;
  const missing = missingCount(inst, tf, inRange.map((c) => c.time));
  if (missing === 0) return;
  if (missing > 4000) return; // absurdly wide window — don't fetch
  const key = `${inst}|${tf}|${range.start}|${range.end}|${inRange.length}`;
  if (key === vpBackfillKey && Date.now() - vpBackfillAt < VP_BACKFILL_MIN_MS) return;
  vpBackfillKey = key;
  vpBackfillAt = Date.now();
  vpBackfillInFlight = true;
  try {
    // A tiny tail gap (the candle that just closed) stays a tiny fetch.
    const count = missing <= 3 ? 3 : Math.min(1500, inRange.length + 4);
    const tfSec = (TIMEFRAME_SECONDS as Record<string, number>)[tf] ?? 60;
    await fetchCandles(inst, tf, count, range.end + tfSec);
  } catch {
    // transient — the next data change re-arms the backfill
  } finally {
    vpBackfillInFlight = false;
  }
}

/* ── Projection: profile math + pixel mapping, driven by the same
 *    recalcRects flow as the sessions/drawings overlays. */
function computeVpPixels(): void {
  if (!adapter || !indicators.vpAdded || !indicators.vpVisible) {
    setVpPixels(EMPTY_VP);
    return;
  }
  const candles = displayCandles.value;
  if (candles.length < 2) {
    setVpPixels(EMPTY_VP);
    return;
  }
  const inst = market.instrument;
  const tf = market.timeframe;
  // Only an in-flight drag override bypasses validation — the stored range
  // must always pass through ensureVpRange, which clamps it into the loaded
  // data and re-anchors near the live edge when it fell entirely outside
  // (the second-timeframes "VP never appears" bug).
  const range = vpDragRange.value ?? ensureVpRange(candles);
  if (!range) {
    setVpPixels(EMPTY_VP);
    return;
  }
  // Slice the window (binary search the start; the window is contiguous)
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid]!.time < range.start) lo = mid + 1;
    else hi = mid;
  }
  let endIdx = lo;
  while (endIdx < candles.length && candles[endIdx]!.time <= range.end) endIdx++;
  const vps: VpCandle[] = [];
  for (let i = lo; i < endIdx; i++) {
    const c = candles[i]!;
    vps.push({ open: c.open, high: c.high, low: c.low, close: c.close, volume: getVolume(inst, tf, c.time) });
  }
  const profile = computeVolumeProfile(vps, { rowCount: indicators.vpRows, vaPercent: indicators.vpVaPercent });
  if (!profile.hasVolume) {
    setVpPixels({ ...EMPTY_VP, noData: true });
    return;
  }
  const x1 = adapter.timeToX(range.start);
  const x2 = adapter.timeToX(range.end);
  if (x1 === null || x2 === null || x2 <= x1) {
    setVpPixels({ ...EMPTY_VP, noData: false });
    return;
  }
  const paneW = (containerRef.value?.clientWidth ?? 0) - axisRightW.value;
  // The TV script caps the histogram at ~⅓ of the RANGE width (bars grow
  // rightward from the range's left edge); the width% setting scales that.
  const rangeW = x2 - x1;
  const maxW = Math.max(20, (rangeW * indicators.vpWidthPercent) / 100);
  const up = indicators.vpUpColor;
  const down = indicators.vpDownColor;
  const bars: VpBarPx[] = [];
  for (let i = 0; i < profile.rows.length; i++) {
    const row = profile.rows[i]!;
    if (row.total <= 0) continue; // no node for an empty row
    const yHigh = adapter.getPriceY(row.pHigh);
    const yLow = adapter.getPriceY(row.pLow);
    if (yHigh === null || yLow === null) continue;
    // Inverted price scale (Ctrl+I) puts the high row's pixel BELOW the low
    // row's — normalise, or every bar silently disappears on a flipped chart.
    const yTop = Math.min(yHigh, yLow);
    const yBot = Math.max(yHigh, yLow);
    if (yBot <= yTop) continue;
    const w = (row.total / profile.maxTotal) * maxW;
    const upPct = row.total > 0 ? Math.max(0, Math.min(100, (row.up / row.total) * 100)) : 100;
    bars.push({
      key: `r${i}`,
      top: yTop + 0.5,
      height: Math.max(1, yBot - yTop - 1), // 1px inset — the TV rows' thin gap
      left: x1,
      width: w,
      upColor: up,
      downColor: down,
      upPct,
      opacity: profile.vaRows.has(i) ? 0.85 : 0.4,
    });
  }
  const lineAt = (price: number | null): VpLinePx | null => {
    if (price === null) return null;
    const ad = adapter; // narrowed above; re-read inside the closure for TS
    if (!ad) return null;
    const y = ad.getPriceY(price);
    if (y === null) return null;
    return { top: y, left: x1, width: x2 - x1 };
  };
  const pocRow = profile.poc >= 0 ? profile.rows[profile.poc] : undefined;
  const pocMid = pocRow ? (pocRow.pLow + pocRow.pHigh) / 2 : null;
  // POC line spans the window AND extends right to the price axis
  // (the TV script's extend.right) so price vs POC stays readable.
  const pocLine = lineAt(pocMid);
  if (pocLine && paneW > x1) pocLine.width = paneW - x1;
  const pocLabel = (() => {
    if (!pocLine || pocMid === null || !indicators.vpShowPocLabel) return null;
    const text = `POC ${pocMid.toFixed(instrumentPrecision(market.instrument))}`;
    return {
      top: pocLine.top,
      text,
      ink: relLuma(indicators.vpPocColor) > 0.55 ? "#1e2430" : "#ffffff",
    };
  })();
  setVpPixels({
    bars,
    window: { left: x1, width: x2 - x1 },
    anchors: { start: x1, end: x2 },
    poc: pocLine,
    vah: lineAt(profile.vah),
    val: lineAt(profile.val),
    pocLabel,
    noData: false,
  });
}

/* ── Anchor dragging (start / end edges only — the window body stays
 *    pointer-transparent so the chart's own crosshair/pan works there, per
 *    visitor request). The window updates a LOCAL override per frame (the
 *    store only sees the committed result on release — no localStorage
 *    churn mid-drag). setDrawingMode freezes chart panning for the
 *    duration, exactly like the drawing tools. */
type VpDragKind = "start" | "end";
let vpDrag: { kind: VpDragKind; grabTime: number; origStart: number; origEnd: number } | null = null;
const vpDragRange = ref<{ start: number; end: number } | null>(null);
/** True while an anchor is being dragged — the overlay crosshair (v/h lines
 *  + price/time tags) hides for the whole gesture: during a fast drag it
 *  flickers over the moving line and only distracts (visitor request). */
const vpDragActive = ref(false);

function onVpDown(e: PointerEvent, kind: VpDragKind): void {
  if (!adapter || !indicators.vpAdded) return;
  const r = containerRef.value?.getBoundingClientRect();
  if (!r) return;
  const range = vpRangeTimes() ?? ensureVpRange(displayCandles.value);
  if (!range) return;
  const t = adapter.xToTime(e.clientX - r.left);
  if (t === null) return;
  vpDrag = { kind, grabTime: t, origStart: range.start, origEnd: range.end };
  vpDragRange.value = { ...range };
  vpDragActive.value = true;
  snapXhair.value = null; // clear any crosshair showing at grab time
  adapter.setDrawingMode(true);
  window.addEventListener("pointermove", onVpDragMove);
  window.addEventListener("pointerup", onVpDragUp, { once: true });
  window.addEventListener("pointercancel", onVpDragUp, { once: true });
  e.preventDefault();
  e.stopPropagation();
}

function onVpDragMove(e: PointerEvent): void {
  if (!vpDrag || !adapter) return;
  const r = containerRef.value?.getBoundingClientRect();
  if (!r) return;
  const candles = displayCandles.value;
  if (candles.length < 2) return;
  const t = adapter.xToTime(e.clientX - r.left);
  if (t === null) return;
  const first = candles[0]!.time;
  const last = candles[candles.length - 1]!.time;
  const barSec =
    (TIMEFRAME_SECONDS as Record<string, number>)[market.timeframe] ??
    Math.max(1, candles[candles.length - 1]!.time - candles[candles.length - 2]!.time);
  const minSpan = 3 * barSec;
  if (vpDrag.kind === "start") {
    const s = Math.min(Math.max(t, first), vpDrag.origEnd - minSpan);
    vpDragRange.value = { start: s, end: vpDrag.origEnd };
  } else {
    const en = Math.max(Math.min(t, last), vpDrag.origStart + minSpan);
    vpDragRange.value = { start: vpDrag.origStart, end: en };
  }
  recalcRects();
}

function onVpDragUp(): void {
  window.removeEventListener("pointermove", onVpDragMove);
  vpDragActive.value = false;
  if (vpDrag && vpDragRange.value && indicators.vpAdded) {
    const { start, end } = vpDragRange.value;
    if (end > start) indicators.setVpRange(market.instrument, market.timeframe, start, end);
  }
  vpDrag = null;
  vpDragRange.value = null;
  adapter?.setDrawingMode(false);
  recalcRects();
}

watch(
  () => [
    indicators.vpAdded,
    indicators.vpVisible,
    indicators.vpRows,
    indicators.vpVaPercent,
    indicators.vpWidthPercent,
    indicators.vpUpColor,
    indicators.vpDownColor,
    indicators.vpPocColor,
    indicators.vpVaColor,
    indicators.vpShowPocLabel,
    indicators.vpShowVaLines,
  ],
  () => {
    void ensureVpVolumes();
    recalcRects();
  }
);
watch(() => [market.instrument, market.timeframe], () => {
  vpBackfillKey = ""; // new view — re-arm the backfill
  void ensureVpVolumes();
  recalcRects();
});
// The drawing rail's clear button asks this pane what "this chart" means.
watch(() => market.instrument, (sym) => {
  drawingsStore.setActiveSymbol(sym);
  drawingsStore.clearHistory(sym);
}, { immediate: true });
// A new bucket (candle close / lazy-load batch / replay step) may carry
// volume the sidecar is missing — re-check, then re-project. (props.candles
// rather than displayCandles: the computed is declared further down, and
// replay clipping never changes the total length anyway.)
watch(
  () => props.candles.length,
  () => {
    void ensureVpVolumes();
    recalcRects();
  }
);

/** Price display precision of the active instrument (template + tags). */
const prec = computed(() => instrumentPrecision(market.instrument));

/** Symbol-label timeframe badge. Day/week units read as D/W (1d→1D, 1w→1W)
 *  to match the monthly 1M; finer units (m/h/s) keep their lowercase. */
const timeframeBadge = computed(() =>
  market.timeframe.replace(/[dw]$/, (u) => u.toUpperCase())
);

/* ── Demo trading: chart lines for pending/open positions ───────────── */
interface DemoLinePx {
  id: string;
  level: "entry" | "sl" | "tp";
  y: number;
  /** the line's price — shown on the price-scale tag */
  price: number;
  color: string;
  dashed: boolean;
  direction: DemoSide;
  status: DemoStatus;
  lot: number;
  /** $ values for the line labels */
  money: number;
  rr: number | null;
}
const demoLines = ref<DemoLinePx[]>([]);
let demoLineDrag: { id: string; level: "entry" | "sl" | "tp" } | null = null;
const demoTab = ref<"positions" | "history" | "stats">("positions");
const demoPeriod = ref<"day" | "week" | "month" | "all">("week");
/** Height of the demo bottom panel (measured) — the replay panel floats
 *  just above it while both are active. */
const demoBottomH = ref(96);
/** Visible chart height (excludes time axis) — hides demo tags for levels
 *  that scrolled out of the chart instead of drawing them over the panel. */
const demoChartH = ref(0);
const demoMini = ref(false);

function demoLevelY(price: number): number | null {
  return adapter ? adapter.getPriceY(price) : null;
}

function rebuildDemoLines(): void {
  const out: DemoLinePx[] = [];
  if (!demo.active) { setPixels(demoLines, out); return; }
  const prec = instrumentPrecision(market.instrument);
  const vppOf = (p: { symbol: string; entry: number }) => demoValuePerPrice(p.symbol, p.entry);
  for (const p of demo.openPositions) {
    if (p.symbol !== market.instrument) continue;
    const vpp = vppOf(p);
    const risk = p.sl !== null ? Math.abs(p.entry - p.sl) * p.lot * vpp : 0;
    const reward = p.tp !== null ? Math.abs(p.tp - p.entry) * p.lot * vpp : 0;
    const rr = risk > 0 ? +(reward / risk).toFixed(2) : null;
    // blue entry line at the filled price (market and filled limits alike)
    {
      const y = demoLevelY(p.entry);
      if (y !== null) out.push({ id: p.id, level: "entry", y, price: p.entry, color: "#2962ff", dashed: false, direction: p.direction, status: "open", lot: p.lot, money: 0, rr: null });
    }
    if (p.sl !== null) {
      const y = demoLevelY(p.sl);
      if (y !== null) out.push({ id: p.id, level: "sl", y, price: p.sl, color: "#ef5350", dashed: false, direction: p.direction, status: "open", lot: p.lot, money: +risk.toFixed(2), rr: null });
    }
    if (p.tp !== null) {
      const y = demoLevelY(p.tp);
      if (y !== null) out.push({ id: p.id, level: "tp", y, price: p.tp, color: "#26a69a", dashed: false, direction: p.direction, status: "open", lot: p.lot, money: +reward.toFixed(2), rr });
    }
  }
  // Pending limit orders: all three lines (entry dashed), like the draft
  for (const p of demo.positions) {
    if (p.symbol !== market.instrument || p.status !== "pending") continue;
    const vpp = vppOf(p);
    const risk = p.sl !== null ? Math.abs(p.entry - p.sl) * p.lot * vpp : 0;
    const reward = p.tp !== null ? Math.abs(p.tp - p.entry) * p.lot * vpp : 0;
    const rr = risk > 0 && p.tp !== null ? +((Math.abs(p.tp - p.entry) * p.lot * vpp) / risk).toFixed(2) : null;
    const yEntry = demoLevelY(p.entry);
    if (yEntry !== null) out.push({ id: p.id, level: "entry", y: yEntry, price: p.entry, color: "#2962ff", dashed: true, direction: p.direction, status: "pending", lot: p.lot, money: 0, rr: null });
    if (p.sl !== null) {
      const y = demoLevelY(p.sl);
      if (y !== null) out.push({ id: p.id, level: "sl", y, price: p.sl, color: "#ef5350", dashed: false, direction: p.direction, status: "pending", lot: p.lot, money: +risk.toFixed(2), rr: null });
    }
    if (p.tp !== null) {
      const y = demoLevelY(p.tp);
      if (y !== null) out.push({ id: p.id, level: "tp", y, price: p.tp, color: "#26a69a", dashed: false, direction: p.direction, status: "pending", lot: p.lot, money: +reward.toFixed(2), rr });
    }
  }
  // Draft order lines (armed but not yet Set) — market: SL/TP only (entry
  // is the pinned current price and gets its line after Set fills);
  // limit: all three lines, entry dashed and draggable.
  if (draft.value) {
    const d = draft.value;
    const distSl = Math.abs(d.entry - d.sl);
    const distTp = Math.abs(d.tp - d.entry);
    const vpp = demoValuePerPrice(market.instrument, d.entry);
    const risk =
      demo.sizeMode === "lot"
        ? distSl * demo.lot * vpp
        : demo.sizeMode === "percent"
          ? (demo.balance * demo.riskPct) / 100
          : demo.riskUsd;
    const lotEff =
      demo.sizeMode === "lot"
        ? demo.lot
        : distSl > 0 ? Math.min(100, Math.max(0.01, +(risk / (distSl * vpp)).toFixed(2))) : demo.lot;
    const reward = distTp * lotEff * vpp;
    const rr = distSl > 0 ? +(distTp / distSl).toFixed(2) : null;
    const ySl = demoLevelY(d.sl);
    const yTp = demoLevelY(d.tp);
    if (d.kind === "limit") {
      const yEntry = demoLevelY(d.entry);
      if (yEntry !== null) out.push({ id: "__draft", level: "entry", y: yEntry, price: d.entry, color: "#2962ff", dashed: true, direction: d.side, status: "pending", lot: lotEff, money: 0, rr: null });
    }
    if (ySl !== null) out.push({ id: "__draft", level: "sl", y: ySl, price: d.sl, color: "#ef5350", dashed: false, direction: d.side, status: "pending", lot: lotEff, money: +risk.toFixed(2), rr: null });
    if (yTp !== null) out.push({ id: "__draft", level: "tp", y: yTp, price: d.tp, color: "#26a69a", dashed: false, direction: d.side, status: "pending", lot: lotEff, money: +reward.toFixed(2), rr });
  }
  setPixels(demoLines, out);
}

function onDemoLineDragStart(e: MouseEvent, id: string, level: "entry" | "sl" | "tp"): void {
  if (e.button !== 0 || !adapter || !containerRef.value) return;
  // The entry of an OPEN position is filled — it must not move. Only
  // pending (limit) orders and the draft keep a draggable entry.
  if (id !== "__draft" && level === "entry") {
    const pos = demo.positions.find((x) => x.id === id);
    if (pos && pos.status === "open") return;
  }
  e.preventDefault();
  e.stopPropagation();
  demoLineDrag = { id, level };
  const move = (ev: MouseEvent) => {
    if (!demoLineDrag || !adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    // Clamp the cursor to the chart area: yToPrice extrapolates wildly
    // outside it, so a fast drag into the demo panel / axes would set
    // SL/TP to absurd prices (e.g. -999999).
    const cy = Math.min(Math.max(ev.clientY, r.top + 2), r.bottom - 2);
    const p = adapter.yToPrice(cy - r.top);
    if (p === null || !Number.isFinite(p) || p <= 0) return;
    // Reject absurd projections (>10× / <1/10 of the anchor entry)
    const anchor = id === "__draft" ? draft.value?.entry : demo.positions.find((x) => x.id === id)?.entry;
    if (anchor && (p > anchor * 10 || p < anchor / 10)) return;
    // Draft lines adjust the in-progress order (entry shifts the whole
    // structure; SL/TP clamp to the loss/profit sides); real positions
    // update through the store.
    if (id === "__draft" && draft.value) {
      const d = draft.value;
      const long = d.side === "long";
      if (level === "entry") {
        // entry moves on its own — clamped between SL and TP, never
        // dragging the other lines with it
        d.entry = long
          ? Math.min(Math.max(p, d.sl), d.tp)
          : Math.min(Math.max(p, d.tp), d.sl);
      } else if (level === "sl") {
        d.sl = long ? Math.min(p, d.entry) : Math.max(p, d.entry);
      } else {
        d.tp = long ? Math.max(p, d.entry) : Math.min(p, d.entry);
      }
    } else {
      demo.updateLevel(id, level, p);
    }
    recalcRects();
  };
  const up = () => {
    demoLineDrag = null;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

/** Draft order: lines draw on the chart (entry/SL/TP), adjustable by
 *  dragging, until Set places it or Cancel discards it. */
const draft = ref<null | {
  side: DemoSide;
  kind: DemoKind;
  entry: number;
  sl: number;
  tp: number;
}>(null);

function armDemo(side: DemoSide, kind: DemoKind): void {
  // Market closed (live): the order buttons do nothing — replay is allowed
  if (!replay.active && demo.isClosed()) return;
  const c = market.candles;
  if (!c.length) return;
  // Market: entry is the current price — in replay mode that is the last
  // VISIBLE (boundary) candle's close, not the live price
  let last = c[c.length - 1]!.close;
  if (replay.active && replay.cutoff !== null) {
    const shown = c.filter((x) => x.time <= replay.cutoff!);
    if (!shown.length) {
      demo.error = "No candles at the replay boundary";
      return;
    }
    last = shown[shown.length - 1]!.close;
  }
  const long = side === "long";
  const dir = long ? 1 : -1;
  // default SL/TP distances scale with the timeframe via the average
  // candle range (ATR-14): tight on 1m, wide on D/W
  const visible =
    replay.active && replay.cutoff !== null ? c.filter((x) => x.time <= replay.cutoff!) : c;
  const win = visible.slice(-14);
  const atr =
    win.length > 1
      ? win.reduce((s, x) => s + (x.high - x.low), 0) / win.length
      : 0;
  const slDist = atr > 0 ? atr * 1.5 : last * 0.005;
  // limit: entry 1 ATR away (draggable)
  const entry = kind === "limit" ? last - dir * slDist : last;
  draft.value = {
    side,
    kind,
    entry,
    sl: entry - dir * slDist,
    tp: entry + dir * slDist * 2,
  };
  demo.error = null;
  recalcRects();
}

function setDemoDraft(): void {
  const d = draft.value;
  if (!d) return;
  // Live market closed → block (replay trades against the cut data are fine)
  if (!replay.active && isForexClosed()) {
    demo.error = "Market closed — use Replay to place trades";
    return;
  }
  demo.placeOrder(market.instrument, d.side, d.kind, d.entry, d.sl, d.tp);
  draft.value = null;
}

function cancelDemoDraft(): void {
  draft.value = null;
}

const demoSummary = computed(() => demo.summaryFor(demoPeriod.value));
const pendingOrders = computed(() => demo.positions.filter((p) => p.status === "pending"));
const marketClosedNote = computed(() => !replay.active && isForexClosed());

const themeStore = useThemeStore();

/* ── Chart settings: background (solid/gradient) + candle/axis/crosshair
   colors. A `null` color means "follow the active theme" — so the default
   look is exactly the old light/dark theme, and any picked color overrides
   it until Defaults is pressed. */
interface ChartStyle {
  bgMode: "solid" | "gradient";
  bgSolid: string | null;
  bgTop: string | null;
  bgBottom: string | null;
  up: string | null;
  down: string | null;
  borderUp: string | null;
  borderDown: string | null;
  wickUp: string | null;
  wickDown: string | null;
  axisText: string | null;
  axisBorder: string | null;
  crossVert: string | null;
  crossHorz: string | null;
}
const CHART_STYLE_KEY = "tk-chart-style";
const TPL_KEY = "tk-chart-templates";
/** Lightweight Charts' own candle defaults (used when a candle color is null). */
const DEFAULT_CANDLES = {
  up: "#26a69a",
  down: "#ef5350",
  borderUp: "#26a69a",
  borderDown: "#ef5350",
  wickUp: "#26a69a",
  wickDown: "#ef5350",
};
function defaultChartStyle(): ChartStyle {
  return {
    bgMode: "gradient",
    bgSolid: null,
    bgTop: null,
    bgBottom: null,
    up: null,
    down: null,
    borderUp: null,
    borderDown: null,
    wickUp: null,
    wickDown: null,
    axisText: null,
    axisBorder: null,
    crossVert: null,
    crossHorz: null,
  };
}
const HEX = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
function loadChartStyle(): ChartStyle {
  const base = defaultChartStyle();
  try {
    const raw = localStorage.getItem(CHART_STYLE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<ChartStyle>;
      if (p.bgMode === "solid" || p.bgMode === "gradient") base.bgMode = p.bgMode;
      for (const k of ["bgSolid", "bgTop", "bgBottom", "up", "down", "borderUp", "borderDown", "wickUp", "wickDown", "axisText", "axisBorder", "crossVert", "crossHorz"] as const) {
        const v = p[k];
        if (v === null || HEX(v)) (base[k] as string | null) = v;
      }
    }
  } catch {}
  return base;
}
const paneRef = ref<HTMLElement | null>(null);
const chartStyle = ref<ChartStyle>(loadChartStyle());
// Cloud sync (another device / fresh login) rewrote the style keys — reload.
function onCloudStyle(): void {
  chartStyle.value = loadChartStyle();
  templates.value = loadTemplates();
}
window.addEventListener("tk-chart-style", onCloudStyle);
onUnmounted(() => window.removeEventListener("tk-chart-style", onCloudStyle));
const chartSettingsOpen = ref(false);
const rsiSettingsOpen = ref(false);

const isDarkTheme = computed(() => themeStore.theme === "dark");
/** Theme gradient (matches the CSS --chart-bg-gradient of each theme). */
function themeBgPair(): [string, string] {
  return isDarkTheme.value ? ["#171a3a", "#0b1120"] : ["#e4e9ff", "#fdf2f8"];
}
/** Theme axis text/border (matches chartAdapter's themeColors). */
function themeAxisPair(): [string, string] {
  return isDarkTheme.value ? ["#d1d4dc", "#2a2e6a"] : ["#1e1b4b", "#c7d2fe"];
}
function eff(v: string | null, theme: string): string {
  return v ?? theme;
}

/** Is the EFFECTIVE chart background light or dark? Resolves the real
 *  rendered colors: a template/custom background when set, the theme's
 *  own gradient otherwise — so the ink always matches what is painted. */
const autoInkColor = computed(() => (chartBgIsLight() ? "#101318" : "#e8ecf4"));

/** Position-drawing label colors: derived from the EFFECTIVE chart
 *  background (custom/template colors when set) so the R:R, TP and SL
 *  labels stay readable no matter what the chart background looks like —
 *  matching the symbol label and axis ink exactly. */
const posLabelColors = computed(() => {  const s = chartStyle.value;
  const light = chartBgIsLight();
  const bg =
    s.bgMode === "solid"
      ? s.bgSolid ?? themeBgPair()[0]
      : mixHex(s.bgTop ?? themeBgPair()[0], s.bgBottom ?? themeBgPair()[1]);
  return {
    ink: light ? "#101318" : "#e8ecf4",
    bg,
    border: light ? "rgba(16, 19, 24, 0.4)" : "rgba(232, 236, 244, 0.4)",
  };
});

function chartBgIsLight(): boolean {
  const s = chartStyle.value;
  if (s.bgMode === "solid") return relLuma(s.bgSolid ?? themeBgPair()[0]) > 0.5;
  const top = relLuma(s.bgTop ?? themeBgPair()[0]);
  const bottom = relLuma(s.bgBottom ?? themeBgPair()[1]);
  return (top + bottom) / 2 > 0.5;
}

function applyChartStyle(): void {
  const s = chartStyle.value;
  const pane = paneRef.value;
  if (pane) {
    pane.style.background =
      s.bgMode === "solid"
        ? (s.bgSolid ?? themeBgPair()[0])
        : `linear-gradient(180deg, ${s.bgTop ?? themeBgPair()[0]} 0%, ${s.bgBottom ?? themeBgPair()[1]} 100%)`;
  }
  adapter?.setCandleColors({
    up: s.up ?? DEFAULT_CANDLES.up,
    down: s.down ?? DEFAULT_CANDLES.down,
    borderUp: s.borderUp ?? DEFAULT_CANDLES.borderUp,
    borderDown: s.borderDown ?? DEFAULT_CANDLES.borderDown,
    wickUp: s.wickUp ?? DEFAULT_CANDLES.wickUp,
    wickDown: s.wickDown ?? DEFAULT_CANDLES.wickDown,
  });
  // Axis text/border and the crosshair ALWAYS adapt to the effective
  // rendered background (template/custom colors when set, the theme's own
  // gradient otherwise): white ink on dark backgrounds, black on light.
  // Explicit user/template ink colors still win when set.
  const lightBg = chartBgIsLight();
  const autoInk = lightBg ? "#101318" : "#e8ecf4";
  const autoBorder = lightBg ? "rgba(16, 19, 24, 0.55)" : "rgba(232, 236, 244, 0.55)";
  adapter?.setAxisColors({
    text: s.axisText ?? autoInk,
    border: s.axisBorder ?? autoBorder,
  });
  // crosshair ink is the axis ink at ~75% — a touch more subtle than axes
  const autoCross = autoInk + "bf";
  adapter?.setCrosshairColors({
    vert: s.crossVert ?? autoCross,
    horz: s.crossHorz ?? autoCross,
  });
  // The replay veil and other overlay inks follow the effective background
  // (REPLAY_VEIL_* above), so repaint the drawing layer when it changes —
  // a theme flip or a new custom background must not leave the old veil on
  // screen until the next pointer move.
  adapter?.requestOverlayPaint();
  // Persist ONLY on a real change: applyChartStyle also runs on every boot,
  // and an unconditional write counted as a local edit — which made the cloud
  // row lose to the boot defaults (a returning account lost its saved
  // colors, and a switch leaked the previous account's into the new one).
  const next = JSON.stringify(s);
  let prev = "";
  try { prev = localStorage.getItem(CHART_STYLE_KEY) ?? ""; } catch {}
  if (next !== prev) {
    try { localStorage.setItem(CHART_STYLE_KEY, next); } catch {}
    window.dispatchEvent(new CustomEvent("tk-local-change", { detail: { key: "chart-style" } }));
  }
}
watch(chartStyle, applyChartStyle, { deep: true });

/** "Customized" = ANY background OR candle color is set (a saved template
 *  counts too). A customized chart is pinned: theme flips keep its colors
 *  and only re-ink text/border/cursor to match the background. A fully
 *  default chart keeps following the theme. */
function chartIsCustomized(): boolean {
  const s = chartStyle.value;
  return !!(s.bgSolid ?? s.bgTop ?? s.bgBottom ?? s.up ?? s.down ?? s.borderUp ?? s.borderDown ?? s.wickUp ?? s.wickDown);
}

// Theme flips: default charts re-resolve every null color (the look always
// follows light/dark). CUSTOMIZED charts bake their unset background/candle
// fields at the current theme's colors ONCE, so switching modes never moves
// them again — only the auto ink re-adapts to the background brightness.
watch(isDarkTheme, (isDark, wasDark) => {
  // Canvas inks are resolved from CSS tokens through a small cache; a
  // theme flip invalidates every one of them, otherwise the overlay keeps
  // painting the previous theme's colours (tags, labels, hit-test hints)
  // until something else forces a re-resolve.
  cssColorCache.clear();
  if (chartIsCustomized()) {
    // Bake with the PRE-flip theme pair, so the first switch freezes the
    // exact colors the user was looking at instead of jumping to the new
    // theme's gradient.
    const oldPair = wasDark ? ["#171a3a", "#0b1120"] : ["#e4e9ff", "#fdf2f8"];
    const s = chartStyle.value;
    if (s.bgMode === "solid") s.bgSolid ??= oldPair[0]!;
    else {
      s.bgTop ??= oldPair[0]!;
      s.bgBottom ??= oldPair[1]!;
    }
    s.up ??= DEFAULT_CANDLES.up;
    s.down ??= DEFAULT_CANDLES.down;
    s.borderUp ??= DEFAULT_CANDLES.borderUp;
    s.borderDown ??= DEFAULT_CANDLES.borderDown;
    s.wickUp ??= DEFAULT_CANDLES.wickUp;
    s.wickDown ??= DEFAULT_CANDLES.wickDown;
  }
  applyChartStyle();
});
function resetChartStyle(): void {
  chartStyle.value = defaultChartStyle();
}
function applyBodyToGroup(dir: "up" | "down"): void {
  const s = chartStyle.value;
  const body = (dir === "up" ? s.up : s.down) ?? (dir === "up" ? DEFAULT_CANDLES.up : DEFAULT_CANDLES.down);
  if (dir === "up") { s.borderUp = body; s.wickUp = body; }
  else { s.borderDown = body; s.wickDown = body; }
}
function setColor(key: keyof ChartStyle, e: Event): void {
  const v = (e.target as HTMLInputElement).value;
  if (!HEX(v)) return;
  // Changing the BACKGROUND hands the ink back to auto: axis text/border
  // and crosshair colors adapt to the background brightness. Stale explicit
  // colors from earlier experiments would otherwise block the adaptation.
  if (key === "bgSolid" || key === "bgTop" || key === "bgBottom") {
    s_resetInk();
  }
  (chartStyle.value[key] as string | null) = v;
}
function s_resetInk(): void {
  const s = chartStyle.value;
  s.axisText = null;
  s.axisBorder = null;
  s.crossVert = null;
  s.crossHorz = null;
}
function resetGroup(group: "bg" | "candles" | "scales" | "cross"): void {
  const s = chartStyle.value;
  if (group === "bg") { s.bgSolid = null; s.bgTop = null; s.bgBottom = null; s.bgMode = "gradient"; }
  else if (group === "candles") { s.up = s.down = s.borderUp = s.borderDown = s.wickUp = s.wickDown = null; }
  else if (group === "scales") { s.axisText = null; s.axisBorder = null; }
  else { s.crossVert = null; s.crossHorz = null; }
}

/* ── Chart templates (saved color schemes) ───────────────────────────── */
interface ChartTemplate {
  name: string;
  style: ChartStyle;
}
function loadTemplates(): ChartTemplate[] {
  try {
    const raw = localStorage.getItem(TPL_KEY);
    const arr = raw ? (JSON.parse(raw) as ChartTemplate[]) : [];
    return Array.isArray(arr) ? arr.filter((t) => t && typeof t.name === "string" && t.style) : [];
  } catch {
    return [];
  }
}
const templates = ref<ChartTemplate[]>(loadTemplates());
const tplName = ref("");
const selectedTpl = ref("");
function persistTemplates(): void {
  localStorage.setItem(TPL_KEY, JSON.stringify(templates.value));
  window.dispatchEvent(new CustomEvent("tk-local-change", { detail: { key: "chart-templates" } }));
}
function saveTemplate(): void {
  const clean = tplName.value.trim().slice(0, 24);
  const name = clean || `Template ${templates.value.length + 1}`;
  templates.value = templates.value.filter((t) => t.name !== name);
  templates.value.push({ name, style: JSON.parse(JSON.stringify(chartStyle.value)) });
  persistTemplates();
  tplName.value = "";
  selectedTpl.value = name;
}
function applyTemplate(): void {
  const t = templates.value.find((x) => x.name === selectedTpl.value);
  if (!t) return;
  const applied = JSON.parse(JSON.stringify(t.style)) as ChartStyle;
  // Same rule as the live background picker: when the template carries a
  // custom background, the axis/crosshair ink goes AUTO so it adapts to
  // that background's brightness. Old templates saved with stale explicit
  // ink colors must not block the adaptation.
  if (applied.bgSolid ?? applied.bgTop ?? applied.bgBottom) {
    applied.axisText = null;
    applied.axisBorder = null;
    applied.crossVert = null;
    applied.crossHorz = null;
  }
  chartStyle.value = applied;
}
function deleteTemplate(): void {
  if (!selectedTpl.value) return;
  templates.value = templates.value.filter((t) => t.name !== selectedTpl.value);
  persistTemplates();
  selectedTpl.value = "";
}
/** Re-selecting the SAME template in the dropdown fires no change event —
 *  clicking the dropdown re-applies it so a customized-but-unsaved chart
 *  snaps back to the saved template. */
function reapplySelected(): void {
  const t = templates.value.find((x) => x.name === selectedTpl.value);
  if (t) chartStyle.value = JSON.parse(JSON.stringify(t.style));
}
function onTemplateChange(): void {
  if (selectedTpl.value === "__defaults__") {
    resetChartStyle();
    return;
  }
  applyTemplate();
}
const containerRef = ref<HTMLElement | null>(null);
let adapter: ChartAdapter | null = null;
let ro: ResizeObserver | null = null;
/** True while a chart resize is mid-flight; data commits wait one frame. */
let chartResizeInFlight = false;
/** Panels and the drawing rail animate their width, so this pane is re-laid
 *  out on every frame of that slide. Re-rendering the whole library on each of
 *  those frames (~25 full repaints per toggle, price scale, drawings and pine
 *  primitives included) is what made candles shake, ghost and "clone" on
 *  phones and on machines without a GPU: one repaint spills past the frame
 *  budget, the canvas falls behind the moving edge, and the compositor keeps
 *  showing a stretched older bitmap.
 *
 *  So the chart is NOT re-rendered frame by frame. Its host is right-pinned
 *  (see the CSS below) and always kept at least as wide as the pane:
 *
 *  - Shrink (a panel/rail opens → the pane narrows): the canvas keeps its
 *    width and the pane simply crops it on the left. Bar spacing and the right
 *    edge are unchanged, so the crop IS the resize — no stale raster is ever
 *    stretched, and nothing inside the canvas moves.
 *  - Grow (a panel/rail closes → the pane widens): the canvas is grown ONCE,
 *    with headroom, and the widening pane reveals already-rendered pixels
 *    instead of squeezing a canvas that is too narrow.
 *
 *  One exact resize lands when the burst settles. Because a width change keeps
 *  the bar spacing and anchors the right edge, that re-render is pixel-
 *  identical to the crop/reveal that just played, so it is invisible.
 *
 *  The DOM overlay layers are shifted by the same crop/reveal delta
 *  (`--tk-chart-dx`) so handles, hit areas and tags stay glued to the candles
 *  without re-projecting anything during the slide. The right price scale is
 *  held across the slide too (see holdPriceScale), so only its width changes. */
/** Quiet time after the last observer tick before the exact resting size is
 *  rendered. Must be comfortably longer than a frame on a slow device: the
 *  observer delivers one tick per rendered frame, and a settle that fires in
 *  a gap between two frames would shrink the headroom canvas mid-slide and
 *  make the next tick grow it again — two extra full re-renders (and the
 *  clone/ghost those cause). 300ms is well under the length of a panel
 *  transition (420ms), so a slide still gets its own ticks. */
const RESIZE_SETTLE_MS = 300;
/** A panel's width transition is 420ms. Never land the settling resize sooner
 *  than that after the slide's first tick, so a sparse frame in a throttled
 *  tab is not mistaken for the end of the slide (which would shrink the
 *  headroom canvas mid-transition and make the next tick grow it again). */
const SLIDE_MIN_MS = 480;
/** Extra canvas width granted when the pane GROWS during a slide. The pane is
 *  then widened over an already-rendered canvas (a reveal) instead of forcing
 *  the library to re-render on every frame. Covers a 320px panel + the rail. */
const RESIZE_GROW_MARGIN = 400;
let resizeTimer: number | null = null;
/** When the current slide's first size change was observed. */
let slideStartedAt = 0;
/** The size the last applied resize landed on — the settle pass compares. */
let lastAppliedW = 0;
let lastAppliedH = 0;
/** When the chart was last re-laid out. A panel/rail slide re-fits the price
 *  scale on the new width, so replay's blank-chart guard must not refit in
 *  that window: a sidebar resize must never move the price scale. */
let lastChartResizeAt = 0;
/** Last pane size seen by the observer (differs from the canvas size while a
 *  slide crops/reveals a canvas of another width). */
let paneW = 0;
let paneH = 0;
/** True between the first width change of a slide and its settle pass. */
let slideActive = false;
/** Commits deferred out of an in-flight resize, in arrival order. */
let chartResizeFlush: (() => void)[] = [];
/** Run a chart data commit now, or right after the in-flight resize lands. */
function commitWhenStable(fn: () => void): void {
  if (chartResizeInFlight) {
    chartResizeFlush.push(fn);
    return;
  }
  fn();
}
/** Apply one chart resize: size the library, re-measure the axis strips,
 *  then re-project the overlays once the library has finished its own
 *  re-layout. */
function applyChartResize(width: number, height: number): void {
  if (!adapter) return;
  // Lightweight Charts floors every requested size to an even CSS pixel. Do
  // the same here so `lastAppliedW/H` describe the size the library actually
  // uses — otherwise every frame looks like a new size and the settle pass
  // keeps re-sizing. (The even floor also keeps the plot on whole pixels.)
  width = Math.max(2, Math.floor(width / 2) * 2);
  height = Math.max(2, Math.floor(height / 2) * 2);
  // A resize invalidates the pan-shift anchors (their screen heights and
  // pixel baselines describe the OLD layout) — re-project exactly instead.
  clearPanShift();
  // Mark a resize in flight: data commits (setData/update) from watchers are
  // deferred to the NEXT frame. Calling series.setData while LWC is inside
  // its own resize/render cycle crashes the render loop with "Value is null"
  // and blanks the candles until reload.
  chartResizeInFlight = true;
  adapter.resize(width, height);
  lastChartResizeAt = performance.now();
  lastAppliedW = width;
  lastAppliedH = height;
  updateSlideOffset();
  // Re-measure the axis sizes on every layout change
  updateAxisSizes();
  // Re-project rectangles & the badge onto the NEW coordinate mapping right
  // away — otherwise they keep the old pixel geometry (and appear to slide
  // around) until the next pan/zoom event lands. The rAF guarantees the
  // library has finished its own re-layout before we read coordinates.
  requestAnimationFrame(() => {
    chartResizeInFlight = false;
    const queued = chartResizeFlush;
    chartResizeFlush = [];
    // Unmount (or a crash rebuild) landed before this frame — never flush
    // queued data into a dead chart
    if (!adapter) return;
    for (const fn of queued) fn();
    updateBadgePosition();
    updatePaneRect();
    recalcRects();
    // Covers the settle render plus the pinned price range's grow-only fit,
    // so every overlay keeps projecting onto the same mapping as the candles.
    extendRecalcFrames(450);
  });
}

/** While a slide crops/reveals a canvas of a different width, every overlay
 *  coordinate is still expressed in CANVAS space (the library was not
 *  re-projected). Shift the DOM layers by the canvas-to-pane delta so handles,
 *  hit areas and tags stay glued to the candles without touching the chart. */
function updateSlideOffset(): void {
  const pane = paneRef.value;
  const lane = containerRef.value;
  if (!pane || !lane) return;
  const dx = Math.round(lane.clientWidth) - lastAppliedW;
  pane.style.setProperty("--tk-chart-dx", dx + "px");
  // Axis tags live in a fixed body-level layer positioned from `paneRect`.
  // With the canvas cropped/revealed, its origin no longer matches the pane's
  // left edge, so refresh the measured origin in the same tick or the tags
  // trail the price scale by the crop amount until the slide settles.
  updatePaneRect();
}

/** Land the exact resting size once the burst of observer ticks stops (the
 *  last tick can coalesce with a later layout pass, so the final width/height
 *  must win). This is the ONLY rendered resize of the whole slide. */
function armResizeSettle(): void {
  if (resizeTimer !== null) clearTimeout(resizeTimer);
  // Quiescence wins, but a slide that is still animating keeps its busy time:
  // settling mid-transition would throw away the headroom and force another
  // full render when the next frame lands.
  const leftInSlide = slideStartedAt > 0 ? slideStartedAt + SLIDE_MIN_MS - performance.now() : 0;
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    const lane = containerRef.value;
    if (!lane || !adapter) return;
    if (lane.clientWidth === 0 || lane.clientHeight === 0) return;
    paneW = Math.max(2, Math.floor(lane.clientWidth / 2) * 2);
    paneH = Math.max(2, Math.floor(lane.clientHeight / 2) * 2);
    applyChartResize(paneW, paneH);
    slideActive = false;
    slideStartedAt = 0;
    // The slide has stopped. Keep the pinned price range (a sidebar resize
    // must not move the chart) unless widening revealed bars outside it.
    adapter.settlePriceScale();
  }, Math.max(RESIZE_SETTLE_MS, leftInSlide));
}

/* ── Chart crash recovery ─────────────────────────────────────────────
 * Lightweight-Charts' render loop can die on an internal null (the
 * intermittent "Value is null" during rapid TF switches / refreshes /
 * resize races). Once it throws, the chart stays blank until reload —
 * no data commit revives it. Instead we rebuild the chart IN PLACE:
 * the container keeps its DOM listeners (they target the container, not
 * the chart canvases), so only the chart object, its series and its
 * subscriptions are recreated, then the full visual + data state is
 * re-applied. The crash becomes a one-frame hiccup instead of a dead
 * canvas. */
let chartRebuildQueued = false;
let chartCrashCount = 0;
/** Set on every completed rebuild: errors landing within the window come
 *  from the DESTROYED chart's still-pending rAF — harmless, never rebuild. */
let lastRebuildAt = -Infinity;

function safeCommit(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error("[chart] commit failed — scheduling chart rebuild", err);
    scheduleChartRebuild();
  }
}

function scheduleChartRebuild(): void {
  if (chartRebuildQueued) return;
  // Straggler: LWC's rAF scheduled by the OLD chart fires after the rebuild
  // and throws on destroyed state — the NEW chart is healthy, ignore it.
  if (performance.now() - lastRebuildAt < 150) return;
  if (chartCrashCount >= 3) {
    // Bounded: a chart that crashes 3 rebuilds in a row waits for reload
    console.error("[chart] rebuild limit reached — waiting for reload");
    return;
  }
  chartRebuildQueued = true;
  queueMicrotask(() => {
    chartRebuildQueued = false;
    // Stamp before rebuildChart() runs so a crash inside the rebuild (which
    // re-enters scheduleChartRebuild via safeCommit/onChartCrash) is blocked
    // by the 150 ms guard instead of queueing another microtask in a loop.
    lastRebuildAt = performance.now();
    try {
      rebuildChart();
      // Reset the budget only after the rebuilt chart stayed stable a beat
      setTimeout(() => {
        chartCrashCount = 0;
      }, 2000);
    } catch (err) {
      console.error("[chart] rebuild failed", err);
      chartCrashCount++;
    }
  });
}

/** LWC's render pass runs in its OWN requestAnimationFrame — an internal
 *  throw there ("Value is null" from the candlestick item colorer) never
 *  reaches any try/catch we own. Catch it at the window level and rebuild
 *  the chart instead of leaving a blank canvas until reload. */
function onWindowChartError(ev: ErrorEvent): void {
  const msg = ev.message ?? "";
  if (msg.includes("Value is null") || msg.includes("Value is undefined")) {
    console.error("[chart] LWC render loop crashed — scheduling rebuild:", msg);
    scheduleChartRebuild();
  }
}

function rebuildChart(): void {
  const host = containerRef.value;
  if (!host) return;
  ro?.disconnect();
  try {
    adapter?.destroy();
  } catch {
    // the chart is already broken — teardown may throw; ignore
  }
  adapter = createChartAdapter(host);
  adapter.setOverlayPainter(paintChartLayers);
  adapter.setChromePainter(paintChromeLayers);
  adapter.setAxisPainter(paintPriceAxis);
  adapter.setTimeAxisPainter(paintTimeAxis);
  applyChartStyle();
  adapter.setTheme(themeStore.theme === "dark");
  applyChartStyle(); // re-apply saved axis/crosshair colors over the theme reset
  if (props.instrument) adapter.setInstrument(props.instrument);
  adapter.onChartCrash((err) => {
    console.error("[chart] LWC internal error", err);
    scheduleChartRebuild();
  });
  if (visibleCb) adapter.subscribeVisibleRange(visibleCb);
  if (dataCb) adapter.subscribeDataChanged(dataCb);
  (window as unknown as Record<string, unknown>).__tkChartAdapter = adapter;
  // setData's fresh-mount branch re-arms autoscale + the standard zoom;
  // MA/RSI series (and the RSI pane + level lines) are recreated lazily
  // by their setters below. freshMount also re-pins the live-edge viewport
  // after those overlays re-enter the chart (same re-anchor risk as a
  // refresh / timeframe switch).
  commitChartData(displayCandles.value, true);
  // MA series are keyed by instance id — recreate every instance of the
  // current symbol (fresh chart mount dropped the old series).
  for (const m of indicators.maCurrentList()) {
    adapter.setMaStyle(`ma-${m.id}`, m.color);
    adapter.setMaVisible(`ma-${m.id}`, m.visible);
  }
  if (indicators.rsiAdded) {
    adapter.setRsiStyle(indicators.rsiColor);
    adapter.setRsiLevels(indicators.rsiUpper, indicators.rsiLower, indicators.rsiLevelColor);
    nextTick(refreshPaneHeights);
  }
  // Replay keeps its frozen scale and hidden live label
  adapter.setPriceAutoScale(!replay.active);
  adapter.setLastValueVisible(!replay.active);
  // A crashed chart is rebuilt from scratch — restore the user's invert state.
  adapter.setInvertScale(scaleInverted.value);
  requestAnimationFrame(updateAxisSizes);
  updateBadgePosition();
  recalcRects();
  extendRecalcFrames(300);
  ro?.observe(host);
}

/** Candles the chart actually shows: in replay mode everything after the
 *  replay boundary is hidden. The full series stays untouched in the store,
 *  so lazy-loading keeps working and exit restores the chart instantly. */
const displayCandles = computed(() =>
  replay.active && replay.cutoff !== null
    ? props.candles.filter((c) => c.time <= replay.cutoff!)
    : props.candles
);

/* Tail updates (live stream, snapshot merge) refresh the series without a
   setData commit — keep the adapter's full bar times in step so replay's
   future-anchored drawings keep projecting on real bar spacing. */
watch(
  () => props.candles,
  (list) => adapter?.setBarTimes(list.map((c) => c.time))
);

/* ── Replay playback engine ─────────────────────────────────────────── */
const pickTime = ref<number | null>(null);
const replayVlX = ref<number | null>(null);
const replayTag = ref<{ y: number; text: string } | null>(null);
let replayTimer: ReturnType<typeof setInterval> | null = null;
let holdTimer: ReturnType<typeof setInterval> | null = null;
let holdTimeout: ReturnType<typeof setTimeout> | null = null;
let pickingMove: ((ev: MouseEvent) => void) | null = null;

let replayRefillPending = false;
/** Window edge a background forward prefetch was already started for (one
 *  attempt per edge, so a failing fetch cannot re-fire on every tick). */
let replayPrefetchFor: number | null = null;
/** Start the next forward chunk this many candles before the window edge,
 *  leaving time for the ~1-2s provider round trip to finish first. */
const REPLAY_PREFETCH_CANDLES = 120;

/** Replay playback is bounded by the history loaded around the cut: a
 *  timeframe/symbol switch in replay fetches only a window around the
 *  boundary, so stepping used to park at that window's ends — forward
 *  playback never reached the live market and backward never loaded older
 *  candles. Whenever the boundary reaches such an edge, pull the next chunk
 *  from the store (forward: the following candles toward "now"; backward:
 *  older history) and continue from where it stopped. */
function refillForward(): void {
  if (replayRefillPending) return;
  replayRefillPending = true;
  void market
    .extendReplayForward()
    .then((extended) => {
      if (!extended) {
        // No candles ahead (live edge / market closed / fetch failed):
        // park playback on the newest available candle, never spin.
        replay.playing = false;
        return;
      }
      replayStep(1);
    })
    .finally(() => {
      replayRefillPending = false;
    });
}

/** Fetch the next forward chunk while playback is still inside the current
 *  window, so reaching its edge does not stall on the provider round trip
 *  (measured ~1s per 1500-candle OANDA request). The boundary is untouched:
 *  the chunk merges behind the replay cutoff and playback keeps stepping. */
function prefetchForward(): void {
  if (replayRefillPending || replay.dataEnd === null) return;
  if (replayPrefetchFor === replay.dataEnd) return;
  replayPrefetchFor = replay.dataEnd;
  replayRefillPending = true;
  void market.extendReplayForward().finally(() => {
    replayRefillPending = false;
  });
}

function refillBackward(): void {
  if (replayRefillPending || market.isLoading || market.isLoadingMore || !market.hasMore) return;
  replayRefillPending = true;
  void market
    .loadMore()
    .then((loaded) => {
      if (loaded) replayStep(-1);
    })
    .finally(() => {
      replayRefillPending = false;
    });
}

/** Advance the replay boundary to the next / previous candle. */
function replayStep(dir: 1 | -1): void {
  const arr = props.candles;
  if (!arr.length || replay.cutoff === null) return;
  if (dir === 1) {
    const next = arr.find((c) => c.time > replay.cutoff!);
    // Never step across a data discontinuity: after a TF/symbol switch in
    // replay the loaded history ENDS at the boundary — the next candle in
    // the full array is a live-stream candle from after the fetch window,
    // and revealing it would draw one huge candle across the gap. Extend
    // the window instead, then continue from where playback stopped.
    if (replay.dataEnd !== null && (!next || next.time > replay.dataEnd)) {
      refillForward();
      return;
    }
    if (!next) {
      replay.playing = false; // reached the live edge
      return;
    }
    // Refill before the edge, not at it: the chunk then lands while the
    // remaining candles play out and the forward step never freezes.
    const barSec =
      (TIMEFRAME_SECONDS as Record<string, number>)[market.timeframe] ?? 60;
    if (replay.dataEnd !== null && replay.dataEnd - replay.cutoff! <= REPLAY_PREFETCH_CANDLES * barSec) {
      prefetchForward();
    }
    replay.stepTo(next.time);
  } else {
    let prev = null as null | (typeof arr)[number];
    for (const c of arr) {
      if (c.time < replay.cutoff!) prev = c;
      else break;
    }
    if (prev) replay.stepTo(prev.time);
    else refillBackward();
  }
}

function togglePlay(): void {
  if (replay.picking) {
    if (pickTime.value !== null) replay.startAt(pickTime.value);
    replay.playing = true;
    return;
  }
  replay.playing = !replay.playing;
}

/** Hold-to-repeat stepping (forward / backward buttons): one step on press,
 *  then the repeat starts after a short hold at the SELECTED speed
 *  (1x = 1 candle/sec … 10x = 10 candles/sec). */
function holdStep(dir: 1 | -1): void {
  stopHold();
  replayStep(dir);
  holdTimeout = setTimeout(() => {
    holdTimer = setInterval(() => replayStep(dir), 1000 / replay.speed);
  }, 350);
}
function stopHold(): void {
  if (holdTimeout) {
    clearTimeout(holdTimeout);
    holdTimeout = null;
  }
  if (holdTimer) {
    clearInterval(holdTimer);
    holdTimer = null;
  }
}

/** While picking, the replay line follows the mouse across the chart. */
/** Mouse x → time via the VISIBLE LOGICAL RANGE (deterministic — immune to
 *  the bar-grid calibration glitches that could produce times far outside
 *  the data during layout transitions). */
function replayTimeAt(clientX: number): number | null {
  if (!adapter || !containerRef.value || !displayCandles.value.length) return null;
  const r = containerRef.value.getBoundingClientRect();
  const lr = adapter.getLogicalRange();
  if (!lr || lr.to <= lr.from) return null;
  const chartW = containerRef.value.clientWidth - axisRightW.value;
  const frac = Math.min(Math.max((clientX - r.left) / chartW, 0), 1);
  const idx = Math.round(lr.from + frac * (lr.to - lr.from));
  const clamped = Math.min(Math.max(idx, 0), displayCandles.value.length - 1);
  return displayCandles.value[clamped]!.time;
}

function onPickingMove(ev: MouseEvent): void {
  const t = replayTimeAt(ev.clientX);
  if (t === null) return;
  pickTime.value = t;
  recalcRects();
}

function stopPickingListeners(): void {
  if (pickingMove) {
    // CAPTURE phase on the pane root (common ancestor of the LWC container
    // AND the drawing/demo hit layers): LWC's canvas stops propagation on
    // mouse moves and the hit layers are siblings of the chart container,
    // so a listener on the container itself would freeze while the cursor
    // is over any drawing — capture on the ancestor always fires.
    const root = (document.querySelector(".chart-pane") ?? containerRef.value) as HTMLElement;
    root.removeEventListener("mousemove", pickingMove, { capture: true });
  }
  pickingMove = null;
}

watch(
  () => replay.picking,
  (picking) => {
    stopPickingListeners();
    if (picking && containerRef.value && displayCandles.value.length) {
      // Start the line at ~60% of the visible chart
      const w = containerRef.value.clientWidth - axisRightW.value;
      const lr = adapter?.getLogicalRange();
      let idx: number;
      if (lr && lr.to > lr.from) {
        idx = Math.round(lr.from + 0.6 * (lr.to - lr.from));
      } else {
        idx = displayCandles.value.length - 1;
      }
      idx = Math.min(Math.max(idx, 0), displayCandles.value.length - 1);
      pickTime.value = displayCandles.value[idx]!.time;
      pickingMove = onPickingMove;
      const pickRoot = (document.querySelector(".chart-pane") ?? containerRef.value) as HTMLElement;
      pickRoot.addEventListener("mousemove", pickingMove, { capture: true });
      recalcRects();
    }
  }
);

watch(
  () => [replay.playing, replay.speed, replay.active, replay.picking] as const,
  () => {
    if (replayTimer) {
      clearInterval(replayTimer);
      replayTimer = null;
    }
    if (!replay.active) replayPrefetchFor = null; // new session, new edges
    if (replay.active && replay.playing && !replay.picking) {
      replayTimer = setInterval(() => replayStep(1), 1000 / replay.speed);
    }
  }
);

/** Keep the replay candle at the right edge with free space: on cut, while
 *  playing, and on exit. Double nextTick defers past the displayCandles
 *  watcher's setData so the viewport survives it. */
function focusReplayEdge(): void {
  nextTick(() => nextTick(() => adapter?.focusLast()));
}
watch(
  () => replay.cutoff,
  (cutoff, prev) => {
    // While replaying forward, the chart stays still as candles fill the
    // free space; it only follows once the newest candle reaches the right
    // edge — panning by the current view WIDTH (no dependence on the
    // adapter's capped data length).
    if (!replay.active || cutoff === null || prev === null) return;
    // Demo positions track the price AT the replay boundary. Forward steps
    // process the whole revealed candle — its WICK can fill pending limits
    // and hit TP/SL, not just the close.
    // Stepping backward past a trade's entry deletes the whole trade —
    // BEFORE pricing, so a doomed position never books a phantom exit.
    if (cutoff < prev) demo.deleteBeyond(cutoff, market.instrument);
    const lastShown = displayCandles.value[displayCandles.value.length - 1];
    if (lastShown && cutoff > prev) demo.processReplayCandle(lastShown, market.instrument);
    else if (lastShown) demo.processReplayPrice(lastShown.close, market.instrument);
    if (cutoff <= prev) return;
    const idx = displayCandles.value.length - 1;
    const r = adapter?.getLogicalRange();
    const ad = adapter;
    if (!r || !ad) return;
    if (idx > r.to - 3) {
      const width = r.to - r.from;
      ad.setLogicalRange({ from: idx - width + 15, to: idx + 15 });
    }
  }
);
watch(
  () => replay.active,
  (active) => {
    // Freeze the price scale and hide the series' live-price label while
    // replaying — the replay price tag takes its place on the scale. This
    // is what keeps backward/play from moving the chart.
    adapter?.setPriceAutoScale(!active);
    adapter?.setLastValueVisible(!active);
    if (!active) {
      // A session that ends mid-gesture must not leave the scale thawed for
      // the next one.
      replayScaleThawed = false;
      if (replayScaleFreezeTimer !== null) {
        clearTimeout(replayScaleFreezeTimer);
        replayScaleFreezeTimer = null;
      }
      // Exiting replay reloads the live chart: while replaying, live candles
      // kept appending at "now" while the view showed the cut — the array
      // held two regions with a huge time gap, which rendered as one giant
      // candle once the full range was revealed.
      focusReplayEdge(); // smooth return to the live edge on exit
    }
  }
);

/** Replay freezes the price scale so candles never move on their own while
 *  stepping. That freeze is hostile DURING a user pan/zoom: re-fitting the
 *  frozen range from the visible-range callback lands a frame AFTER the
 *  candles were already painted, so on weak/no-GPU laptops (and at pinch
 *  zoom) the candles visibly jump up and down under the drag. Hand the scale
 *  back to Lightweight Charts' own autoscale for the length of the gesture —
 *  it fits inside the same paint, perfectly in sync with the candles — then
 *  freeze again at whatever range it settled on. */
function beginReplayScaleGesture(): void {
  if (!replay.active || !adapter) return;
  // A range the user dragged on the price axis is theirs: panning/zooming
  // must not hand the scale back to autoscale (that snapped their Y position
  // away). No refit runs during a manual range, so there is no shake either.
  if (adapter.hasManualPriceScale()) return;
  replayScaleThawed = true;
  adapter.setPriceAutoScale(true);
}

function scheduleReplayScaleFreeze(delay: number): void {
  if (replayScaleFreezeTimer !== null) clearTimeout(replayScaleFreezeTimer);
  replayScaleFreezeTimer = window.setTimeout(() => {
    replayScaleFreezeTimer = null;
    if (!replayScaleThawed || pointerHeld) return; // the pointerup decides
    replayScaleThawed = false;
    if (replay.active) adapter?.setPriceAutoScale(false);
  }, delay);
}

function endReplayScaleGesture(): void {
  if (replayScaleThawed) scheduleReplayScaleFreeze(60);
}

/** Vertical body drag in replay. LWC pans only TIME when the chart body is
 *  dragged with a mouse, so on the frozen replay scale a vertical drag did
 *  nothing — the chart felt locked in Y. Shifting the price range by the
 *  pointer's vertical delta makes the body drag move the chart in Y exactly
 *  like the price axis does, and the shifted range becomes the user's range
 *  (so no refit snaps it back). */
let replayVDrag: { lastY: number; paneH: number } | null = null;

function onReplayVDragMove(e: PointerEvent): void {
  if (!replayVDrag) return;
  const dy = e.clientY - replayVDrag.lastY;
  if (dy === 0) return;
  replayVDrag.lastY = e.clientY;
  // The range is user-chosen from here on: no autoscale, and the pointerup
  // must not re-freeze/anchor it.
  replayScaleThawed = false;
  adapter?.panPriceByPixels(dy, replayVDrag.paneH);
}

function endReplayVDrag(): void {
  if (!replayVDrag) return;
  replayVDrag = null;
  window.removeEventListener("pointermove", onReplayVDragMove);
}

/** Exit replay: fetch the live window WHILE the replay view is still
 *  frozen, then reveal it — exiting directly would first show the gapped
 *  intermediate array (deep-past candles + live tail) as one huge jump. */
async function onReplayExit(): Promise<void> {
  await market.loadHistory(true);
  replay.exit();
  focusReplayEdge();
}
watch(
  () => market.timeframe,
  () => {
    // A timeframe switch re-enables autoScale (fresh-mount branch of
    // setData) — re-freeze it while replay is still active, and pin the
    // replay edge back to the right with free space.
    if (replay.active) {
      adapter?.setPriceAutoScale(false);
      if (replay.cutoff !== null) focusReplayEdge();
    }
  }
);

/** `img` values are URLs (flag, vendored logo, generated coin SVG) and must
 *  render as <img>; only true emoji fall back to text. Mixing the two in one
 *  "icon" bucket printed a generated coin's data-URI as a giant label. */
function flagFor(currency: string): { type: "img" | "emoji"; value: string } {
  const flag = currencyFlagUrl(currency);
  if (flag) return { type: "img", value: flag };
  const icon = commodityIcon(currency);
  if (icon) return { type: "emoji", value: icon };
  // Unmapped crypto (a freshly added catalog symbol): generated coin mark
  const coin = generatedCoinIcon(currency);
  if (coin) return { type: "img", value: coin };
  return { type: "emoji", value: "◈" };
}

/* ── Atomic multi-series commit ────────────────────────────────────────
 * The main candle series and the MA/RSI overlays MUST update in ONE
 * callback. Updating them separately (main now, overlays nextTick) leaves
 * a window where the time scale contains overlay bars the candlestick
 * series has no data for — LWC's renderer then hits a null bar and dies
 * with "Value is null", blanking the whole chart until reload. */

function maRsiPointsFor(candles: Candle[]) {
  const closes = candles.map((c) => c.close);
  const toPoints = (vals: (number | null)[]) => {
    const pts: { time: number; value: number }[] = [];
    for (let i = 0; i < candles.length; i++) {
      const v = vals[i];
      if (v == null || !Number.isFinite(v)) continue;
      pts.push({ time: candles[i]!.time, value: v });
    }
    return pts;
  };
  return {
    mas: indicators.maCurrentList().map((m) => ({
      id: `ma-${m.id}`,
      color: m.color,
      visible: m.visible,
      points: toPoints(m.kind === "sma" ? computeSma(closes, m.length) : computeEma(closes, m.length)),
    })),
    rsi: toPoints(computeRsi(closes, indicators.rsiLength)),
  };
}

/** Main candles + overlays committed together — never a gap.
 *  Any internal LWC throw is caught → chart rebuild (see recovery block). */
function commitChartData(candles: Candle[], freshMount = false): void {
  safeCommit(() => commitChartDataInner(candles, freshMount));
}

function commitChartDataInner(candles: Candle[], freshMount = false): void {
  if (!adapter) return;
  const safe = sanitizeCandles(candles);
  if (!safe.length) {
    // Empty commit = symbol/timeframe switch clears the store first. The
    // series AND overlays must clear TOGETHER (atomically), or the old
    // timeframe's viewport position survives and the new data loads off
    // the live edge (blank space at the right).
    adapter.setData([]);
    for (const m of indicators.maCurrentList()) adapter.setMaData(`ma-${m.id}`, []);
    if (indicators.rsiAdded) adapter.setRsiData([]);
    for (const id of pine.currentAdded()) {
      const entry = pineRuntimes.get(id);
      if (!entry) continue;
      entry.vm.reset();
      for (const plotId of entry.plotIds) adapter.setPineData(plotId, []);
    }
    return;
  }
  const pts = maRsiPointsFor(safe);
  adapter.setData(safe);
  // The store keeps the FULL series while replay hides everything after the
  // cut; hand the adapter those times so drawings anchored in the hidden
  // future project on real bar spacing instead of a uniform extrapolation.
  adapter.setBarTimes(props.candles.map((c) => c.time));
  for (const m of pts.mas) {
    adapter.setMaStyle(m.id, m.color);
    adapter.setMaVisible(m.id, m.visible);
    adapter.setMaData(m.id, m.points);
  }
  if (indicators.rsiAdded) adapter.setRsiData(pts.rsi);
  // Pine scripts ride the same atomic commit (incremental VMs recompute
  // only what the new history actually changed).
  rebuildAllPanes();
  // Full history commits are the only thing that extends the settle
  // window: the chart layout needs a few frames after a big setData, but
  // routine tail ticks must not keep the per-frame projection loop alive.
  loadSettleDeadline = performance.now() + 5000;
  if (freshMount && !replay.active) {
    // Fresh history after a refresh / symbol / timeframe switch: the MA/RSI
    // series just (re)entered the chart, and their pane recalcs can re-anchor
    // the viewport (reported as the live candle landing on the LEFT edge with
    // empty future space on the right). Re-assert the standard live-edge view
    // one frame later, after the library's own scheduled work settles — it is
    // the final word on where a fresh chart opens. (focusLast no-ops while
    // the chart is still empty.)
    //
    // A chart-tab switch instead restores the tab's saved viewport (see the
    // pendingView watcher) — leave the viewport to it.
    const tabViewPending = chartTabs.hasPendingView();
    requestAnimationFrame(() => {
      if (!adapter || tabViewPending) return;
      adapter.focusLast();
    });
  }
}

/** Live head update: last candle + matching overlay tail in one callback. */
function commitChartTail(lastCandle: Candle): void {
  safeCommit(() => commitChartTailInner(lastCandle));
}

function commitChartTailInner(lastCandle: Candle): void {
  if (!adapter) return;
  if (!isSaneCandle(lastCandle)) return;
  if (!adapter.updateCandle(lastCandle)) {
    // Engine diverged from the store (mid-bar correction / snapshot
    // resync) — the atomic full commit keeps the render loop consistent.
    commitChartDataInner(displayCandles.value);
    return;
  }
  const pts = maRsiPointsFor(displayCandles.value);
  for (const m of pts.mas) {
    if (m.points.length) adapter.updateMaLast(m.id, m.points[m.points.length - 1]!);
  }
  if (indicators.rsiAdded && pts.rsi.length) adapter.updateRsiLast(pts.rsi[pts.rsi.length - 1]!);
  // Pine tail: the incremental VM re-runs just the last bar per tick.
  pushPineData(false);
}

watch(
  displayCandles,
  (next, prev) => {
    if (!adapter) return;
    // Re-anchor the badge after any data change (scale may shift)
    nextTick(updateBadgePosition);
    if (!prev || prev.length === 0 || next.length === 0) {
      // Fresh history after a symbol/timeframe switch (or first load): the
      // price scale may carry a MANUALLY-dragged range from the previous
      // chart — a different symbol's candles then squash into a thin band
      // until the user drags the scale. Re-arm autoscale BEFORE setData so
      // the y-axis refits to the new symbol's own price range. Replay keeps
      // its frozen scale.
      adapter.setPriceAutoScale(!replay.active);
      commitChartData(next, true);
      return;
    }
    // Detect lazy-load prepend (older candles added to front)
    const isPrepend = next.length > prev.length && next[0]!.time < prev[0]!.time;
    if (isPrepend) {
      const prevRange = adapter.getLogicalRange();
      commitChartData(next);
      if (prevRange) {
        const added = next.length - prev.length;
        adapter.setLogicalRange({ from: prevRange.from + added, to: prevRange.to + added });
      }
      return;
    }
    if (next.length < prev.length - 5) {
      commitChartData(next);
      return;
    }
    // Removing candle(s) from the END (replay backward step): restore the
    // exact pre-shrink visible range so the chart stays perfectly still
    // (LWC would otherwise re-anchor the right edge and shift the view).
    const preShrinkRange = adapter.getLogicalRange();
    const prevLast = prev[prev.length - 1];
    const nextLast = next[next.length - 1];
    if (!nextLast || !prevLast) {
      commitChartData(next);
      restoreRange(preShrinkRange, prev.length - next.length);
      return;
    }
    // Single new candle appended at end (live) — tail update in one commit
    if (next.length === prev.length + 1 && next[next.length - 2]!.time === prevLast.time && nextLast.time > prevLast.time) {
      commitWhenStable(() => commitChartTail(nextLast));
      return;
    }
    if (next.length !== prev.length) {
      commitWhenStable(() => commitChartData(next));
      if (next.length < prev.length && preShrinkRange) {
        restoreRange(preShrinkRange, prev.length - next.length);
      }
      return;
    }
    if (prevLast.time === nextLast.time) {
      // Reconciliation can correct the JUST-CLOSED bar (position len-2).
      // series.update() only touches the last bar, so an older-bar change
      // must go through setData (which preserves the viewport).
      const pp = prev[prev.length - 2];
      const np = next[next.length - 2];
      const olderChanged =
        pp &&
        np &&
        (np.time !== pp.time ||
          np.open !== pp.open ||
          np.high !== pp.high ||
          np.low !== pp.low ||
          np.close !== pp.close);
      if (olderChanged) {
        commitWhenStable(() => commitChartData(next));
      } else {
        commitWhenStable(() => commitChartTail(nextLast));
      }
    } else {
      commitWhenStable(() => commitChartData(next));
    }
  },
  { deep: false }
);

/* Chart-tab restore: the tab store swaps the singleton series, then asks the
   chart to put its saved logical range back once the new data has committed.
   Deferred two ticks + a frame so the displayCandles commit (and LWC's own
   post-setData layout pass) has finished — otherwise setData would overwrite
   the range we apply. */
watch(
  () => chartTabs.pendingView,
  (req) => {
    if (!req) return;
    void nextTick(() =>
      nextTick(() => {
        requestAnimationFrame(() => {
          if (chartTabs.pendingView?.token !== req.token) return;
          const ad = adapter;
          if (!ad) {
            chartTabs.clearPendingView(req.token);
            return;
          }
          const width = Math.max(5, req.to - req.from);
          const last = Math.max(0, displayCandles.value.length - 1);
          const from = Math.min(Math.max(0, req.from), last);
          ad.setLogicalRange({ from, to: from + width });
          // setInstrument re-arms autoscale; a replay tab keeps its frozen
          // scale (and the replay price tag owns the axis).
          if (replay.active) ad.setPriceAutoScale(false);
          chartTabs.clearPendingView(req.token);
        });
      })
    );
  }
);

watch(
  () => themeStore.theme,
  (t) => {
    adapter?.setTheme(t === "dark");
    // setTheme resets axis/crosshair colors to the theme — re-apply the
    // user's customized colors on top (only non-null ones; defaults keep
    // following the theme).
    applyChartStyle();
  }
);

watch(
  () => props.instrument,
  (inst) => {
    if (inst) adapter?.setInstrument(inst);
  }
);

watch(
  () => drawingsStore.activeTool,
  (tool) => {
    rectMenu.value = null;
    closePalette();
    linePaletteOpen.value = false;
    polyPaletteOpen.value = false;
    // Switching away from a drawing tool aborts any in-progress drawing
    cancelDraw();
    // Switching tools aborts a PENDING measure; a finished one stays until
    // the next chart press or drawing
    if (tool !== "measure" && measure.value && !measure.value.done) {
      measure.value = null;
      stopMeasureFollow();
      recalcRects();
    }
  }
);

let visibleCb: ((range: { from: number; to: number } | null) => void) | null = null;
let dataCb: (() => void) | null = null;
let visibilityRecalcCb: (() => void) | null = null;
let lazyThrottled = false;
let interactionEl: HTMLElement | null = null;
let interactCb: ((e: Event) => void) | null = null;
/** Wheel-forwarding over drawing overlays (see onOverlayWheel). */
let overlayWheelEl: HTMLElement | null = null;
let overlayWheelCb: ((e: WheelEvent) => void) | null = null;
/** Per-frame overlay re-projection (see recalcFrame). */
let recalcRaf = 0;
let recalcDeadline = 0;
/** True while recalcRectsNow runs from INSIDE a chart-owned paint pass (see
 *  reprojectBeforePaint). Requesting another paint there would restart the
 *  pass we are already in — the freshly projected pixels are painted by the
 *  same frame. */
let projectingInsidePaint = false;
/** Dedupe the paint-time projection: the overlay (drawings) and chrome
 *  (handles/labels) primitives are both drawn in one chart render pass. */
let paintProjectionPending = false;
/** While inside this window, recalcFrame keeps polling until all stored
 *  drawings have projected (chart layout after load may lag a few frames). */
let loadSettleDeadline = 0;
let pointerHeld = false;
/** Replay only: the frozen price scale is temporarily handed back to
 *  autoscale while the user pans/zooms (see beginReplayScaleGesture). */
let replayScaleThawed = false;
let replayScaleFreezeTimer: number | null = null;
let pointerDownEl: HTMLElement | null = null;
let pointerDownCb: ((e: PointerEvent) => void) | null = null;
let pointerUpCb: (() => void) | null = null;
let chartMouseDownEl: HTMLElement | null = null;
let chartMouseDownCb: ((e: MouseEvent) => void) | null = null;
let tapDownEl: HTMLElement | null = null;
let tapDownCb: ((e: MouseEvent) => void) | null = null;
let tapUpCb: ((e: MouseEvent) => void) | null = null;
let chartDblClickEl: HTMLElement | null = null;
let chartDblClickCb: ((e: MouseEvent) => void) | null = null;
let paneCtxEl: HTMLElement | null = null;
let paneCtxCb: ((e: MouseEvent) => void) | null = null;
let escCb: ((e: KeyboardEvent) => void) | null = null;
let magnetKeyCb: ((e: KeyboardEvent) => void) | null = null;
let magnetBlurCb: (() => void) | null = null;
let shiftKeyCb: ((e: KeyboardEvent) => void) | null = null;
let shiftBlurCb: (() => void) | null = null;
let undoKeyCb: ((e: KeyboardEvent) => void) | null = null;
let invertKeyCb: ((e: KeyboardEvent) => void) | null = null;
/** Ctrl+I price-scale inversion (TradingView parity), per chart. */
const scaleInverted = ref(false);
let magnetAnyMoveCb: ((e: PointerEvent) => void) | null = null;
let xhairMoveEl: HTMLElement | null = null;
let xhairMoveCb: ((e: MouseEvent) => void) | null = null;
let xhairLeaveCb: (() => void) | null = null;
let crosshairModeStop: (() => void) | null = null;
/** Pending crosshair rAF handle (coalesced pointermove updates). */
let xhairRaf = 0;
let windowLostCb: (() => void) | null = null;
let touchHoldDownEl: HTMLElement | null = null;
let touchHoldDownCb: ((e: PointerEvent) => void) | null = null;
let touchHoldMoveCb: ((e: PointerEvent) => void) | null = null;
let touchHoldUpCb: ((e: PointerEvent) => void) | null = null;
// addEventListener requires EventListener, not a specific MouseEvent handler
type AnyListener = EventListener;
const countdown = ref("");
const marketClosed = ref(false);
/** Countdown tag width — matches the native price label geometry
 *  (width = price text + padding; left-aligned with the price axis). */
const tagW = ref(0);

/* Axis tag: the timer, styled identical to LWC's native price label and
   stacked flush directly beneath it. */
const tagVisible = ref(false);
const timerTop = ref(0);
const smallTagH = ref(19); // base (1×) label height
let countdownTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Market-hours gate (DST-aware, per instrument) — shared with the demo
 * store so the countdown, order buttons and notes all agree. Forex runs
 * Sunday 5pm NY → Friday 5pm NY; metals additionally break 5–6pm NY daily.
 */
function isForexClosed(): boolean {
  return demo.isClosed(market.instrument);
}

/**
 * Positions the timer label flush under LWC's native live-price label:
 * same size, same blue background — they read as one stacked unit.
 */

/** Restore the visible range after candles were removed from the end.
 *  LWC re-anchors the window by right-offset (shifting it ~1 bar per
 *  removed candle) and normalizes set ranges, so measure the actual drift
 *  and correct it. */
function restoreRange(pre: { from: number; to: number } | null, removed: number): void {
  const ad = adapter;
  if (!pre || !ad) return;
  const apply = (from: number, to: number) => ad.setLogicalRange({ from, to });
  const drifted = ad.getLogicalRange();
  if (!drifted) return;
  const dFrom = pre.from - drifted.from;
  const dTo = pre.to - drifted.to;
  if (Math.abs(dFrom) < 0.1 && Math.abs(dTo) < 0.1) return;
  apply(drifted.from + dFrom, drifted.to + dTo);
  // LWC may re-normalize once — verify and correct again if needed
  const check = ad.getLogicalRange();
  if (check && (Math.abs(pre.from - check.from) > 0.1 || Math.abs(pre.to - check.to) > 0.1)) {
    apply(check.from + (pre.from - check.from), check.to + (pre.to - check.to));
  }
}

function updateBadgePosition(): void {
  // During replay the real-time price is in the hidden future — hide the tag
  if (replay.active) {
    tagVisible.value = false;
    return;
  }
  const last = displayCandles.value[displayCandles.value.length - 1];
  if (!last || !adapter || !containerRef.value) {
    tagVisible.value = false;
    return;
  }
  const y = adapter.getPriceY(last.close);
  if (y === null) {
    tagVisible.value = false; // price scrolled out of view
    return;
  }

  smallTagH.value = adapter.getPriceLabelHeight(); // matches native label

  // Match the native live-price label: its width follows the price text
  // (text + ~8px side padding) and it is LEFT-aligned inside the price
  // axis — so the tag uses the same width and the same left offset
  // (axis width − tag width). Longer countdown texts on large timeframes
  // ("2d 04:33:12") widen the tag leftward instead of overflowing.
  const priceText = last.close.toFixed(instrumentPrecision(market.instrument));
  const nativeW = adapter.getPriceLabelWidth(priceText) + 16;
  const textW = adapter.getPriceLabelWidth(countdown.value || "0") + 12; // tag padding 6px×2
  tagW.value = Math.max(nativeW, textW);

  const timeAxis = 26;
  const paneH = containerRef.value.clientHeight - timeAxis;
  // Native label is centered on price Y → its bottom edge is at y + h/2
  timerTop.value = Math.min(Math.max(y + smallTagH.value / 2, 4), paneH - smallTagH.value);
  tagVisible.value = true;
}

function updateCountdown() {
  marketClosed.value = isForexClosed();
  updateBadgePosition();
  // Track the demo bottom panel height (the replay panel floats above it)
  const db = document.querySelector(".demo-bottom");
  if (db) demoBottomH.value = db.getBoundingClientRect().height;

  // Real-time countdown makes no sense while replaying the past
  if (replay.active) {
    countdown.value = "";
    return;
  }

  if (marketClosed.value) {
    countdown.value = "CLOSED";
    return;
  }
  const tf = market.timeframe;
  const sec = TIMEFRAME_SECONDS[tf as keyof typeof TIMEFRAME_SECONDS] ?? 5;
  const now = Date.now();
  const DAY = 86400000;
  // Next boundary on the candle grid the PROVIDER actually uses. OANDA
  // aligns the large timeframes to 5pm-New-York sessions; Binance is
  // UTC-aligned (Monday weeks, calendar months). Using the wrong convention
  // counts down to a moment where no candle ever opens (e.g. a Binance 4h
  // showing 1:37 instead of 0:37 — exactly one hour of NY-offset drift).
  // Dukascopy is UTC-aligned like Binance (its history is built on UTC buckets),
  // and so is cTrader (trendbars are UTC-epoch based like Binance's klines).
  const isUtcAligned =
    providerOf(market.instrument) === "binance" ||
    providerOf(market.instrument) === "dukascopy" ||
    providerOf(market.instrument) === "ctrader";
  let next: number;
  if (isUtcAligned) {
    if (sec === 2592000) {
      // Next calendar month, 00:00 UTC
      const d = new Date(now);
      next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    } else if (sec === 604800) {
      // Current week's Monday 00:00 UTC + 7d = the next Monday
      next = binanceBucketStart(now, sec) + sec * 1000;
    } else {
      // 4h / 1d / minute / second TFs: plain UTC multiples
      next = Math.floor(now / (sec * 1000)) * sec * 1000 + sec * 1000;
    }
  }
  else if (sec === 14400) next = oandaH4BucketStart(now + 4 * 3600000);
  else if (sec === 86400) {
    // session start of a later moment — step further while it lands back
    // in the CURRENT session (e.g. right after a candle opens)
    next = oandaDailyBucketStart(now + 12 * 3600000);
    if (next <= now) next = oandaDailyBucketStart(now + 36 * 3600000);
  }
  else if (sec === 604800) next = oandaWeeklyBucketStart(oandaWeeklyBucketStart(now) + 7 * DAY + 1000);
  else if (sec === 2592000) next = oandaMonthlyBucketStart(oandaMonthlyBucketStart(now) + 32 * DAY);
  else next = Math.floor(now / (sec * 1000)) * sec * 1000 + sec * 1000;
  const rem = Math.max(0, next - now);

  const pad2 = (n: number) => String(n).padStart(2, "0");

  if (sec >= 604800) {
    // Weekly / monthly candles → Dd HH:MM:SS
    const total = Math.floor(rem / 1000);
    const dd = Math.floor(total / 86400);
    const hh = Math.floor((total % 86400) / 3600);
    const mm = Math.floor((total % 3600) / 60);
    const ss = total % 60;
    countdown.value = `${dd}d ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  } else if (sec >= 7200) {
    // 2h / 4h / daily candles → HH:MM:SS
    const total = Math.floor(rem / 1000);
    const hh = Math.floor(total / 3600);
    const mm = Math.floor((total % 3600) / 60);
    const ss = total % 60;
    countdown.value = `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  } else if (sec >= 60) {
    // Minute/hour candles → MM:SS
    const s = Math.floor(rem / 1000);
    countdown.value = `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
  } else {
    // Second-based candles → seconds with "s" suffix (e.g. "4s")
    countdown.value = `${Math.max(0, Math.ceil(rem / 1000))}s`;
  }
}

/* ── Rectangle drawing ─────────────────────────────────────────────── */

interface RectPixel {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
  color: string;
  opacity: number;
  filled: boolean;
  selected: boolean;
}

const rectPixels = ref<RectPixel[]>([]);
/** rectPixels minus the live preview — the interaction layer hit-tests only
 *  real (stored) rectangles. */
const hitRects = computed(() => rectPixels.value.filter((r) => r.id !== "__preview"));
const drawingState = ref<{ time1: number; price1: number; time2: number; price2: number } | null>(null);
const shiftHeld = ref(false);
/** The trendline endpoint handle currently being dragged (for Shift-snapping). */
const lineResize = ref<{ id: string; which: 1 | 2 } | null>(null);
/** Measure tool (TradingView-style): two clicks — start, end. Ephemeral:
 *  never persisted, disappears on the third chart press / new drawing. */
const measure = ref<{ t1: number; p1: number; t2: number; p2: number; done: boolean } | null>(null);
const measureView = ref<{
  left: number; top: number; width: number; height: number;
  dir: "up" | "down"; row1: string; row2: string;
  labelLeft: number; labelTop: number;
} | null>(null);
let measureFollow: ((ev: MouseEvent) => void) | null = null;
function stopMeasureFollow(): void {
  if (measureFollow) {
    window.removeEventListener("pointermove", measureFollow);
    measureFollow = null;
  }
}
function startMeasureFollow(): void {
  stopMeasureFollow();
  // High-report-rate mice fire far more pointermove events than frames —
  // coalesce to one projection per frame or the preview stutters.
  let pendingEv: MouseEvent | null = null;
  let raf = 0;
  const move = (ev: MouseEvent) => {
    pendingEv = ev;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const ev2 = pendingEv;
      pendingEv = null;
      if (!ev2 || !measure.value || measure.value.done || !adapter || !containerRef.value) return;
      const r = containerRef.value.getBoundingClientRect();
      const t = adapter.xToTime(ev2.clientX - r.left);
      const p = adapter.yToPrice(ev2.clientY - r.top);
      if (t !== null && p !== null) {
        measure.value.t2 = t;
        measure.value.p2 = p;
        recalcRects();
      }
    });
  };
  window.addEventListener("pointermove", move);
  measureFollow = move;
}
const drawingPreview = ref<RectPixel | null>(null);
const selectedRect = ref<DrawingRect | null>(null);
/** Hovered rect id — drives the edge highlight + body tint (TradingView
 *  hover affordance). Cleared on leave; never blocks the chart. */
const hoverRectId = ref<string | null>(null);
function onRectHover(id: string | null): void {
  hoverRectId.value = id;
}
const editPanelPos = ref<{ x: number; y: number } | null>(null);
const editPanelEl = ref<HTMLElement | null>(null);
const editMenuEl = ref<HTMLElement | null>(null);
/** TradingView-style right-click menu: { id, x, y } relative to the chart pane. */
const rectMenu = ref<{ id: string; x: number; y: number } | null>(null);
/** Which color palette popup is open (edit panel / context menu / none). */
const paletteOpen = ref<null | "panel" | "menu">(null);
/* Rendered floating-panel size fallback (the real box is measured once
   mounted; keep these close to the measured 365×40 so the very first paint
   of a freshly opened panel lands within a few px of its final spot). */
const PANEL_W = 366;
const PANEL_H = 40;

/** Keeps a floating panel fully inside the chart pane, both axes. */
function clampToPane(x: number, y: number, el: HTMLElement | null): { x: number; y: number } {
  const pane = containerRef.value;
  if (!pane) return { x, y };
  const w = el?.offsetWidth || PANEL_W;
  const h = el?.offsetHeight || PANEL_H;
  return {
    x: Math.min(Math.max(4, x), Math.max(4, pane.clientWidth - w - 6)),
    y: Math.min(Math.max(4, y), Math.max(4, pane.clientHeight - h - 6)),
  };
}

function togglePalette(which: "panel" | "menu"): void {
  paletteOpen.value = paletteOpen.value === which ? null : which;
}
function closePalette(): void {
  paletteOpen.value = null;
}
/** Style of the rectangle currently opened in the context menu. */
const menuRectColor = computed(() => {
  const m = rectMenu.value;
  if (!m) return "#2962ff";
  return drawingsStore.getFor(market.instrument).find((r) => r.id === m.id)?.color ?? "#2962ff";
});
const menuRectOpacity = computed(() => {
  const m = rectMenu.value;
  if (!m) return 0.3;
  return drawingsStore.getFor(market.instrument).find((r) => r.id === m.id)?.opacity ?? 0.3;
});
const menuRectFilled = computed(() => {
  const m = rectMenu.value;
  if (!m) return true;
  return drawingsStore.getFor(market.instrument).find((r) => r.id === m.id)?.filled !== false;
});
const renderTick = ref(0);

/* ── Trendline drawing (mirrors rectangle logic) ────────────────────── */

interface TrendPixel {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
  dash: DashStyle;
  selected: boolean;
}
/** SVG stroke-dasharray per dash style ("solid" renders un-dashed). */
const DASH_ARRAY: Record<DashStyle, string> = { solid: "", dashed: "9 6", dotted: "2 6" };
const DASH_STYLES: DashStyle[] = ["solid", "dashed", "dotted"];

const trendPixels = ref<TrendPixel[]>([]);
/** trendPixels minus the live preview — the interaction layer hit-tests only
 *  real (stored) trendlines. */
const hitTrends = computed(() => trendPixels.value.filter((t) => t.id !== "__preview"));
const selectedLine = ref<DrawingTrend | null>(null);
const linePanelPos = ref<{ x: number; y: number } | null>(null);
const linePanelEl = ref<HTMLElement | null>(null);
const linePaletteOpen = ref(false);
const drawingToolActive = computed(() => drawingsStore.activeTool !== "cursor");

/* ── Magnet mode ──────────────────────────────────────────────────────
   Latched by the toolbar magnet button; holding Ctrl temporarily forces
   snapping (TradingView-style modifier hold). The store owns the effective
   state so the toolbar highlight and the snapping crosshair stay in sync. */
const magnetActive = computed(() => drawingsStore.magnetActive);
/** Snapping crosshair: when a drawing tool + magnet are active the native
 *  crosshair hides and this one draws stuck to the snapped candle level. */
const snapXhair = ref<{ x: number; y: number; priceText: string; timeText: string } | null>(null);
/** Shift-angle-snapping a trendline (drawing or endpoint resize): the
 *  crosshair h/v lines ride the line's snapped free end (TradingView-style)
 *  instead of the raw cursor. */
const shiftSnapping = computed(
  () =>
    shiftHeld.value &&
    ((!!drawingState.value && drawingsStore.activeTool === "trendline") || !!lineResize.value)
);

/** Half-size of the empty band around the OS cursor in default mode — the
 *  crosshair lines stop short of the pointer so the cross stays visible. */
const XHAIR_GAP = 12;

/** True while the pointer is over a chart surface — the container (canvases
 *  + axes) OR the drawing/demo hit layers (hovering a drawing keeps the
 *  crosshair, TradingView-style). Floating UI islands over the pane (edit
 *  panels, menus, legend, settings, demo panel, header) sit OUTSIDE the
 *  allow-list in onXhairMove, so this flag kills the crosshair there —
 *  its body-level lines would otherwise paint over their controls. */
const pointerInChart = ref(false);

/* Touch crosshair gate — on phones the overlay crosshair must only show
 * while the finger is pressed AND held (TradingView-style long-press),
 * never while panning, and it must vanish on release. `touchXhairLive` is
 * true for the whole gesture (any finger on the chart surface);
 * `touchXhairHold` flips on once a hold timer fires without pan-scale
 * movement. Mice bypass this entirely — hover shows the crosshair as
 * before. Drawing tools bypass it too: their strokes start at pointerdown
 * and are not pans. */
const touchXhairLive = ref(false);
const touchXhairHold = ref(false);
let touchHoldTimer: ReturnType<typeof setTimeout> | null = null;
let touchHoldStart: { x: number; y: number } | null = null;
let touchLast: { x: number; y: number } | null = null;
let touchPointers = 0;

/** Crosshair state for the current pointer: magnet mode sticks it to the
 *  nearest candle high/low; while Shift-snapping a trendline it sits on the
 *  line's snapped second endpoint; in default mode it tracks the raw cursor
 *  with a gap so the OS cross cursor stays clearly visible on top. Hoisted
 *  to setup scope so both the chart pointermove listener and the trendline
 *  preview move handler drive it. */
const computeSnapXhair = (clientX: number, clientY: number): void => {
  if (!adapter || !containerRef.value) {
    snapXhair.value = null;
    return;
  }
  // Picking the replay cut: the amber line is the pointer's echo — the
  // crosshair (v/h lines + price/time tags) would only clutter it. The
  // crosshair comes back the moment the cut is made.
  if (replay.active && replay.picking) {
    snapXhair.value = null;
    return;
  }
  if (shiftSnapping.value) {
    const lr = lineResize.value;
    const d = drawingState.value;
    let time: number | null = null;
    let price: number | null = null;
    if (d) {
      time = d.time2;
      price = d.price2;
    } else if (lr) {
      const line = drawingsStore.getLinesFor(market.instrument).find((l) => l.id === lr.id);
      if (line) {
        time = lr.which === 1 ? line.time1 : line.time2;
        price = lr.which === 1 ? line.price1 : line.price2;
      }
    }
    if (time !== null && price !== null) {
      const x = adapter.timeToX(time);
      const y = adapter.getPriceY(price);
      snapXhair.value = x !== null && y !== null
        ? { x, y, priceText: fmtPrice(price, instrumentPrecision(market.instrument)), timeText: fmtAxisTime(time) }
        : null;
    } else {
      snapXhair.value = null;
    }
    return;
  }
  // Touch gate: while fingers are on the chart the crosshair only draws
  // once the press has qualified as a hold — never during a pan.
  // Presses on drawing overlays (select click, move/resize drag) do NOT hide
  // it: all chart surfaces are allow-listed, so the lines track continuously
  // through the gesture (TradingView-style) instead of blinking off on every
  // select click.
  if (
    !pointerInChart.value ||
    vpDragActive.value ||
    (touchXhairLive.value && !touchXhairHold.value && !drawingToolActive.value)
  ) {
    snapXhair.value = null;
    return;
  }
  const r = containerRef.value.getBoundingClientRect();
  const fake = { clientX, clientY, button: 0, buttons: 0 } as MouseEvent;
  if (!isInChartArea(fake)) {
    snapXhair.value = null;
    return;
  }
  const t = adapter.xToTime(clientX - r.left);
  const p = adapter.yToPrice(clientY - r.top);
  if (t === null || p === null) {
    snapXhair.value = null;
    return;
  }
  if (drawingToolActive.value && magnetActive.value) {
    const s = snapToCandle(t, p, true);
    const x = s ? adapter.timeToX(s.time) : null;
    const y = s ? adapter.getPriceY(s.price) : null;
    snapXhair.value = x !== null && y !== null && s
      ? { x, y, priceText: fmtPrice(s.price, instrumentPrecision(market.instrument)), timeText: fmtAxisTime(s.time) }
      : null;
    return;
  }
  snapXhair.value = {
    x: clientX - r.left,
    y: clientY - r.top,
    priceText: fmtPrice(p, instrumentPrecision(market.instrument)),
    timeText: fmtAxisTime(t),
  };
};

/** True when the cursor's blue time tag is covering this x — the vline's
 *  own tag hides so the same time is never shown twice side by side. */
function vlineTagDup(x: number): boolean {
  const cx = snapXhair.value?.x;
  return cx !== undefined && Math.abs(cx - x) < 40;
}

// When the magnet turns ON mid-drawing (e.g. Ctrl pressed while the cursor
// is stationary), re-snap every in-progress anchor immediately — otherwise
// the crosshair sticks but the half-drawn shape stays at its raw position
// until the next mouse move. When it turns OFF, the pre-snap positions are
// restored and the raw cursor position is replayed through the active move
// handlers, so the shape returns to the cursor exactly.
let lastPtrClient: { clientX: number; clientY: number } | null = null;
let preSnap: {
  drawingObj: object | null;
  drawing: { time1: number; price1: number; time2: number; price2: number } | null;
  polyObj: object | null;
  polyCursor: { time: number; price: number } | null;
  posObj: object | null;
  pos: { time1: number; entry: number } | null;
} | null = null;
watch(magnetActive, (on) => {
  if (on) {
    preSnap = null;
    if (!adapter) return;
    if (drawingState.value) {
      const d = drawingState.value;
      preSnap = { drawingObj: d, drawing: { ...d }, polyObj: null, polyCursor: null, posObj: null, pos: null };
      // Mutate in place — the OFF branch restores via object identity
      if (drawingsStore.activeTool === "trendline") {
        // The trendline's first anchor stays exactly where it was clicked;
        // only the free second end snaps to the candle.
        const s2 = snapToCandle(d.time2, d.price2, true);
        d.time2 = s2.time;
        d.price2 = s2.price;
      } else {
        const s1 = snapToCandle(d.time1, d.price1, true);
        const s2 = snapToCandle(d.time2, d.price2, true);
        d.time1 = s1.time;
        d.price1 = s1.price;
        d.time2 = s2.time;
        d.price2 = s2.price;
      }
    } else if (polyState.value) {
      preSnap = { drawingObj: null, drawing: null, polyObj: polyState.value, polyCursor: polyState.value.cursor ? { ...polyState.value.cursor } : null, posObj: null, pos: null };
      // Placed vertices stay as clicked; the moving cursor snaps.
      const cur = polyState.value.cursor;
      if (cur) {
        const s = snapToCandle(cur.time, cur.price, true);
        polyState.value.cursor = { time: s.time, price: s.price };
      }
    } else if (posState.value) {
      preSnap = { drawingObj: null, drawing: null, polyObj: null, polyCursor: null, posObj: posState.value, pos: { ...posState.value } };
      const s = snapToCandle(posState.value.time1, posState.value.entry, true);
      posState.value.time1 = s.time;
      posState.value.entry = s.price;
      if (posCursor.value) {
        const cs = snapToCandle(posCursor.value.time, posCursor.value.price, true);
        posCursor.value = { time: cs.time, price: cs.price };
      }
    }
    // Resize handles snap per-move — replay the last cursor position so a
    // stationary resize re-applies the snap the instant Ctrl is pressed.
    replayPointerAt(lastPtrClient);
    recalcRects();
    return;
  }
  // ── Magnet OFF ──
  if (preSnap) {
    // Restore only if it's still the same in-progress drawing session
    if (preSnap.drawingObj && drawingState.value === preSnap.drawingObj && preSnap.drawing) {
      drawingState.value = { ...preSnap.drawing };
    }
    if (preSnap.polyObj && polyState.value === preSnap.polyObj && preSnap.polyCursor) {
      polyState.value.cursor = { ...preSnap.polyCursor };
    }
    if (preSnap.posObj && posState.value === preSnap.posObj && preSnap.pos) {
      posState.value = { ...preSnap.pos };
    }
    preSnap = null;
  }
  // Replay the raw cursor position so cursor-driven corners/levels return
  // to exactly where the pointer is.
  replayPointerAt(lastPtrClient);
  // Keep the crosshair on screen: re-project it at the same spot in cursor
  // mode. Clearing it here left the v/h lines (and their axis tags) blank
  // until the next mouse move — which is exactly what happened when Ctrl was
  // released after Ctrl+Z / Ctrl+Y (the magnet watcher runs on every release).
  if (lastPtrClient) computeSnapXhair(lastPtrClient.clientX, lastPtrClient.clientY);
  else snapXhair.value = null;
  recalcRects();
});

/** Replays the last pointer position through every active move handler
 *  (drawing preview, resize handles) so a magnet toggle applies instantly
 *  even when the cursor is stationary. */
function replayPointerAt(p: { clientX: number; clientY: number } | null): void {
  if (!p) return;
  window.dispatchEvent(new PointerEvent("pointermove", {
    bubbles: true, cancelable: true,
    clientX: p.clientX, clientY: p.clientY,
    pointerId: 1, pointerType: "mouse", isPrimary: true, button: -1, buttons: 1,
  }));
}
// While a shape tool is active the chart must not pan under the finger —
// touch drawing starts from pointerdown, and LWC's own touch handlers would
// otherwise treat the same gesture as a pan and swallow the drawing.
watch(drawingToolActive, (on) => adapter?.setDrawingMode(on));

/* ── Polyline drawing (multi-click; double-click finishes) ──────────── */

interface PolyPixel {
  id: string;
  /** projected vertices; `src` is the index in the stored points array */
  pts: { x: number; y: number; src: number }[];
  color: string;
  width: number;
  dash: DashStyle;
  /** SVG points for the arrowhead triangle on the last corner (or null) */
  arrowTri: string | null;
  selected: boolean;
}

const polyPixels = ref<PolyPixel[]>([]);
const hitPolys = computed(() => polyPixels.value.filter((p) => p.id !== "__preview"));
const selectedPoly = ref<DrawingPoly | null>(null);
const polyPanelPos = ref<{ x: number; y: number } | null>(null);
const polyPanelEl = ref<HTMLElement | null>(null);
const polyPaletteOpen = ref(false);
/** In-progress polyline: confirmed vertices + the live cursor position. */
const polyState = ref<{ points: { time: number; price: number }[]; cursor: { time: number; price: number } | null } | null>(null);
let lastPolyClickAt: { x: number; y: number; at: number } | null = null;
let onPolyMoveRef: ((ev: MouseEvent) => void) | null = null;

/* ── Long / Short position (TradingView-style) ──────────────────────── */

interface PosLevel {
  y: number;
  /** 1R line index (1-based) — undefined for entry/tp/sl */
  r?: number;
}
interface PositionPixel {
  id: string;
  direction: "long" | "short";
  left: number;
  width: number;
  entryY: number;
  slY: number;
  tpY: number;
  /** profit box (entry ↔ TP) */
  profitTop: number;
  profitH: number;
  /** loss box (entry ↔ SL) */
  lossTop: number;
  lossH: number;
  rr: number;
  slPct: number;
  tpPct: number;
  /** |SL−entry| and |TP−entry| expressed in pips */
  slPips: number;
  tpPips: number;
  precision: number;
  /** 1R..NR reward lines when enabled */
  levels: PosLevel[];
  selected: boolean;
  /** live two-click preview (lighter styling) */
  preview: boolean;
}

const posPixels = ref<PositionPixel[]>([]);
const selectedPos = ref<DrawingPosition | null>(null);
const posPanelPos = ref<{ x: number; y: number } | null>(null);
const posPanelEl = ref<HTMLElement | null>(null);
/** Hidden until the panel's real size is measured — no wrong-spot flash. */
const posPanelReady = ref(false);
/** In-progress position: first click set (entry + left edge), the cursor
 *  supplies the SL price and right edge until the second click. */
const posState = ref<{ time1: number; entry: number } | null>(null);
const posCursor = ref<{ time: number; price: number } | null>(null);
let onPosMoveRef: ((ev: MouseEvent) => void) | null = null;

const fmtPrice = (v: number, precision: number) => v.toFixed(precision);

/* ── One-click lines: hline / hray / vline ──────────────────────────── */

interface SinglePixel {
  id: string;
  kind: SingleKind;
  /** hline/hray: pixel y of the price; vline: pixel x of the time */
  y: number;
  x: number;
  /** resize-corner position (hline/vline: middle of the line, hray: anchor) */
  hx: number;
  hy: number;
  /** source values for the axis tags */
  time: number;
  price: number;
  color: string;
  dash: DashStyle;
  width: number;
  selected: boolean;
}
const singlePixels = ref<SinglePixel[]>([]);
const singlePanelPos = ref<{ x: number; y: number } | null>(null);
const singlePanelEl = ref<HTMLElement | null>(null);
/** While the panel element isn't measured yet, keep it invisible so it never
 *  flashes at a wrong position; it then sticks to the line. */
const singlePanelReady = ref(false);

function getSingle(kind: SingleKind, id: string): SingleDrawing | null {
  return drawingsStore.getSingles(kind, market.instrument).find((i) => i.id === id) ?? null;
}

/**
 * Magnet mode: snap the cursor to the high/low of the nearest candle
 * (whichever is closer in pixels). When the magnet is active it ALWAYS
 * attracts — TradingView-style — so the anchor lands exactly on the level
 * no matter how far the cursor sits from it vertically. The candle is
 * chosen by time (the bar under the cursor).
 */
function snapToCandle(time: number, price: number, snap: boolean): { time: number; price: number } {
  if (!snap || !adapter || !displayCandles.value.length) return { time, price };
  const arr = displayCandles.value;
  let lo = 0;
  let hi = arr.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arr[mid]!.time < time) lo = mid;
    else hi = mid;
  }
  const c = Math.abs(arr[lo]!.time - time) <= Math.abs(arr[hi]!.time - time) ? arr[lo]! : arr[hi]!;
  const yP = adapter.getPriceY(price);
  const yH = adapter.getPriceY(c.high);
  const yL = adapter.getPriceY(c.low);
  if (yP === null || yH === null || yL === null) return { time, price };
  return { time: c.time, price: Math.abs(yP - yH) <= Math.abs(yP - yL) ? c.high : c.low };
}

/** Visitor-local time for drawing tags — same clock as the chart's own
 *  axis ticks (tickMarkFormatter uses local hours), so a vline tag, the
 *  cursor tag and the axis always agree. */
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtAxisTime(t: number): string {
  const d = new Date(t * 1000);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const date = `${p2(d.getDate())} ${MONTHS_SHORT[d.getMonth()]} ${d.getFullYear()}`;
  const sec = TIMEFRAME_SECONDS[market.timeframe as keyof typeof TIMEFRAME_SECONDS] ?? 60;
  if (sec >= 86400) return date;
  return `${date} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** Width of the price scale / height of the time scale (measured from the
 *  LWC canvases). Drawing overlays are clipped to the chart area so nothing
 *  can be drawn on the axes. */
const axisRightW = ref(0);
const axisBottomH = ref(0);
/** The chart container's viewport position — the axis tags render in a fixed
 *  body-level layer (immune to any stacking inside the chart), so every tag
 *  coordinate is the container box + the drawing-relative offset. Reading
 *  the CONTAINER (not the whole pane) keeps the tags anchored to the axes
 *  when the demo panel opens and shrinks the chart above them. */
const paneRect = ref({ left: 0, top: 0, right: 0, bottom: 0 });
const innerW = ref(0);
const innerH = ref(0);
function updatePaneRect(): void {
  const el = containerRef.value;
  const r = el?.getBoundingClientRect();
  if (!r) return;
  // Body-level tags are positioned from drawing x in CANVAS space. When a
  // slide crops/reveals a canvas of another width, the canvas origin differs
  // from the pane's left edge — shift the tag origin by the same delta.
  const dx = (el?.clientWidth ?? 0) - lastAppliedW;
  paneRect.value = { left: r.left + dx, top: r.top, right: r.right, bottom: r.bottom };
  innerW.value = window.innerWidth;
  innerH.value = window.innerHeight;
}
let axisRetry = 0;
function updateAxisSizes(): void {
  if (!adapter) return;
  // Exact sizes from the chart API — no DOM guessing (v5 panes made the
  // largest-canvas heuristic unreliable: it measured mid-layout values).
  const rightW = adapter.priceScaleWidth();
  const bottomH = adapter.timeScaleHeight();
  const changed = rightW !== axisRightW.value || bottomH !== axisBottomH.value;
  axisRightW.value = rightW;
  axisBottomH.value = bottomH;
  if (changed) requestAnimationFrame(updateAxisSizes);
}
/** True when the event is inside the drawable chart area (not on an axis,
 *  and not outside the pane — positions above/left of the chart used to
 *  pass the upper-bound-only check and leak the lines over the header). */
function isInChartArea(e: MouseEvent): boolean {
  const c = containerRef.value;
  if (!c) return false;
  const r = c.getBoundingClientRect();
  const lx = e.clientX - r.left;
  const ly = e.clientY - r.top;
  return (
    lx >= 0 &&
    ly >= 0 &&
    lx <= c.clientWidth - axisRightW.value &&
    ly <= c.clientHeight - axisBottomH.value
  );
}

/** Replace a pixel-array ref only when a value actually changed — keeps the
 *  array identity stable so Vue skips re-patching identical overlay frames
 *  (the projection runs every frame during pans/streams). */
function setPixels<T>(slot: Ref<T[]>, next: T[]): void {
  const cur = slot.value;
  if (cur && cur.length === next.length) {
    let same = true;
    for (let i = 0; i < next.length && same; i++) {
      const a = cur[i] as unknown as Record<string, unknown> | null;
      const b = next[i] as unknown as Record<string, unknown> | null;
      if (a === b) continue;
      if (!a || !b) {
        same = false;
        break;
      }
      for (const k in b) {
        if (a[k] !== b[k]) {
          same = false;
          break;
        }
      }
      if (same) {
        for (const k in a) {
          if (!(k in b)) {
            same = false;
            break;
          }
        }
      }
    }
    if (same) return;
  }
  slot.value = next;
}

/** Coalesced re-projection: every trigger funnels into ONE rAF, so multiple
 *  same-frame events (data change + range change + drag) cost a single
 *  projection pass and a single Vue overlay patch. */
let recalcRectRaf = 0;
/* ── Pine drawing-object overlay (boxes / labels / lines / tables) ────────
 * Projected from bar indexes + prices to pixels on every pan/zoom/data
 * change — the same trigger loop as the session boxes. */
interface PineBoxPx { key: string; left: number; width: number; top: number; height: number; bg: string; border: string; borderStyle: string }
interface PineLabelPx { key: string; x: number; y: number; text: string; color: string; bg: string; align: string; style: string }
interface PineLinePx { key: string; x1: number; y1: number; x2: number; y2: number; color: string; width: number; dash: string }
interface PineTableCellPx { text: string; color: string; bg: string; align: string }
interface PineTablePx { key: string; pos: string; rows: PineTableCellPx[][] }
const pineBoxPx = ref<PineBoxPx[]>([]);
const pineLabelPx = ref<PineLabelPx[]>([]);
const pineLinePx = ref<PineLinePx[]>([]);
const pineTablePx = ref<PineTablePx[]>([]);
let pineObjectsSig = "";

const pineNum = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

function recalcPineObjects(): void {
  const ad = adapter;
  if (!ad) return;
  const boxes: PineBoxPx[] = [];
  const labels: PineLabelPx[] = [];
  const lines: PineLinePx[] = [];
  const tables: PineTablePx[] = [];
  if (pineRuntimes.size > 0) {
    const c = displayCandles.value;
    const tfSec = (TIMEFRAME_SECONDS as Record<string, number>)[market.timeframe] ?? 60;
    for (const id of pine.currentAdded()) {
      const entry = pineRuntimes.get(id);
      if (!entry) continue;
      for (const obj of entry.vm.drawingObjects()) {
        const p = obj.props ?? {};
        const px = (v: unknown): number | null => {
          const n = pineNum(v);
          return Number.isFinite(n) ? n : null;
        };
        // bar-index → time → x; xloc.bar_time objects carry epoch-ms instead
        const xOf = (v: number | null, xloc: string): number | null => {
          if (v === null) return null;
          if (xloc === "bar_time") return ad.timeToX(v / 1000);
          const i = Math.round(v);
          if (i < 0) return null;
          const t = i < c.length ? c[i]!.time : c[c.length - 1]!.time + (i - (c.length - 1)) * tfSec * 1000;
          return ad.timeToX(t);
        };
        const yOf = (price: number): number | null => ad.getPriceY(price);
        if (obj.__kind === "box") {
          const xloc = String(p["xloc"] ?? "bar_index");
          const x1 = xOf(px(p["left"]), xloc); const x2 = xOf(px(p["right"]), xloc);
          const y1 = yOf(px(p["top"]) ?? NaN); const y2 = yOf(px(p["bottom"]) ?? NaN);
          if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
          boxes.push({
            key: `${id}-${obj.id}`,
            left: Math.min(x1, x2),
            width: Math.max(1, Math.abs(x2 - x1)),
            top: Math.min(y1, y2),
            height: Math.max(1, Math.abs(y2 - y1)),
            bg: String(p["bgcolor"] ?? "transparent"),
            border: String(p["border_color"] ?? "transparent"),
            borderStyle: String(p["border_style"] ?? "solid"),
          });
        } else if (obj.__kind === "label") {
          const xloc = String(p["xloc"] ?? "bar_index");
          const x = xOf(px(p["idx"]), xloc); const y = yOf(px(p["y"]) ?? NaN);
          if (x === null || y === null) continue;
          labels.push({
            key: `${id}-${obj.id}`,
            x, y,
            text: String(p["text"] ?? ""),
            color: String(p["textcolor"] ?? "var(--text)"),
            bg: String(p["color"] ?? "transparent"),
            align: String(p["textalign"] ?? "center"),
            style: String(p["style"] ?? "label_down"),
          });
        } else if (obj.__kind === "line") {
          const xloc = String(p["xloc"] ?? "bar_index");
          const extend = String(p["extend"] ?? "none");
          const x1 = xOf(px(p["x1"]), xloc); const x2 = xOf(px(p["x2"]), xloc);
          const y1 = yOf(px(p["y1"]) ?? NaN); const y2 = yOf(px(p["y2"]) ?? NaN);
          if (x1 === null || y1 === null || x2 === null || y2 === null) continue;
          // extend.both/left/right: stretch the segment beyond its endpoints
          // (the SVG layer clips it at the pane edges).
          let lx1 = x1; let ly1 = y1; let lx2 = x2; let ly2 = y2;
          if (extend !== "none") {
            const dx = x2 - x1;
            const dy = y2 - y1;
            const len = Math.max(1, Math.hypot(dx, dy));
            const t = 20000 / len;
            if (extend === "both") { lx1 = x1 - dx * t; ly1 = y1 - dy * t; lx2 = x2 + dx * t; ly2 = y2 + dy * t; }
            else if (extend === "left") { lx1 = x1 - dx * t; ly1 = y1 - dy * t; }
            else if (extend === "right") { lx2 = x2 + dx * t; ly2 = y2 + dy * t; }
          }
          const style = String(p["style"] ?? "solid");
          lines.push({
            key: `${id}-${obj.id}`,
            x1: lx1, y1: ly1, x2: lx2, y2: ly2,
            color: String(p["color"] ?? "#2196F3"),
            width: Math.max(1, pineNum(p["width"]) || 1),
            dash: style === "dashed" ? "6 4" : style === "dotted" ? "2 3" : "",
          });
        } else if (obj.__kind === "table") {
          const cells = (p["cells"] ?? {}) as Record<string, { text: string; color: string; bg: string; align: string }>;
          const keys = Object.keys(cells);
          if (keys.length === 0) continue;
          let maxRow = 0; let maxCol = 0;
          for (const k of keys) {
            const parts = k.split(":");
            const r = Number(parts[0]);
            const col = Number(parts[1]);
            if (Number.isFinite(r) && r > maxRow) maxRow = r;
            if (Number.isFinite(col) && col > maxCol) maxCol = col;
          }
          const rows: PineTableCellPx[][] = [];
          for (let r = 0; r <= maxRow; r++) {
            const row: PineTableCellPx[] = [];
            for (let col = 0; col <= maxCol; col++) {
              const cell = cells[`${r}:${col}`];
              row.push(cell ? { text: cell.text, color: cell.color, bg: cell.bg, align: cell.align || "center" } : { text: "", color: "inherit", bg: "transparent", align: "center" });
            }
            rows.push(row);
          }
          tables.push({ key: `${id}-${obj.id}`, pos: String(p["position"] ?? "top_right"), rows });
        }
      }
    }
  }
  const sig = JSON.stringify([boxes, labels, lines, tables]);
  if (sig !== pineObjectsSig) {
    pineObjectsSig = sig;
    pineBoxPx.value = boxes;
    pineLabelPx.value = labels;
    pineLinePx.value = lines;
    pineTablePx.value = tables;
  }
}

/* ── Chart-owned background layers ──────────────────────────────────────
 *  Sessions, the volume profile and pine drawing objects are no longer DOM
 *  nodes: they are painted on the chart's own canvas (the adapter's series
 *  primitive, below the candles). The geometry is untouched — everything
 *  here reads the SAME projected pixel arrays the template used to bind to,
 *  so the projection, the price scale, replay and demo mode behave exactly
 *  as before; only where the pixels land changed (no style recalcs, no
 *  per-node compositing while panning — the weak-GPU lag this removes). */

const cssColorCache = new Map<string, string>();
/** Resolves a theme token ("var(--text)") or any CSS colour to something a
 *  canvas context accepts. Pine scripts pass tokens straight through. */
function cssColor(v: string): string {
  const raw = (v ?? "").trim();
  if (!raw) return "transparent";
  const cached = cssColorCache.get(raw);
  if (cached !== undefined) return cached;
  let out = raw;
  const m = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/.exec(raw);
  if (m) {
    const el = containerRef.value;
    const got = el ? getComputedStyle(el).getPropertyValue(m[1]!).trim() : "";
    out = got || (m[2] ? m[2].trim() : "transparent");
  }
  cssColorCache.set(raw, out);
  return out;
}

let overlayFontFamily: string | null = null;
/** Same family the DOM text used (canvas has no CSS cascade). */
function overlayFont(): string {
  if (overlayFontFamily === null) {
    const el = containerRef.value;
    overlayFontFamily = (el ? getComputedStyle(el).fontFamily : "") || "system-ui, sans-serif";
  }
  return overlayFontFamily;
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

/** Dashed run matching the CSS repeating-linear-gradients the volume profile
 *  used (5px on, 4px off) — horizontal for VA lines, vertical for anchors. */
function dashedSpan(ctx: CanvasRenderingContext2D, x: number, y: number, len: number, vertical: boolean, color: string, thickness: number): void {
  const ON = 5;
  const OFF = 4;
  ctx.fillStyle = color;
  for (let d = 0; d < len; d += ON + OFF) {
    const seg = Math.min(ON, len - d);
    if (seg <= 0) break;
    if (vertical) ctx.fillRect(x, y + d, thickness, seg);
    else ctx.fillRect(x + d, y, seg, thickness);
  }
}

/** The adapter calls this inside the chart's own render pass. */
function paintBackgroundLayers(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const family = overlayFont();

  // ── Sessions (behind everything, as before) ──
  const sessions = sessionPixels.value;
  if (sessions.length) {
    for (const b of sessions) {
      if (!(b.width > 0) || !(b.height > 0)) continue;
      ctx.fillStyle = b.color + "26"; // same 15% tint the stylesheet produced
      ctx.fillRect(b.left, b.top, b.width, b.height);
    }
    ctx.save();
    ctx.font = "800 9.5px " + family;
    (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = "0.03em";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.shadowColor = "rgba(0, 0, 0, 0.25)";
    ctx.shadowBlur = 2;
    ctx.shadowOffsetY = 1;
    for (const b of sessions) {
      if (!b.showLabel) continue;
      ctx.fillStyle = b.color;
      ctx.fillText(b.name, b.left + 5, b.top + b.labelTop);
    }
    ctx.restore();
  }

  // ── Pine objects: lines, then boxes, then labels (tables stay DOM) ──
  for (const l of pineLinePx.value) {
    ctx.save();
    ctx.strokeStyle = cssColor(l.color);
    ctx.lineWidth = Math.max(0.5, l.width);
    if (l.dash) ctx.setLineDash(l.dash.split(" ").map((n) => Number(n) || 0));
    ctx.beginPath();
    ctx.moveTo(l.x1, l.y1);
    ctx.lineTo(l.x2, l.y2);
    ctx.stroke();
    ctx.restore();
  }
  for (const b of pineBoxPx.value) {
    if (!(b.width > 0) || !(b.height > 0)) continue;
    const bg = cssColor(b.bg);
    if (bg !== "transparent") {
      ctx.fillStyle = bg;
      ctx.fillRect(b.left, b.top, b.width, b.height);
    }
    const border = cssColor(b.border);
    if (border !== "transparent") {
      ctx.save();
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      if (b.borderStyle === "dashed") ctx.setLineDash([4, 3]);
      else if (b.borderStyle === "dotted") ctx.setLineDash([1, 2]);
      ctx.strokeRect(b.left + 0.5, b.top + 0.5, Math.max(0, b.width - 1), Math.max(0, b.height - 1));
      ctx.restore();
    }
  }
  for (const l of pineLabelPx.value) {
    ctx.save();
    ctx.font = "700 10px " + family;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    const lines = String(l.text ?? "").split("\n");
    let textW = 0;
    for (const ln of lines) textW = Math.max(textW, ctx.measureText(ln).width);
    const boxW = textW + 8; // 2px 4px padding
    const lineH = 12; // 10px font, normal line-height
    const boxH = lines.length * lineH + 4;
    let bx = l.x;
    let by = l.y - boxH; // label_down: the box sits above its anchor
    if (l.style === "label_up") by = l.y;
    else if (l.style === "label_left") { bx = l.x - boxW; by = l.y - boxH / 2; }
    else if (l.style === "label_right") { bx = l.x; by = l.y - boxH / 2; }
    const bg = cssColor(l.bg);
    if (bg !== "transparent") {
      ctx.fillStyle = bg;
      roundRectPath(ctx, bx, by, boxW, boxH, 3);
      ctx.fill();
    }
    ctx.fillStyle = cssColor(l.color);
    for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i]!, bx + 4, by + 2 + i * lineH);
    ctx.restore();
  }

  // ── Fixed Range Volume Profile ──
  if (!indicators.vpAdded || !indicators.vpVisible) return;
  const vp = vpPixels.value;
  if (!vp.bars.length && !vp.poc && !vp.anchors) return;
  for (const b of vp.bars) {
    if (!(b.width > 0) || !(b.height > 0)) continue;
    const grad = ctx.createLinearGradient(b.left, 0, b.left + b.width, 0);
    const stop = Math.max(0, Math.min(1, b.upPct / 100));
    const upC = cssColor(b.upColor);
    const downC = cssColor(b.downColor);
    grad.addColorStop(0, upC);
    grad.addColorStop(stop, upC);
    grad.addColorStop(stop, downC);
    grad.addColorStop(1, downC);
    ctx.globalAlpha = b.opacity;
    ctx.fillStyle = grad;
    ctx.fillRect(b.left, b.top, b.width, b.height);
  }
  ctx.globalAlpha = 1;
  if (vp.poc) {
    ctx.fillStyle = cssColor(indicators.vpPocColor);
    ctx.fillRect(vp.poc.left, vp.poc.top - 1, vp.poc.width, 2);
  }
  if (indicators.vpShowVaLines) {
    const vaColor = cssColor(indicators.vpVaColor);
    for (const ln of [vp.vah, vp.val]) {
      if (!ln) continue;
      dashedSpan(ctx, ln.left, ln.top, ln.width, false, vaColor, 1);
    }
  }
  if (vp.anchors) {
    const vaColor = cssColor(indicators.vpVaColor);
    dashedSpan(ctx, vp.anchors.start, 0, height, true, vaColor, 1);
    dashedSpan(ctx, vp.anchors.end, 0, height, true, vaColor, 1);
  }
  if (vp.pocLabel) {
    ctx.save();
    ctx.font = "700 10px " + family;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    const textW = ctx.measureText(vp.pocLabel.text).width;
    const boxW = textW + 12; // 1px 6px padding
    const boxH = 14;
    const bx = width - 6 - boxW;
    const by = vp.pocLabel.top - boxH / 2;
    ctx.fillStyle = cssColor(indicators.vpPocColor);
    roundRectPath(ctx, bx, by, boxW, boxH, 3);
    ctx.fill();
    ctx.fillStyle = cssColor(vp.pocLabel.ink);
    ctx.fillText(vp.pocLabel.text, bx + 6, by + 2);
    ctx.restore();
  }
}

/** CSS border dash pattern for the one-click lines (their 2/3px border was
 *  dashed by the stylesheet before this layer moved onto the canvas). */
const SINGLE_DASH: Record<DashStyle, number[]> = { solid: [], dashed: [6, 4], dotted: [2, 4] };

/** Drawing layers (rectangles, trendlines, polylines, long/short positions,
 *  one-click lines) painted in the chart's own pass, AFTER the background
 *  layers — the stacking order the DOM layers had. Still below the candles:
 *  the hit layer above them keeps every pointer interaction. */
function paintDrawingLayers(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  // ── Rectangles: fill at the stored opacity, border drawn inside the box ──
  for (const r of rectPixels.value) {
    if (!(r.width > 0) || !(r.height > 0)) continue;
    const color = cssColor(r.color);
    ctx.save();
    if (r.filled) {
      // Fill mode: the fill alone is the drawing — no outline at all.
      ctx.globalAlpha = r.opacity;
      ctx.fillStyle = color;
      ctx.fillRect(r.left, r.top, r.width, r.height);
      ctx.globalAlpha = 1;
    } else {
      // Border-only mode: the outline and nothing else. box-sizing:
      // border-box — the CSS border sat INSIDE width/height.
      const bw = r.selected ? 3 : 2.5;
      ctx.strokeStyle = color;
      ctx.lineWidth = bw;
      roundRectPath(ctx, r.left + bw / 2, r.top + bw / 2, Math.max(0, r.width - bw), Math.max(0, r.height - bw), 1);
      ctx.stroke();
    }
    if (r.selected) {
      // The old selection ring (box-shadow): 2px filled, 1px border-only.
      const ring = r.filled ? 2 : 1;
      ctx.strokeStyle = 'rgba(41, 98, 255, 0.5)';
      ctx.lineWidth = ring;
      ctx.strokeRect(r.left - ring / 2, r.top - ring / 2, r.width + ring, r.height + ring);
    }
    ctx.restore();
  }

  // ── Trendlines ──
  for (const t of trendPixels.value) {
    ctx.save();
    ctx.strokeStyle = cssColor(t.color);
    ctx.lineWidth = t.width + (t.selected ? 1 : 0);
    ctx.lineCap = 'round';
    const dash = DASH_ARRAY[t.dash];
    if (dash) ctx.setLineDash(dash.split(' ').map(Number));
    ctx.globalAlpha = t.id === '__preview' ? 0.8 : 1;
    ctx.beginPath();
    ctx.moveTo(t.x1, t.y1);
    ctx.lineTo(t.x2, t.y2);
    ctx.stroke();
    ctx.restore();
  }

  // ── Polylines (+ arrowhead on the last corner) ──
  for (const pl of polyPixels.value) {
    if (pl.pts.length < 2) continue;
    ctx.save();
    ctx.strokeStyle = cssColor(pl.color);
    ctx.lineWidth = pl.width + (pl.selected ? 1 : 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const dash = DASH_ARRAY[pl.dash];
    if (dash) ctx.setLineDash(dash.split(' ').map(Number));
    ctx.globalAlpha = pl.id === '__preview' ? 0.8 : 1;
    ctx.beginPath();
    ctx.moveTo(pl.pts[0]!.x, pl.pts[0]!.y);
    for (let i = 1; i < pl.pts.length; i++) ctx.lineTo(pl.pts[i]!.x, pl.pts[i]!.y);
    ctx.stroke();
    if (pl.arrowTri) {
      // "x,y x,y x,y" from buildPolyPixel → filled triangle.
      const tri = pl.arrowTri.split(' ').map((s) => s.split(',').map(Number));
      if (tri.length === 3) {
        ctx.fillStyle = cssColor(pl.color);
        ctx.beginPath();
        ctx.moveTo(tri[0]![0]!, tri[0]![1]!);
        ctx.lineTo(tri[1]![0]!, tri[1]![1]!);
        ctx.lineTo(tri[2]![0]!, tri[2]![1]!);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // ── Long / Short positions: profit + loss boxes, then 1R..NR lines ──
  for (const ps of posPixels.value) {
    ctx.save();
    ctx.globalAlpha = ps.preview ? 0.12 : 0.2;
    ctx.fillStyle = '#26a69a';
    ctx.fillRect(ps.left, ps.profitTop, ps.width, ps.profitH);
    ctx.fillStyle = '#ef5350';
    ctx.fillRect(ps.left, ps.lossTop, ps.width, ps.lossH);
    ctx.globalAlpha = 0.9;
    ctx.strokeStyle = '#26a69a';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    for (const l of ps.levels) {
      ctx.beginPath();
      ctx.moveTo(ps.left, l.y);
      ctx.lineTo(ps.left + ps.width, l.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  // ── One-click lines: hline / hray span from their anchor, vline is full height ──
  for (const s of singlePixels.value) {
    const t = s.selected ? 3 : 2;
    ctx.save();
    ctx.strokeStyle = cssColor(s.color);
    ctx.lineWidth = t;
    const dash = SINGLE_DASH[s.dash];
    if (dash.length) ctx.setLineDash(dash);
    ctx.beginPath();
    if (s.kind === 'vline') {
      ctx.moveTo(s.x + t / 2, 0);
      ctx.lineTo(s.x + t / 2, height);
    } else {
      ctx.moveTo(s.kind === 'hray' ? s.x : 0, s.y + t / 2);
      ctx.lineTo(width, s.y + t / 2);
    }
    ctx.stroke();
    ctx.restore();
  }
}

/* ── Selection chrome (handles + position badges) ─────────────────────
 *  Painted ABOVE the candles by a "normal"-order chart primitive, so the
 *  chrome lives on the chart's own canvas like the drawings do. The DOM
 *  keeps only the invisible grab targets (hit rects, handle hit boxes, the
 *  edit panels' real inputs) — their visible square/circle is now drawn here.
 *  Geometry mirrors the old CSS exactly: 8x8 white handle with a 1px
 *  #2962ff border offset -4px from its anchor, r=5 vertex dots, and the
 *  .pos-label badges (10px/700 text, 1px border, 4px radius, top = y - 9). */
const CHROME_HANDLE = 8;
const CHROME_LABEL_H = 18;

function paintHandle(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.save();
  ctx.fillStyle = "#fff";
  ctx.strokeStyle = "#2962ff";
  ctx.lineWidth = 1;
  roundRectPath(ctx, x + 0.5, y + 0.5, CHROME_HANDLE - 1, CHROME_HANDLE - 1, 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function paintVertex(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, 5, 0, Math.PI * 2);
  ctx.fillStyle = "#fff";
  ctx.fill();
  ctx.strokeStyle = "#2962ff";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

/** One .pos-label badge. cx is the anchor: the box centers on it, or starts
 *  there when left-aligned (the 1R..NR tags sit right of the box). */
function paintBadge(
  ctx: CanvasRenderingContext2D,
  o: { text: string; cx: number; top: number; left?: boolean; color: string; border: string; bg: string; padX: number; minW?: number }
): void {
  ctx.save();
  ctx.font = "700 10px " + overlayFont();
  const textW = ctx.measureText(o.text).width;
  const w = Math.max(o.minW ?? 0, Math.ceil(textW) + o.padX * 2 + 2);
  const x = o.left ? o.cx : o.cx - w / 2;
  ctx.fillStyle = o.bg;
  ctx.strokeStyle = o.border;
  ctx.lineWidth = 1;
  roundRectPath(ctx, x + 0.5, o.top + 0.5, w - 1, CHROME_LABEL_H - 1, 4);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = o.color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(o.text, x + w / 2, o.top + CHROME_LABEL_H / 2 + 0.5);
  ctx.restore();
}

function paintChromeLayers(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  // Same paint-time projection as the drawing layer: selection handles and
  // tags must sit on the freshly painted drawings, never a frame behind.
  reprojectBeforePaint();
  // Demo + replay are re-projected on every tick, so they are painted
  // OUTSIDE the drag-pan translate (which only covers stale drawing pixels).
  paintReplayLine(ctx, width, height);
  paintDemoLines(ctx, width, height);

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  if (panShiftVector) ctx.translate(panShiftVector.dx, panShiftVector.dy);

  // Same gate as the hit layer: while a drawing tool (or replay pick) is
  // active every handle is pointer-transparent, so nothing is painted.
  if (!drawingToolActive.value && !replay.picking) {
    // Rectangles: 4 corners + 4 edge midpoints (CSS offsets are -4 / right:-4)
    for (const r of rectPixels.value) {
      if (!r.selected) continue;
      const { left: x, top: y, width: w, height: h } = r;
      const cx = x + w / 2;
      const cy = y + h / 2;
      for (const [hx, hy] of [
        [x - 4, y - 4],
        [x + w - 4, y - 4],
        [x - 4, y + h - 4],
        [x + w - 4, y + h - 4],
        [cx - 4, y - 4],
        [cx - 4, y + h - 4],
        [x - 4, cy - 4],
        [x + w - 4, cy - 4],
      ] as const) {
        paintHandle(ctx, hx, hy);
      }
    }

    // Trendlines: an endpoint dot on each end
    for (const t of trendPixels.value) {
      if (!t.selected) continue;
      paintVertex(ctx, t.x1, t.y1);
      paintVertex(ctx, t.x2, t.y2);
    }

    // Polylines: a dot on every vertex
    for (const pl of polyPixels.value) {
      if (!pl.selected) continue;
      for (const q of pl.pts) paintVertex(ctx, q.x, q.y);
    }

    // Positions: a corner at both ends of the TP, entry and SL lines
    for (const ps of posPixels.value) {
      if (!ps.selected) continue;
      for (const y of [ps.tpY, ps.entryY, ps.slY]) {
        paintHandle(ctx, ps.left - 4, y - 4);
        paintHandle(ctx, ps.left + ps.width - 4, y - 4);
      }
    }

    // One-click lines: the single drag corner (hline/vline middle, hray anchor)
    for (const s of singlePixels.value) {
      if (!s.selected) continue;
      paintHandle(ctx, s.hx - 4, s.hy - 4);
    }
  }

  // ── Position badges: R:R on the entry line (always), TP/SL %+pips while
  //    selected, and the 1R..NR tags at the box's right edge ──
  const ink = posLabelColors.value;
  for (const ps of posPixels.value) {
    if (ps.id === "__pospreview") continue;
    const midX = ps.left + ps.width / 2;
    paintBadge(ctx, {
      text: ps.rr.toFixed(1),
      cx: midX,
      top: ps.entryY - 9,
      color: "#2962ff",
      border: "rgba(41, 98, 255, 0.5)",
      bg: ink.bg,
      padX: 5,
    });
    if (ps.selected) {
      // Narrow boxes move the stats INSIDE the box (below TP / above SL)
      const tpTop = ps.width >= 140 ? ps.tpY - 9 : ps.direction === "long" ? ps.tpY - 27 : ps.tpY + 9;
      paintBadge(ctx, {
        text: `TP ${ps.tpPct >= 0 ? "+" : ""}${ps.tpPct.toFixed(2)}% · ${ps.tpPips.toFixed(1)} pips`,
        cx: midX,
        top: tpTop,
        color: "#26a69a",
        border: "rgba(38, 166, 154, 0.5)",
        bg: ink.bg,
        padX: 5,
      });
      const slTop = ps.width >= 140 ? ps.slY - 9 : ps.direction === "long" ? ps.slY + 9 : ps.slY - 27;
      paintBadge(ctx, {
        text: `SL ${ps.slPct >= 0 ? "+" : ""}${ps.slPct.toFixed(2)}% · ${ps.slPips.toFixed(1)} pips`,
        cx: midX,
        top: slTop,
        color: "#ef5350",
        border: "rgba(239, 83, 80, 0.5)",
        bg: ink.bg,
        padX: 5,
      });
    }
    for (const l of ps.levels) {
      paintBadge(ctx, {
        text: String(l.r ?? ""),
        cx: ps.left + ps.width + 6,
        top: l.y - 9,
        left: true,
        color: "#26a69a",
        border: "rgba(38, 166, 154, 0.35)",
        bg: ink.bg,
        padX: 3,
        minW: 14,
      });
    }
  }

  ctx.restore();

  // Cursor crosshair last, and OUTSIDE the drag-pan translate: its geometry
  // is absolute pointer pixels, so shifting it would tear it off the cursor.
  paintCrosshairLines(ctx, width, height);
}

/** Crosshair lines, painted in the pane canvas — above candles, drawings and
 *  handles, the way the native crosshair floats over everything. Same ink
 *  and rhythm as the DOM overlay it replaces: 2px #758696 with a 4px on /
 *  4px off dash. In cursor mode the lines stop XHAIR_GAP short of the
 *  pointer so the OS cross stays clearly visible; magnet mode and Shift
 *  snapping draw them edge to edge (there the crosshair IS the anchor). */
function paintCrosshairLines(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const c = snapXhair.value;
  if (!c) return;
  const solid = shiftSnapping.value || (drawingToolActive.value && magnetActive.value);
  const gap = XHAIR_GAP;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  ctx.strokeStyle = "#758696";
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 4]);
  // Each segment keeps the 0-based dash phase so the pattern reads as one
  // continuous line across the gap.
  const vSeg = (y0: number, y1: number) => {
    if (y1 <= y0) return;
    ctx.lineDashOffset = -y0;
    ctx.beginPath();
    ctx.moveTo(c.x, y0);
    ctx.lineTo(c.x, y1);
    ctx.stroke();
  };
  const hSeg = (x0: number, x1: number) => {
    if (x1 <= x0) return;
    ctx.lineDashOffset = -x0;
    ctx.beginPath();
    ctx.moveTo(x0, c.y);
    ctx.lineTo(x1, c.y);
    ctx.stroke();
  };
  if (solid) {
    vSeg(0, height);
    hSeg(0, width);
  } else {
    vSeg(0, Math.max(0, c.y - gap));
    vSeg(c.y + gap, height);
    hSeg(0, Math.max(0, c.x - gap));
    hSeg(c.x + gap, width);
  }
  ctx.restore();
}

/** ── Candle countdown, painted on the price axis's own canvas ──────────
 *  TradingView glues the timer under the last-price label on the scale. It
 *  used to be a DOM badge stacked over the axis; it now rides the axis
 *  widget's top canvas, so it lives inside Lightweight Charts like the rest
 *  of the chrome — same geometry as before: left-aligned in the axis strip
 *  (x = 0), directly under the native last-value label (y = timerTop), the
 *  axis label's own height, and the wider of the native label and the
 *  countdown text. Only the left corners are rounded, the right edge stays
 *  flush with the pane. */
function paintCountdownTag(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const text = countdown.value;
  if (!tagVisible.value || !text) return;
  const h = smallTagH.value;
  const w = Math.min(tagW.value, width);
  if (!(w > 0) || !(h > 0)) return;
  // Axis views are collected from EVERY series, so the RSI/pine panes would
  // paint this badge on their own price axes too. Only the main pane is the
  // candle pane — its axis canvas is as tall as pane 0.
  const panes = adapter?.paneHeights() ?? [];
  if (panes.length > 1 && Math.abs(height - (panes[0] ?? 0)) > 2) return;
  const y = Math.min(Math.max(timerTop.value, 0), Math.max(0, height - h));
  ctx.save();
  ctx.fillStyle = cssColor("var(--accent)");
  // border-radius: 3px 0 0 3px — left corners only
  ctx.beginPath();
  ctx.moveTo(w, y);
  ctx.lineTo(3, y);
  ctx.arcTo(0, y, 0, y + 3, 3);
  ctx.lineTo(0, y + h - 3);
  ctx.arcTo(0, y + h, 3, y + h, 3);
  ctx.lineTo(w, y + h);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.font = "700 11px " + overlayFont();
  (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = "0.02em";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, w / 2, y + h / 2 + 0.5);
  ctx.restore();
}

/** The cursor's price tag on the price axis: same badge as the counter —
 *  18px tall, 11px/700 white on the accent blue, left corners rounded, right
 *  edge flush with the axis. Centered on the pointer's price, clamped into
 *  the axis so it never half-disappears. */
function paintCursorPriceTag(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const c = snapXhair.value;
  if (!c) return;
  const tagH = 18;
  ctx.save();
  ctx.font = "700 11px " + overlayFont();
  const w = Math.ceil(ctx.measureText(c.priceText).width) + 12; // 6px padding ×2
  if (!(w > 0)) {
    ctx.restore();
    return;
  }
  const y = Math.min(Math.max(c.y - tagH / 2, 0), Math.max(0, height - tagH));
  const x = Math.max(0, width - w);
  ctx.fillStyle = "#2962ff";
  ctx.beginPath();
  ctx.moveTo(x + w, y);
  ctx.lineTo(x + 3, y);
  ctx.arcTo(x, y, x, y + 3, 3);
  ctx.lineTo(x, y + tagH - 3);
  ctx.arcTo(x, y + tagH, x + 3, y + tagH, 3);
  ctx.lineTo(x + w, y + tagH);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(c.priceText, x + w / 2, y + tagH / 2 + 0.5);
  ctx.restore();
}

/** The cursor's time tag on the time axis: centered under the pointer,
 *  vertically centered in the axis strip, all four corners rounded. */
function paintTimeAxis(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const c = snapXhair.value;
  if (!c) return;
  const tagH = Math.min(18, height);
  ctx.save();
  ctx.font = "700 11px " + overlayFont();
  const w = Math.ceil(ctx.measureText(c.timeText).width) + 12;
  if (!(w > 0) || !(tagH > 0)) {
    ctx.restore();
    return;
  }
  const x = c.x - w / 2;
  const y = Math.max(0, (height - tagH) / 2);
  ctx.fillStyle = "#2962ff";
  roundRectPath(ctx, x, y, w, tagH, 3);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(c.timeText, x + w / 2, y + tagH / 2 + 0.5);
  ctx.restore();
}

/** Everything the price axis paints: the candle countdown badge, then the
 *  cursor's price tag (which must follow the pointer even when the countdown
 *  itself is hidden). */
function paintPriceAxis(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  paintCountdownTag(ctx, width, height);
  paintDemoPriceTags(ctx, width, height);
  paintCursorPriceTag(ctx, width, height);
}

/* ── Replay cut line ──────────────────────────────────────────────────
 *  The amber 1.5px line with its soft 8px halo and the little ▶ knob, at
 *  the time being picked. Same geometry and inks the DOM layer used. */
/** Veil over the "future" side of the cut, chosen from the chart's EFFECTIVE
 *  background — not the app theme. A chart can be dark-themed (dark ink,
 *  candles, axes) on a LIGHT background, and the dark veil then read as a
 *  black wall with a hard edge along the cut. On a light chart the future is
 *  faded towards grey/white; on a dark chart it is dimmed towards black. */
const REPLAY_VEIL_LIGHT: readonly [string, string] = ["rgba(132, 142, 162, 0.30)", "rgba(255, 255, 255, 0.38)"];
const REPLAY_VEIL_DARK: readonly [string, string] = ["rgba(6, 10, 22, 0.60)", "rgba(9, 14, 28, 0.34)"];

function paintReplayLine(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  // Project at PAINT time, like the drawings (reprojectBeforePaint): a pinch
  // zoom re-scales the bar grid, and a position computed a frame earlier left
  // the line drifting from the candles on touch devices.
  const replayT = replay.picking ? pickTime.value : replay.cutoff;
  const cx = replay.active && replayT !== null && adapter ? adapter.timeToX(replayT) : null;
  // The cut KEEPS the picked candle and hides everything after it, so the
  // boundary sits AFTER that candle's slot (half a bar right of its center).
  const x = cx === null ? null : cx + adapter!.barSpacing() / 2;
  if (!replay.active || !replay.picking || x === null) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  // Everything to the RIGHT of the line is the "future": shade it the way
  // TradingView does so the cut reads at a glance — history on the left stays
  // untouched, the part that replay will reveal is dimmed.
  if (x + 1 < width) {
    const veil = chartBgIsLight() ? REPLAY_VEIL_LIGHT : REPLAY_VEIL_DARK;
    ctx.fillStyle = veil[0];
    ctx.fillRect(x + 1, 0, width - x - 1, height);
    // Second, softer pass towards the chart background: the future's
    // candles and drawings lose a little more opacity (they read as
    // fading out, TradingView-style) without the band turning into a
    // flat slab of colour.
    ctx.fillStyle = veil[1];
    ctx.fillRect(x + 1, 0, width - x - 1, height);
  }
  // .replay-vl.picking — amber line inside an amber glow
  ctx.shadowColor = "rgba(245, 158, 11, 0.5)";
  ctx.shadowBlur = 8;
  ctx.fillStyle = "#f59e0b";
  ctx.fillRect(x, 0, 1.5, height);
  ctx.shadowBlur = 0;
  // .replay-vl-knob — panel pill with the accent ▶, centered on the line
  ctx.font = "700 8px " + overlayFont();
  const label = "▶";
  const w = Math.ceil(ctx.measureText(label).width) + 6; // 3px padding ×2
  const h = 12; // 8px line + 2px padding ×2
  const kx = x - w / 2;
  const ky = 6;
  ctx.fillStyle = cssColor("var(--bg-panel)");
  roundRectPath(ctx, kx + 0.5, ky + 0.5, Math.max(0, w - 1), h - 1, 4);
  ctx.fill();
  ctx.strokeStyle = cssColor("var(--accent)");
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = cssColor("var(--accent)");
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x, ky + h / 2 + 0.5);
  ctx.restore();
}

/* ── Demo trading layers ──────────────────────────────────────────────
 *  Entry/SL/TP level lines (1.5px, dashed for a pending entry) plus the
 *  left-edge labels the DOM drew: ENTRY <lot> lot / SL <lot> lot · -$risk /
 *  TP $reward · R:R <r>. Only the invisible 9px drag strips stay DOM. */
function paintDemoLines(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const lines = demoLines.value;
  if (!demo.active || !lines.length) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  for (const l of lines) {
    ctx.save();
    ctx.strokeStyle = cssColor(l.color);
    ctx.lineWidth = 1.5;
    if (l.dashed) ctx.setLineDash([6, 5]); // 6px on / 5px off, as in CSS
    ctx.beginPath();
    ctx.moveTo(0, l.y + 0.75);
    ctx.lineTo(width, l.y + 0.75);
    ctx.stroke();
    ctx.restore();
  }
  // Labels only for real positions/orders — the armed draft keeps its
  // readout in the toolbar.
  ctx.font = "700 10px " + overlayFont();
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (const l of lines) {
    if (l.id === "__draft") continue;
    const text =
      l.level === "entry"
        ? `ENTRY ${l.lot} lot`
        : l.level === "sl"
          ? `SL ${l.lot} lot · -${l.money}`
          : `TP ${l.money} · R:R ${l.rr}`;
    const w = Math.ceil(ctx.measureText(text).width) + 12; // 6px padding ×2
    const h = 15;
    const x = 2;
    const y = l.y - 10;
    ctx.fillStyle = cssColor(l.color);
    roundRectPath(ctx, x, y, w, h, 4);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.fillText(text, x + 6, y + h / 2 + 0.5);
  }
  ctx.restore();
}

/** Right-aligned badge on the price axis — the shape .demo-axis-tag and
 *  .replay-price-tag shared (11px/700 white, 6px padding, left corners
 *  rounded, right edge flush with the axis). */
function paintRightBadge(
  ctx: CanvasRenderingContext2D,
  axisWidth: number,
  top: number,
  text: string,
  bg: string,
  h = 18
): void {
  ctx.save();
  ctx.font = "700 11px " + overlayFont();
  const w = Math.ceil(ctx.measureText(text).width) + 12;
  if (!(w > 0)) {
    ctx.restore();
    return;
  }
  const x = Math.max(0, axisWidth - w);
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.moveTo(x + w, top);
  ctx.lineTo(x + 3, top);
  ctx.arcTo(x, top, x, top + 3, 3);
  ctx.lineTo(x, top + h - 3);
  ctx.arcTo(x, top + h, x + 3, top + h, 3);
  ctx.lineTo(x + w, top + h);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + w / 2, top + h / 2 + 0.5);
  ctx.restore();
}

/** Demo level prices on the price scale (hidden for levels scrolled out of
 *  the chart, like before) and the replay's live-price tag under the native
 *  label while the replay is running. */
function paintDemoPriceTags(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  if (demo.active) {
    const chartH = demoChartH.value;
    for (const l of demoLines.value) {
      if (l.y < 9 || l.y > chartH - 10) continue;
      paintRightBadge(ctx, width, l.y - 9, l.price.toFixed(prec.value), cssColor(l.color));
    }
  }
  const rt = replayTag.value;
  if (rt) paintRightBadge(ctx, width, rt.y, rt.text, "#26a69a");
}

/** One entry point for the adapter: clip to the pane, apply the drag-pan
 *  shift once, then paint the background layers and the drawings in the
 *  order they stacked in the DOM. */
function paintChartLayers(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  // Project the overlays HERE, in the chart's own paint pass, so every pixel
  // is computed against the exact price/time scale of THIS frame. The
  // visible-range callback only fires when the time range changes; wheel
  // zoom also re-fits the price autoscale on its own schedule, so a
  // projection taken outside the paint pass could land a frame behind and
  // drawings visibly shook against the candles during fast zoom (a price
  // scale drag stopped autoscale and "fixed" it).
  reprojectBeforePaint();
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  // Drag-pan fast path: slide the whole layer by the delta the DOM layers
  // were translated by (their pixels are intentionally stale mid-pan).
  if (panShiftVector) ctx.translate(panShiftVector.dx, panShiftVector.dy);
  paintBackgroundLayers(ctx, width, height);
  paintDrawingLayers(ctx, width, height);
  ctx.restore();
}

/** Repaint when the projected pixels change — including hide/show, which
 *  arrives as an empty array (no DOM node left to unmount). */
/* The crosshair is canvas pixels now: every pointer move needs a repaint. */
watch(snapXhair, () => adapter?.requestChromePaint());

/* Replay cut line, replay price tag and the demo level lines/tags are
   canvas pixels too — repaint whenever any of them moves. */
watch(
  [() => replay.active, () => replay.picking, () => demo.active, replayVlX, replayTag, demoLines, demoChartH],
  () => adapter?.requestChromePaint()
);

/* The countdown ticks every 200ms and its badge geometry follows the
   last price — every change needs its own repaint now that it is canvas
   pixels instead of a DOM node. */
watch([countdown, tagVisible, timerTop, tagW, smallTagH], () => adapter?.requestChromePaint());

watch([sessionPixels, vpPixels, pineBoxPx, pineLabelPx, pineLinePx, rectPixels, trendPixels, polyPixels, posPixels, singlePixels, posLabelColors], () => {
  adapter?.requestOverlayPaint();
  adapter?.requestChromePaint();
});

/**
 * Re-project the overlays immediately before a chart-owned paint pass.
 *
 * The drawings are painted as chart primitives, so their pixels must be
 * computed from the same scales that pass is using. Time-range changes do
 * re-project synchronously (see visibleCb), but the PRICE autoscale can
 * settle independently (most visibly during wheel zoom, where the visible
 * bars change every tick and each change re-fits the price range). A
 * projection made outside the paint pass could therefore be one frame
 * stale, so drawings shook vertically against the candles until the user
 * dragged the price scale (which disables autoscale). Projecting inside
 * the pass removes that race.
 *
 * The overlay and chrome primitives are drawn in the same render pass, so
 * the second call in a pass is a no-op (cleared on the microtask queue,
 * after the synchronous render finishes).
 */
function reprojectBeforePaint(): void {
  if (projectingInsidePaint || paintProjectionPending) return;
  paintProjectionPending = true;
  projectingInsidePaint = true;
  try {
    recalcRectsNow();
  } finally {
    projectingInsidePaint = false;
    queueMicrotask(() => {
      paintProjectionPending = false;
    });
  }
}

function recalcRects(): void {
  if (recalcRectRaf) return;
  recalcRectRaf = requestAnimationFrame(() => {
    recalcRectRaf = 0;
    if (!adapter) return;
    recalcRectsNow();
  });
}
function recalcRectsNow(): void {
  // Any explicit re-projection supersedes the drag-pan shift — drop it so
  // the freshly painted pixels aren't displaced by a stale translate.
  clearPanShift();
  recalcPineObjects();
  if (!adapter) {
    setPixels(rectPixels, []);
    measureView.value = null;
    return;
  }
  const rects = drawingsStore.getFor(market.instrument);
  const out: RectPixel[] = [];

  // Measure tool: project the box and build its stat rows
  const mv = measure.value;
  if (mv) {
    const mx1 = adapter.timeToX(mv.t1);
    const my1 = adapter.getPriceY(mv.p1);
    const mx2 = adapter.timeToX(mv.t2);
    const my2 = adapter.getPriceY(mv.p2);
    if (mx1 !== null && my1 !== null && mx2 !== null && my2 !== null) {
      const up = mv.p2 >= mv.p1;
      const w = Math.abs(mx2 - mx1);
      const h = Math.abs(my2 - my1);
      const pct = ((mv.p2 - mv.p1) / mv.p1) * 100;
      const diff = Math.abs(mv.p2 - mv.p1);
      // MT5-style pip value per instrument class (see instrumentPipUnit):
      // forex 0.0001 (0.01 JPY), gold 0.1, silver 0.01, crypto/indices 1.
      const valStr = `${(diff / instrumentPipUnit(market.instrument)).toFixed(instrumentPipUnit(market.instrument) < 1 ? 1 : 0)} pips`;
      const totalSec = Math.abs(mv.t2 - mv.t1);
      const dd = Math.floor(totalSec / 86400);
      const hh = Math.floor((totalSec % 86400) / 3600);
      const mm = Math.floor((totalSec % 3600) / 60);
      const ss = Math.floor(totalSec % 60);
      const durStr =
        [dd ? `${dd}d` : "", hh ? `${hh}h` : "", mm ? `${mm}m` : "", !dd && ss ? `${ss}s` : ""]
          .filter(Boolean)
          .slice(0, 2)
          .join(" ") || "0s";
      const bars = Math.round(Math.abs(mv.t2 - mv.t1) / (TIMEFRAME_SECONDS[market.timeframe as keyof typeof TIMEFRAME_SECONDS] ?? 60));
      // Pending preview collapses to guide lines near the start point
      // (TradingView-style): a horizontal line at the start price when
      // moving sideways, a vertical line at the start time when moving
      // up/down — not a stubby rectangle.
      const thinH = !mv.done && h < 10;
      const thinV = !mv.done && w < 10 && !thinH;
      const mvNext = {
        left: thinV ? mx1 - 1 : Math.min(mx1, mx2),
        top: thinH ? my1 - 1 : Math.min(my1, my2),
        width: thinV ? 2 : Math.max(1, w),
        height: thinH ? 2 : Math.max(1, h),
        dir: (up ? "up" : "down") as "up" | "down",
        row1: `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%  ·  ${valStr}`,
        row2: `${bars} bars · ${durStr}`,
        labelLeft: thinV ? mx1 : Math.min(mx1, mx2) + w / 2,
        labelTop: thinH ? my1 - 1 : up ? Math.min(my1, my2) : Math.min(my1, my2) + h,
      };
      // Identity-stable assignment: identical frames skip the Vue patch
      const curMv = measureView.value;
      if (
        !curMv ||
        curMv.left !== mvNext.left || curMv.top !== mvNext.top ||
        curMv.width !== mvNext.width || curMv.height !== mvNext.height ||
        curMv.dir !== mvNext.dir || curMv.row1 !== mvNext.row1 ||
        curMv.row2 !== mvNext.row2 || curMv.labelLeft !== mvNext.labelLeft ||
        curMv.labelTop !== mvNext.labelTop
      ) {
        measureView.value = mvNext;
      }
    } else {
      measureView.value = null;
    }
  } else {
    measureView.value = null;
  }

  // One bar of the CURRENT timeframe, in px, measured between two visible
  // bars (LWC's logicalToCoordinate is exact only inside the viewport). A
  // rectangle's anchors are candle buckets of the timeframe it was DRAWN on,
  // so on a coarser timeframe its time span can be a fraction of a single bar
  // — a 10-bar 1m rectangle is 0.8% of a 1D bar. Projection then collapsed it
  // to the 1px floor and painted a bordered sliver that read as a candle body
  // or a dot. Sub-bar rectangles are therefore snapped to the bar CELLS they
  // touch; wider ones keep their exact projection.
  let barWidthPx = 0;
  const gridRange = adapter.getLogicalRange();
  if (gridRange) {
    const iTo = Math.floor(gridRange.to);
    const xPrevBar = adapter.logicalToX(iTo - 1);
    const xThisBar = adapter.logicalToX(iTo);
    if (xPrevBar !== null && xThisBar !== null && xThisBar !== xPrevBar) {
      barWidthPx = Math.abs(xThisBar - xPrevBar);
    }
  }

  /** Rendered box for a rectangle: min/max of the projected corners, with a
   *  sub-bar time span widened to the bar cell(s) it touches and small
   *  minimums so a tiny rectangle never renders as a dot or a candle sliver.
   *  Only the RENDERED box is adjusted — stored anchors are never rewritten. */
  const MIN_RECT_H = 3;
  const MIN_RECT_W = 8;
  const project = (x1: number, y1: number, x2: number, y2: number) => {
    const xl = Math.min(x1, x2);
    const xr = Math.max(x1, x2);
    let left = xl;
    let width = Math.max(1, xr - xl);
    const step = barWidthPx;
    if (step > 0 && xr - xl < step) {
      // Sub-bar span (narrower than one candle). Keep the TRUE projected left
      // edge (pixel-smooth) and only enforce a one-bar minimum width so a
      // sub-bar rect still reads as a box, not a candle sliver. The previous
      // code recentred `left` onto whole bar CELLS via Math.round — that
      // quantised the drag: the rect froze while the pointer kept moving, then
      // teleported a full bar and the right edge shrank/grew (one-bar vs
      // two-bar rounding). Anchoring at the true left edge with a fixed width
      // floor keeps a pure move perfectly smooth; width only grows to its
      // minimum, never shrinks back.
      left = xl;
      width = Math.max(xr - xl, step, MIN_RECT_W);
    }
    return {
      left,
      top: Math.min(y1, y2),
      width,
      height: Math.max(MIN_RECT_H, Math.abs(y2 - y1)),
    };
  };

  for (const rect of rects) {
    const x1 = adapter.timeToX(rect.time1);
    const y1 = adapter.getPriceY(rect.price1);
    const x2 = adapter.timeToX(rect.time2);
    const y2 = adapter.getPriceY(rect.price2);
    if (x1 === null || y1 === null || x2 === null || y2 === null) continue;
    out.push({
      id: rect.id,
      ...project(x1, y1, x2, y2),
      color: rect.color,
      opacity: rect.opacity,
      filled: rect.filled !== false,
      selected: drawingsStore.selectedId === rect.id,
    });
  }

  // Drawing preview — matches the style new rectangles get on finalize
  // (the last-edited rectangle style), not a hardcoded look.
  if (drawingState.value && adapter && drawingsStore.activeTool === "rectangle") {
    const x1 = adapter.timeToX(drawingState.value.time1);
    const y1 = adapter.getPriceY(drawingState.value.price1);
    const x2 = adapter.timeToX(drawingState.value.time2);
    const y2 = adapter.getPriceY(drawingState.value.price2);
    if (x1 !== null && y1 !== null && x2 !== null && y2 !== null) {
      const st = drawingsStore.lastRectStyle;
      out.push({
        id: "__preview",
        ...project(x1, y1, x2, y2),
        color: st.color,
        opacity: st.opacity,
        filled: st.filled,
        selected: false,
      });
    }
  }

  setPixels(rectPixels, out);

  // Sessions indicator background boxes (same triggers as drawings)
  computeSessionBoxes();
  // Fixed Range Volume Profile (same triggers; window anchors → histogram)
  computeVpPixels();
  // Sessions + volume profile + pine objects are painted on the chart's own
  // canvas — hand the fresh pixels over (one request, after all three).
  // Inside a paint pass we ARE the paint: requesting one would restart it.
  if (!projectingInsidePaint) adapter.requestOverlayPaint();
  if (indicators.rsiAdded) refreshPaneHeights();

  // Trendlines: endpoints project directly (no min/max — a line keeps its
  // drawn direction; vertical lines with equal times are valid).
  const trendsOut: TrendPixel[] = [];
  for (const ln of drawingsStore.getLinesFor(market.instrument)) {
    const x1 = adapter.timeToX(ln.time1);
    const y1 = adapter.getPriceY(ln.price1);
    const x2 = adapter.timeToX(ln.time2);
    const y2 = adapter.getPriceY(ln.price2);
    if (x1 === null || y1 === null || x2 === null || y2 === null) continue;
    trendsOut.push({
      id: ln.id,
      x1,
      y1,
      x2,
      y2,
      color: ln.color,
      width: ln.width,
      dash: ln.dash,
      selected: drawingsStore.selectedLineId === ln.id,
    });
  }
  if (drawingState.value && adapter && drawingsStore.activeTool === "trendline") {
    const x1 = adapter.timeToX(drawingState.value.time1);
    const y1 = adapter.getPriceY(drawingState.value.price1);
    const x2 = adapter.timeToX(drawingState.value.time2);
    const y2 = adapter.getPriceY(drawingState.value.price2);
    if (x1 !== null && y1 !== null && x2 !== null && y2 !== null) {
      // Match the style the finished trendline will get (last-edited style).
      const st = drawingsStore.lastLineStyle;
      trendsOut.push({
        id: "__preview",
        x1,
        y1,
        x2,
        y2,
        color: st.color,
        width: st.width,
        dash: st.dash,
        selected: false,
      });
    }
  }
  setPixels(trendPixels, trendsOut);

  // Polylines: each vertex projects independently; skip a poly if any vertex
  // is unprojectable (chart not laid out yet / symbol mismatch).
  const polysOut: PolyPixel[] = [];
  const ad = adapter;
  const projectPt = (pt: { time: number; price: number }) => {
    const x = ad.timeToX(pt.time);
    const y = ad.getPriceY(pt.price);
    return x === null || y === null ? null : { x, y };
  };
  /** Douglas-Peucker simplification of the projected vertices (endpoints always
 *  kept). A polyline drawn on a fine timeframe can collapse into a ~1-candle
 *  column on a coarser one, where its dense zigzag renders as a fat blob over
 *  that candle; dropping vertices within `eps` px of the local chord renders
 *  a clean thin line instead. Storage keeps every vertex. */
function simplifyPts(
  pts: { x: number; y: number; src: number }[],
  eps: number
): { x: number; y: number; src: number }[] {
  if (pts.length < 3) return pts;
  const keep = new Array<boolean>(pts.length).fill(false);
  keep[0] = keep[pts.length - 1] = true;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    const A = pts[s]!;
    const B = pts[e]!;
    const dx = B.x - A.x;
    const dy = B.y - A.y;
    const len = Math.hypot(dx, dy) || 1e-9;
    let maxD = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = Math.abs(dy * (pts[i]!.x - A.x) - dx * (pts[i]!.y - A.y)) / len;
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > eps && idx > 0) {
      keep[idx] = true;
      stack.push([s, idx], [idx, e]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

  /** Within each ~one-candle-wide cluster of collapsed vertices keep only the
 *  boundary and extreme points (first / last / highest / lowest), so a
 *  fine-timeframe polyline squeezed onto a coarse candle renders as a small
 *  clean zigzag instead of a fat blob over that candle. */
function reducePerCluster(
  pts: { x: number; y: number; src: number }[],
  clusterPx = 5
): { x: number; y: number; src: number }[] {
  if (pts.length < 3) return pts;
  const out: { x: number; y: number; src: number }[] = [];
  let i = 0;
  while (i < pts.length) {
    let j = i;
    while (j + 1 < pts.length && Math.abs(pts[j + 1]!.x - pts[i]!.x) <= clusterPx) j++;
    const group = pts.slice(i, j + 1);
    if (group.length <= 4) {
      out.push(...group);
    } else {
      let maxY = group[0]!;
      let minY = group[0]!;
      for (const p of group) {
        if (p.y > maxY.y) maxY = p;
        if (p.y < minY.y) minY = p;
      }
      const keep = new Set([group[0]!.src, group[group.length - 1]!.src, maxY.src, minY.src]);
      out.push(...group.filter((p) => keep.has(p.src)));
    }
    i = j + 1;
  }
  return out;
}

const buildPolyPixel = (
    id: string,
    pts: { x: number; y: number; src: number }[],
    color: string,
    width: number,
    dash: DashStyle,
    arrow: boolean,
    selected: boolean
  ): PolyPixel => {
    let arrowTri: string | null = null;
    if (arrow && pts.length >= 2) {
      const tip = pts[pts.length - 1]!;
      const prev = pts[pts.length - 2]!;
      const ang = Math.atan2(tip.y - prev.y, tip.x - prev.x);
      const size = 12;
      const p1 = { x: tip.x + size * Math.cos(ang + Math.PI - 0.45), y: tip.y + size * Math.sin(ang + Math.PI - 0.45) };
      const p2 = { x: tip.x + size * Math.cos(ang + Math.PI + 0.45), y: tip.y + size * Math.sin(ang + Math.PI + 0.45) };
      arrowTri = `${tip.x},${tip.y} ${p1.x},${p1.y} ${p2.x},${p2.y}`;
    }
    return { id, pts, color, width, dash, arrowTri, selected };
  };
  for (const pl of drawingsStore.getPolysFor(market.instrument)) {
    const pts: { x: number; y: number; src: number }[] = [];
    let ok = true;
    for (let i = 0; i < pl.points.length; i++) {
      const p = projectPt(pl.points[i]!);
      if (!p) { ok = false; break; }
      pts.push({ ...p, src: i });
    }
    if (!ok || pts.length < 2) continue;
    // Vertices drawn on a fine timeframe can collapse into a ~1-candle-wide
    // column on a coarser one — the dense zigzag (with round joins) then
    // renders as a fat blob over that candle. Collapse vertices that project
    // within a couple of pixels of each other so the coarse view shows a
    // clean thin line instead. Storage keeps every vertex.
    const simplified = reducePerCluster(simplifyPts(pts, 3));
    if (simplified.length < 2) continue;
    polysOut.push(buildPolyPixel(pl.id, simplified, pl.color, pl.width, pl.dash, pl.arrow, drawingsStore.selectedPolyId === pl.id));
  }
  // Live polyline preview: confirmed vertices + the cursor position
  if (polyState.value && adapter && drawingsStore.activeTool === "polyline") {
    const pts: { x: number; y: number; src: number }[] = [];
    let ok = true;
    for (let i = 0; i < polyState.value.points.length; i++) {
      const p = projectPt(polyState.value.points[i]!);
      if (!p) { ok = false; break; }
      pts.push({ ...p, src: i });
    }
    const cur = polyState.value.cursor ? projectPt(polyState.value.cursor) : null;
    if (ok && cur) pts.push({ ...cur, src: pts.length });
    if (ok && cur && pts.length >= 2) {
      // Match the style the finished polyline will get (last-edited style).
      const st = drawingsStore.lastPolyStyle;
      polysOut.push(buildPolyPixel("__preview", pts, st.color, st.width, st.dash, st.arrow, false));
    }
  }
  setPixels(polyPixels, polysOut);

  // Long/Short positions
  const posOut: PositionPixel[] = [];
  const precision = instrumentPrecision(market.instrument);
  // MT5-style pip unit (gold 0.1, forex 0.0001/0.01, crypto 1) so the
  // position readout matches the Measure tool's convention.
  const pipSize = instrumentPipUnit(market.instrument);
  const buildPosPixel = (
    ps: {
      id: string;
      direction: "long" | "short";
      time1: number;
      time2: number;
      entry: number;
      sl: number;
      tp: number;
      showLevels: boolean;
      selected: boolean;
      preview: boolean;
    }
  ): PositionPixel | null => {
    const x1 = ad.timeToX(ps.time1);
    const x2 = ad.timeToX(ps.time2);
    const entryY = ad.getPriceY(ps.entry);
    const slY = ad.getPriceY(ps.sl);
    const tpY = ad.getPriceY(ps.tp);
    if (x1 === null || x2 === null || entryY === null || slY === null || tpY === null) return null;
    const long = ps.direction !== "short";
    const risk = Math.abs(ps.entry - ps.sl);
    const rr = risk > 0 ? Math.abs(ps.tp - ps.entry) / risk : 0;
    // 1R..NR reward lines between entry and TP (N = floor(R:R))
    const levels: PosLevel[] = [];
    if (ps.showLevels) {
      const dir = long ? 1 : -1;
      for (let k = 1; k <= Math.floor(rr); k++) {
        const y = ad.getPriceY(ps.entry + dir * k * risk);
        if (y !== null) levels.push({ y, r: k });
      }
    }
    return {
      id: ps.id,
      direction: ps.direction,
      left: Math.min(x1, x2),
      width: Math.max(1, Math.abs(x2 - x1)),
      entryY,
      slY,
      tpY,
      profitTop: long ? tpY : entryY,
      profitH: Math.max(1, Math.abs(entryY - tpY)),
      lossTop: long ? entryY : slY,
      lossH: Math.max(1, Math.abs(slY - entryY)),
      rr,
      slPct: ((long ? ps.sl - ps.entry : ps.entry - ps.sl) / ps.entry) * 100,
      tpPct: ((long ? ps.tp - ps.entry : ps.entry - ps.tp) / ps.entry) * 100,
      slPips: risk / pipSize,
      tpPips: Math.abs(ps.tp - ps.entry) / pipSize,
      precision,
      levels,
      selected: ps.selected,
      preview: ps.preview,
    };
  };
  for (const ps of drawingsStore.getPositionsFor(market.instrument)) {
    const px = buildPosPixel({ ...ps, selected: drawingsStore.selectedPositionId === ps.id, preview: false });
    if (px) posOut.push(px);
  }
  // Live two-click preview: entry is set, the cursor is the SL — the profit
  // side gets a light green box at 2R, the SL side a light red one.
  if (posState.value && posCursor.value && drawingsStore.activeTool === "position") {
    const long = posCursor.value.price < posState.value.entry;
    const risk = Math.abs(posState.value.entry - posCursor.value.price);
    const px = buildPosPixel({
      id: "__pospreview",
      direction: long ? "long" : "short",
      time1: posState.value.time1,
      time2: posCursor.value.time,
      entry: posState.value.entry,
      sl: posCursor.value.price,
      tp: posState.value.entry + (long ? 1 : -1) * 3 * risk, // default R:R 1:3
      showLevels: false,
      selected: false,
      preview: true,
    });
    if (px) posOut.push(px);
  }
  setPixels(posPixels, posOut);

  // One-click lines (hline / hray / vline)
  const sel1 = drawingsStore.selectedSingle;
  const singleOut: SinglePixel[] = [];
  const chartW1 = ad ? containerRef.value!.clientWidth - axisRightW.value : 0;
  const chartH1 = ad ? containerRef.value!.clientHeight - axisBottomH.value : 0;
  for (const kind of ["hline", "hray", "vline"] as SingleKind[]) {
    for (const it of drawingsStore.getSingles(kind, market.instrument)) {
      const selected = sel1?.kind === kind && sel1.id === it.id;
      if (kind === "vline") {
        const x = ad.timeToX((it as DrawingVLine).time);
        if (x === null) continue;
        // A vertical line whose time sits outside the plotted area (panned
        // away, or in replay's cut-away future) must not project: the canvas
        // line is clipped to the chart, but its body-level date tag is not —
        // it would float over the price axis / watchlist. Drop it here so the
        // tag disappears together with the line.
        if (x < 0 || x > chartW1) continue;
        singleOut.push({ id: it.id, kind, x, y: 0, hx: x, hy: chartH1 / 2, time: (it as DrawingVLine).time, price: 0, color: it.color, dash: it.dash, width: it.width, selected });
      } else {
        const y = ad.getPriceY((it as DrawingHLine).price);
        if (y === null) continue;
        const t = kind === "hray" ? (it as DrawingHRay).time : 0;
        const x = kind === "hray" ? (ad.timeToX(t) ?? 0) : chartW1 / 2;
        singleOut.push({ id: it.id, kind, x, y, hx: x, hy: y, time: t, price: (it as DrawingHLine).price, color: it.color, dash: it.dash, width: it.width, selected });
      }
    }
  }
  setPixels(singlePixels, singleOut);
  // Every drawing pixel just landed — repaint the chart-owned layers.
  if (!projectingInsidePaint) adapter.requestOverlayPaint();

  rebuildDemoLines();
  // Visible chart height for the demo tag visibility check
  if (containerRef.value) {
    demoChartH.value = containerRef.value.clientHeight - axisBottomH.value;
  }

  // Replay vertical line position. The cut KEEPS the picked candle and hides
  // everything after it, so the line must sit on the boundary AFTER that
  // candle's slot (half a bar right of its center). Drawing it on the center
  // left the last candle sticking out past the line — barely visible at
  // desktop bar widths, obvious on a phone after a pinch zoom.
  // This stored value only drives the repaint watcher: paintReplayLine
  // re-projects at paint time so the line can never trail the candles.
  const replayT = replay.picking ? pickTime.value : replay.cutoff;
  if (replay.active && replayT !== null) {
    const cx = ad.timeToX(replayT);
    replayVlX.value = cx === null ? null : cx + ad.barSpacing() / 2;
  } else {
    replayVlX.value = null;
  }
  // Replay price tag: the close of the last visible candle, rendered on the
  // price scale directly UNDER the live price label (the series ends there,
  // so LWC's own label sits at the same price).
  if (replay.active && !replay.picking && displayCandles.value.length) {
    const lastC = displayCandles.value[displayCandles.value.length - 1]!;
    const y = ad.getPriceY(lastC.close);
    const lh = adapter.getPriceLabelHeight();
    replayTag.value = y !== null ? { y: y + lh / 2 + 1, text: lastC.close.toFixed(instrumentPrecision(market.instrument)) } : null;
  } else {
    replayTag.value = null;
  }

  // Keep the open edit panel anchored to its rectangle through pan/zoom and
  // chart resizes (watchlist toggle, window resize) — the rectangle's pixels
  // changed under it, so the panel would otherwise sit at stale coordinates.
  if (selectedRect.value && editPanelPos.value) positionEditPanel(selectedRect.value.id);
  if (selectedLine.value && linePanelPos.value) positionLinePanel(selectedLine.value.id);
  if (selectedPoly.value && polyPanelPos.value) positionPolyPanel(selectedPoly.value.id);
  if (selectedPos.value && posPanelPos.value) positionPosPanel(selectedPos.value.id);
  const selS = drawingsStore.selectedSingle;
  if (selS && singlePanelPos.value) positionSinglePanel(selS.kind, selS.id);
  // Anchors for the drag-pan shift (see the pan-shift block): the pixels
  // these anchors project to NOW are the baseline the next range change
  // measures its exact pixel delta against.
  capturePanAnchors();
}

/**
 * Re-projects overlays on every animation frame while the pointer is held
 * (pan drag, price-axis scale drag) or for a short settle window after data
 * changes — the canvas re-renders on rAF, so event-driven re-projection
 * alone trails the render by a frame and drawings visibly lag the chart
 * during price-scale refits and timeframe switches.
 */
function recalcFrame(): void {
  recalcRaf = 0;
  updateBadgePosition();
  // While a drag-pan shift is active the overlays are carried by the
  // compositor translate, so re-projecting here would fight it. With the
  // fast path disabled, re-project every frame so drawings stay glued to
  // the canvas render instead of trailing it — including during price-scale
  // drags, where the visible-range callback may not fire. Demo lines are
  // re-projected every frame regardless (cheap, y-only).
  if (panShiftActive) {
    if (demo.active) rebuildDemoLines();
  } else {
    recalcRectsNow();
  }
  // After a fresh load the chart layout (time/price scales) may not be
  // settled when the first re-projection runs — some drawings then fail to
  // project (null coordinates) and would only render on the NEXT unrelated
  // event (with no live ticks, that can take seconds). Keep re-projecting
  // every frame until every stored drawing has landed, bounded by a settle
  // window so a genuinely unprojectable drawing can't loop forever.
  if (hasUnprojectedDrawings() && performance.now() < loadSettleDeadline) {
    recalcDeadline = Math.max(recalcDeadline, performance.now() + 60);
  }
  if (pointerHeld || performance.now() < recalcDeadline) {
    recalcRaf = requestAnimationFrame(recalcFrame);
  }
}

/** True when fewer drawings are rendered than stored — i.e. at least one
 *  failed to project on the last pass. */
function hasUnprojectedDrawings(): boolean {
  const stored =
    drawingsStore.getFor(market.instrument).length +
    drawingsStore.getLinesFor(market.instrument).length +
    drawingsStore.getPolysFor(market.instrument).length +
    drawingsStore.getPositionsFor(market.instrument).length +
    drawingsStore.getSingles("hline", market.instrument).length +
    drawingsStore.getSingles("hray", market.instrument).length +
    drawingsStore.getSingles("vline", market.instrument).length;
  if (stored === 0) return false;
  const rendered =
    rectPixels.value.filter((r) => r.id !== "__preview").length +
    trendPixels.value.filter((t) => t.id !== "__preview").length +
    polyPixels.value.filter((p) => p.id !== "__preview").length +
    posPixels.value.filter((p) => p.id !== "__pospreview").length +
    singlePixels.value.length;
  return rendered < stored;
}

function extendRecalcFrames(ms: number): void {
  recalcDeadline = Math.max(recalcDeadline, performance.now() + ms);
  if (!recalcRaf) recalcRaf = requestAnimationFrame(recalcFrame);
}

/* ── Drag-pan shift: compositor-translate the overlay layers ───────────
 * While the chart is panned by drag, re-projecting every drawing each
 * frame re-rasterizes the whole overlay layer — on software-rendered
 * (no-GPU) laptops that raster lands a frame or two AFTER the candle
 * canvas, so drawings visibly detach from the chart and only snap back
 * into place when the pan ends. Instead, while the pointer is held each
 * visible-range change shifts the overlay LAYERS by the exact pixel
 * delta (anchored on fixed times/prices through the adapter) with a
 * compositor transform: changing a transform re-composites the existing
 * layer texture WITHOUT re-rasterizing it, so overlays stay pixel-locked
 * with the candles at near-zero cost. The full re-projection then runs
 * when the pan ends or the scale changes (zoom) — every path below. */
interface PanAnchors {
  /** times of logical bar 0 and bar 1000 (the far pair detects zoom) */
  tA: number;
  tB: number;
  /** their pixels at capture time */
  xA: number;
  xB: number;
  /** prices at fixed screen heights, and those heights, at capture time */
  pA: number;
  pB: number;
  yA: number;
  yB: number;
}
let panAnchors: PanAnchors | null = null;
let panShiftActive = false;
/** Drag-pan delta for the chart-owned canvas layers — the same translate
 *  the DOM layers got, so they stay pixel-locked without re-projecting. */
let panShiftVector: { dx: number; dy: number } | null = null;
const hitLayerEl = ref<HTMLElement | null>(null);
/** One-click lines' axis tags live in the FIXED body-level layer (outside
 *  every shifted layer): a vline's date tag is always visible and an
 *  hline/ray's price tag shows while selected — without a compensating
 *  shift they freeze mid-pan while the line moves pixel-locked. Time tags
 *  follow the horizontal delta, price tags the vertical one. */
const singleTimeTagBandEl = ref<HTMLElement | null>(null);
const singlePriceTagBandEl = ref<HTMLElement | null>(null);

/** Remember the time/price anchors the CURRENT projection was built on. */
function capturePanAnchors(): void {
  if (!adapter || !containerRef.value) {
    panAnchors = null;
    return;
  }
  const h = containerRef.value.clientHeight;
  const tA = adapter.logicalToTime(0);
  const tB = adapter.logicalToTime(1000);
  const xA = tA !== null ? adapter.timeToX(tA) : null;
  const xB = tB !== null ? adapter.timeToX(tB) : null;
  const pA = adapter.yToPrice(h / 2);
  const pB = adapter.yToPrice(h / 4);
  if (tA === null || tB === null || xA === null || xB === null || pA === null || pB === null) {
    panAnchors = null;
    return;
  }
  panAnchors = { tA, tB, xA, xB, pA, pB, yA: h / 2, yB: h / 4 };
}

/** Drop the compositor shift — the next re-projection paints exact pixels. */
function clearPanShift(): void {
  if (!panShiftActive) return;
  panShiftActive = false;
  panShiftVector = null;
  for (const el of [hitLayerEl.value, singleTimeTagBandEl.value, singlePriceTagBandEl.value]) {
    if (el) el.style.transform = "";
  }
  if (!projectingInsidePaint) adapter?.requestOverlayPaint();
}

/** Shift the overlay layers to their exact position under the CURRENT
 *  scale, relative to the last projection. Returns false when the delta
 *  can't be computed or the scale changed non-rigidly (zoom) — the caller
 *  then re-projects fully. */
function tryPanShift(): boolean {
  if (!adapter || !panAnchors || panShiftActive) return false;
  const { tA, tB, pA, pB, yA, yB } = panAnchors;
  const xA = adapter.timeToX(tA);
  const xB = adapter.timeToX(tB);
  const nA = adapter.getPriceY(pA);
  const nB = adapter.getPriceY(pB);
  if (xA === null || xB === null || nA === null || nB === null) return false;
  const dx = xA - panAnchors.xA;
  const dy = nA - yA;
  // A zoom changes pxPerBar, so the two time anchors move by different
  // amounts — only a rigid pan passes this check.
  if (Math.abs(dx - (xB - panAnchors.xB)) > 1 || Math.abs(dy - (nB - yB)) > 1) return false;
  const t = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)`;
  if (hitLayerEl.value) hitLayerEl.value.style.transform = t;
  if (singleTimeTagBandEl.value) singleTimeTagBandEl.value.style.transform = `translate3d(${dx.toFixed(2)}px, 0, 0)`;
  if (singlePriceTagBandEl.value) singlePriceTagBandEl.value.style.transform = `translate3d(0, ${dy.toFixed(2)}px, 0)`;
  panShiftActive = true;
  panShiftVector = { dx, dy };
  adapter?.requestOverlayPaint();
  adapter?.requestChromePaint();
  return true;
}

function snapAngleToPoint(ax: number, ay: number, x: number, y: number): { x: number; y: number } | null {
  const dx = x - ax;
  const dy = y - ay;
  if (dx === 0 && dy === 0) return null;
  const step = Math.PI / 4;
  const ang = Math.round(Math.atan2(dy, dx) / step) * step;
  const len = Math.hypot(dx, dy);
  return { x: ax + Math.cos(ang) * len, y: ay + Math.sin(ang) * len };
}

function snapTrendlineAngle(): void {
  if (!adapter) return;
  const d = drawingState.value;
  if (!d) return;
  const x1 = adapter.timeToX(d.time1);
  const y1 = adapter.getPriceY(d.price1);
  const x2 = adapter.timeToX(d.time2);
  const y2 = adapter.getPriceY(d.price2);
  if (x1 === null || y1 === null || x2 === null || y2 === null) return;
  const sp = snapAngleToPoint(x1, y1, x2, y2);
  if (!sp) return;
  const t = adapter.xToTime(sp.x);
  const p = adapter.yToPrice(sp.y);
  if (t !== null) d.time2 = t;
  if (p !== null) d.price2 = p;
}

/** Shift pressed mid-resize: snap the dragged endpoint of the stored line
 *  to the nearest 45-degree step around its anchored end. */
function snapLineHandleAngle(): void {
  if (!adapter || !lineResize.value) return;
  const { id, which } = lineResize.value;
  const line = drawingsStore.getLinesFor(market.instrument).find((l) => l.id === id);
  if (!line) return;
  const fx = adapter.timeToX(which === 1 ? line.time2 : line.time1);
  const fy = adapter.getPriceY(which === 1 ? line.price2 : line.price1);
  const mx = adapter.timeToX(which === 1 ? line.time1 : line.time2);
  const my = adapter.getPriceY(which === 1 ? line.price1 : line.price2);
  if (fx === null || fy === null || mx === null || my === null) return;
  const sp = snapAngleToPoint(fx, fy, mx, my);
  if (!sp) return;
  const nt = adapter.xToTime(sp.x);
  const np = adapter.yToPrice(sp.y);
  if (nt === null || np === null) return;
  drawingsStore.updateLine(market.instrument, id, which === 1 ? { time1: nt, price1: np } : { time2: nt, price2: np });
}

/** Begin a rectangle: corner 1 at the pointer, preview follows the mouse. */
function beginDraw(e: MouseEvent): void {
  if (!adapter || !containerRef.value) return;
  // Starting another drawing dismisses a finished measure
  measure.value = null;
  stopMeasureFollow();
  drawingsStore.trendlineDrawing = drawingsStore.activeTool === "trendline";
  const crect = containerRef.value.getBoundingClientRect();
  const x = e.clientX - crect.left;
  const y = e.clientY - crect.top;

  const time = adapter.xToTime(x);
  const price = adapter.yToPrice(y);
  if (time === null || price === null) return;

  // CTRL: snap the anchor to the high/low of the nearest candle
  const s1 = snapToCandle(time, price, magnetActive.value);
  drawingState.value = { time1: s1.time, price1: s1.price, time2: s1.time, price2: s1.price };
  const startX = e.clientX;
  const startY = e.clientY;
  recalcRects();

  // Preview follows the mouse until the rectangle is finalized
  const move = (ev: MouseEvent) => {
    if (!drawingState.value || !adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const mx = ev.clientX - r.left;
    const my = ev.clientY - r.top;
    const t = adapter.xToTime(mx);
    const p = adapter.yToPrice(my);
    if (t !== null && p !== null) {
      // CTRL: snap the free end to the nearest candle high/low
      const s2 = snapToCandle(t, p, magnetActive.value);
      drawingState.value.time2 = s2.time;
      drawingState.value.price2 = s2.price;
    }
    if (drawingsStore.activeTool === "trendline" && shiftHeld.value) {
      snapTrendlineAngle();
      computeSnapXhair(ev.clientX, ev.clientY);
    }
    recalcRects();
  };

  function stopMove(): void {
    window.removeEventListener("pointermove", move);
    if (onMouseMoveRef === move) onMouseMoveRef = null;
  }

  const up = (ev: MouseEvent) => {
    window.removeEventListener("pointerup", up);
    // Press-drag-release finalizes immediately. Click-move-click keeps the
    // preview alive; the next left-press (capture handler) finalizes.
    if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 4) {
      stopMove();
      finalizeDraw();
    }
  };

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  onMouseMoveRef = move;
}

/** Store the preview as a real drawing and switch back to the cursor tool. */
function finalizeDraw(): void {
  const d = drawingState.value;
  drawingState.value = null;
  drawingsStore.trendlineDrawing = false;
  if (onMouseMoveRef) {
    window.removeEventListener("pointermove", onMouseMoveRef);
    onMouseMoveRef = null;
  }
  if (d && (Math.abs(d.time2 - d.time1) >= 1 || Math.abs(d.price2 - d.price1) > 0)) {
    if (drawingsStore.activeTool === "trendline") {
      // Endpoints stay as drawn (no min/max) — direction is preserved
      drawingsStore.addLine(market.instrument, {
        time1: d.time1,
        price1: d.price1,
        time2: d.time2,
        price2: d.price2,
      });
    } else {
      drawingsStore.add(market.instrument, {
        time1: Math.min(d.time1, d.time2),
        price1: Math.min(d.price1, d.price2),
        time2: Math.max(d.time1, d.time2),
        price2: Math.max(d.price1, d.price2),
      });
    }
  }
  drawingsStore.activeTool = "cursor";
  recalcRects();
}

/** Abort an in-progress drawing (right-click, Escape, tool switch). */
function cancelDraw(): void {
  const had = drawingState.value !== null || polyState.value !== null || posState.value !== null;
  drawingState.value = null;
  drawingsStore.trendlineDrawing = false;
  polyState.value = null;
  posState.value = null;
  posCursor.value = null;
  stopPosCursor();
  stopPolyPreview();
  if (onMouseMoveRef) {
    window.removeEventListener("pointermove", onMouseMoveRef);
    onMouseMoveRef = null;
  }
  if (had) recalcRects();
}

/** Live preview listener for the in-progress polyline: tracks the cursor
 *  (magnet-snapped, so the rubber band sticks to candle high/low too). */
function startPolyPreview(): void {
  stopPolyPreview();
  const move = (ev: MouseEvent) => {
    if (!polyState.value || !adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (t !== null && p !== null) {
      const s = snapToCandle(t, p, magnetActive.value);
      polyState.value.cursor = { time: s.time, price: s.price };
    }
    recalcRects();
  };
  window.addEventListener("pointermove", move);
  onPolyMoveRef = move;
}

function stopPolyPreview(): void {
  if (onPolyMoveRef) {
    window.removeEventListener("pointermove", onPolyMoveRef);
    onPolyMoveRef = null;
  }
}

/** One left-click of the polyline tool: start, or add a vertex. Finishing
 *  happens on the native double-click (see the dblclick listener in
 *  onMounted). Clicks that land on the same spot add no duplicate vertex. */
function handlePolyClick(e: MouseEvent): void {
  if (!adapter || !containerRef.value) return;
  const r = containerRef.value.getBoundingClientRect();
  const t = adapter.xToTime(e.clientX - r.left);
  const p = adapter.yToPrice(e.clientY - r.top);
  if (t === null || p === null) return;
  const s = snapToCandle(t, p, magnetActive.value);
  const pt = { time: s.time, price: s.price };

  if (!polyState.value) {
    polyState.value = { points: [pt], cursor: pt };
    lastPolyClickAt = { x: e.clientX, y: e.clientY, at: performance.now() };
    startPolyPreview();
    recalcRects();
    return;
  }
  // Same-spot click (the second press of a double-click) → finalize. The
  // native dblclick event is unreliable on touch (double-TAP often doesn't
  // produce one), so a same-spot press within 400ms finishes the polyline on
  // desktop AND touch; the native dblclick handler then becomes a no-op.
  if (lastPolyClickAt && Math.hypot(e.clientX - lastPolyClickAt.x, e.clientY - lastPolyClickAt.y) < 6) {
    if (performance.now() - lastPolyClickAt.at < 400) {
      finalizePoly();
    }
    return;
  }
  lastPolyClickAt = { x: e.clientX, y: e.clientY, at: performance.now() };
  polyState.value.points.push(pt);
  polyState.value.cursor = pt;
  recalcRects();
}

/** Store the finished polyline and switch back to the cursor tool. */
function finalizePoly(): void {
  const st = polyState.value;
  polyState.value = null;
  stopPolyPreview();
  if (st && st.points.length >= 2) {
    drawingsStore.addPoly(market.instrument, { points: st.points });
  }
  drawingsStore.activeTool = "cursor";
  recalcRects();
}

let onMouseMoveRef: ((ev: MouseEvent) => void) | null = null;

function onRectClick(id: string, e: MouseEvent): void {
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  clearSingleSelection();
  // Auto-switch to cursor when selecting
  if (drawingsStore.activeTool !== "cursor") {
    drawingsStore.activeTool = "cursor";
  }
  drawingsStore.selectedId = id;
  selectedRect.value = drawingsStore.getFor(market.instrument).find((r) => r.id === id) ?? null;
  recalcRects();
  positionEditPanel(id);
}

/** Places the floating edit panel just ABOVE the rectangle's top-right corner
 *  (TradingView-style) so the resize handles stay visible and even a tiny
 *  rect isn't covered; flips below when there's no room above. */
function positionEditPanel(id: string): void {
  const pixel = rectPixels.value.find((r) => r.id === id);
  const pane = containerRef.value;
  if (!pixel || !pane) return;
  editPanelPos.value = computePanelPos(pixel, pane);
  // First open: the panel element isn't mounted yet, so the position above
  // used the fallback size. Re-measure as soon as it mounts (nextTick runs
  // before the browser paints, so the panel never appears misplaced and
  // doesn't jump a moment later).
  if (!editPanelEl.value) {
    void nextTick(() => {
      const sel = selectedRect.value;
      if (!editPanelEl.value || !sel || !containerRef.value) return;
      const px = rectPixels.value.find((r) => r.id === sel.id);
      if (px) editPanelPos.value = computePanelPos(px, containerRef.value);
    });
  }
}

function computePanelPos(pixel: RectPixel, pane: HTMLElement): { x: number; y: number } {
  const w = editPanelEl.value?.offsetWidth || PANEL_W;
  const h = editPanelEl.value?.offsetHeight || PANEL_H;
  const gap = 8;
  // Right edges aligned with the rectangle, 8px above its top edge
  let x = pixel.left + pixel.width - w;
  let y = pixel.top - h - gap;
  if (y < 4) y = pixel.top + pixel.height + gap; // flip below the rect
  // Safety clamp: fully inside the pane on both axes.
  x = Math.min(Math.max(4, x), Math.max(4, pane.clientWidth - w - 6));
  y = Math.min(Math.max(4, y), Math.max(4, pane.clientHeight - h - 6));
  return { x, y };
}

/** Drag the whole rectangle to move it (TradingView-style body drag). */
function onRectDragStart(e: MouseEvent, id: string): void {
  if (e.button !== 0 || drawingsStore.activeTool !== "cursor") return;
  if (!adapter || !containerRef.value) return;
  const rect = drawingsStore.getFor(market.instrument).find((r) => r.id === id);
  if (!rect) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  clearSingleSelection();

  // EDGE GUARD: the resize handles are tiny (8px). A press aimed at a  // left/right handle that misses by a few pixels would otherwise land on the
  // body and DRAG the whole rectangle to the cursor. If the rect is already
  // selected and the press is within the edge zone, resize instead of move.
  const rGuard = containerRef.value.getBoundingClientRect();
  const px = e.clientX - rGuard.left;
  const py = e.clientY - rGuard.top;
  const pixel = rectPixels.value.find((r) => r.id === id);
  if (pixel?.selected) {
    const near = 9; // handle hit radius (8px handle + 1px slack)
    const withinY = py >= pixel.top - near && py <= pixel.top + pixel.height + near;
    if (withinY && Math.abs(px - pixel.left) <= near) {
      onResizeStart(e, "w");
      return;
    }
    if (withinY && Math.abs(px - (pixel.left + pixel.width)) <= near) {
      onResizeStart(e, "e");
      return;
    }
  }

  // Select on press so the handles + edit panel appear immediately
  drawingsStore.selectedId = id;
  selectedRect.value = rect;
  recalcRects();
  positionEditPanel(id);

  const r0 = containerRef.value.getBoundingClientRect();
  const startL = adapter.xToLogical(e.clientX - r0.left);
  const startP = adapter.yToPrice(e.clientY - r0.top);
  if (startL === null || startP === null) return;
  const orig = { time1: rect.time1, price1: rect.price1, time2: rect.time2, price2: rect.price2 };
  // Drag in LOGICAL (index) space, not time: pixels are linear in logical
  // index, so shifting both edges by an equal logical delta keeps the pixel
  // width constant as the rect crosses a session gap (weekend / overnight
  // open). An equal *time* delta shrank the shape while it straddled the gap
  // (in-gap time maps to almost no pixels) then sprang it back on the far side.
  const origL1 = adapter.timeToLogical(orig.time1);
  const origL2 = adapter.timeToLogical(orig.time2);
  if (origL1 === null || origL2 === null) return;

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const l = adapter.xToLogical(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (l === null || p === null) return;
    const dL = l - startL;
    const dp = p - startP;
    const t1 = adapter.logicalToTime(origL1 + dL);
    const t2 = adapter.logicalToTime(origL2 + dL);
    if (t1 === null || t2 === null) return;
    drawingsStore.updateRect(market.instrument, id, {
      time1: t1,
      time2: t2,
      price1: orig.price1 + dp,
      price2: orig.price2 + dp,
    });
    const updated = drawingsStore.getFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedRect.value = updated;
    recalcRects();
    positionEditPanel(id);
  };

  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/** Drag a rect EDGE to resize it (TradingView-style edge drag). Works even
 *  unselected — press selects first, then the drag resizes that edge. */
function onRectEdgeStart(e: MouseEvent, id: string, edge: "n" | "s" | "e" | "w"): void {
  if (e.button !== 0 || drawingsStore.activeTool !== "cursor") return;
  if (!adapter || !containerRef.value) return;
  const rect = drawingsStore.getFor(market.instrument).find((r) => r.id === id);
  if (!rect) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  clearSingleSelection();
  // Select on press so the handles + edit panel appear immediately
  drawingsStore.selectedId = id;
  drawingsStore.selectedLineId = null;
  drawingsStore.selectedPolyId = null;
  selectedLine.value = null;
  linePanelPos.value = null;
  selectedRect.value = rect;
  recalcRects();
  positionEditPanel(id);
  const snapshot = { ...rect };
  const edgeTime =
    edge === "e" ? (snapshot.time1 > snapshot.time2 ? "time1" : "time2")
    : edge === "w" ? (snapshot.time1 > snapshot.time2 ? "time2" : "time1")
    : null;
  const edgePrice =
    edge === "n" ? (snapshot.price1 > snapshot.price2 ? "price1" : "price2")
    : edge === "s" ? (snapshot.price1 > snapshot.price2 ? "price2" : "price1")
    : null;
  const onMove = (ev: MouseEvent): void => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (t === null || p === null) return;
    const newRect: Partial<DrawingRect> = {};
    if (edgeTime) newRect[edgeTime] = t;
    if (edgePrice) newRect[edgePrice] = p;
    drawingsStore.updateRect(market.instrument, id, newRect);
    const updated = drawingsStore.getFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedRect.value = updated;
    recalcRects();
    positionEditPanel(id);
  };
  const onUp = (): void => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    const updated = drawingsStore.getFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedRect.value = updated;
    recalcRects();
    positionEditPanel(id);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function onChartClick(): void {
  if (rectMenu.value) rectMenu.value = null;
  closePalette();
  if (drawingsStore.activeTool === "cursor" && drawingsStore.selectedId) {
    drawingsStore.selectedId = null;
    selectedRect.value = null;
    editPanelPos.value = null;
    recalcRects();
  }
  if (drawingsStore.activeTool === "cursor" && (drawingsStore.selectedLineId || selectedLine.value)) {
    drawingsStore.selectedLineId = null;
    selectedLine.value = null;
    linePanelPos.value = null;
    linePaletteOpen.value = false;
    recalcRects();
  }
  if (drawingsStore.activeTool === "cursor" && (drawingsStore.selectedPolyId || selectedPoly.value)) {
    drawingsStore.selectedPolyId = null;
    selectedPoly.value = null;
    polyPanelPos.value = null;
    polyPaletteOpen.value = false;
    recalcRects();
  }
  if (drawingsStore.activeTool === "cursor" && (drawingsStore.selectedPositionId || selectedPos.value)) {
    drawingsStore.selectedPositionId = null;
    selectedPos.value = null;
    posPanelPos.value = null;
    recalcRects();
  }
  if (drawingsStore.activeTool === "cursor" && drawingsStore.selectedSingle) {
    drawingsStore.selectedSingle = null;
    singlePanelPos.value = null;
    recalcRects();
  }
}

function deleteSelected(): void {
  if (!selectedRect.value) return;
  drawingsStore.remove(market.instrument, selectedRect.value.id);
  selectedRect.value = null;
  editPanelPos.value = null;
  rectMenu.value = null;
  closePalette();
  recalcRects();
}

/** Context-menu color change: works on the right-clicked rectangle. */
function setColorInMenu(color: string): void {
  const menu = rectMenu.value;
  if (!menu) return;
  drawingsStore.updateStyle(market.instrument, menu.id, { color });
  if (selectedRect.value?.id === menu.id) syncSelected();
  else recalcRects();
}

function setOpacityInMenu(opacity: number): void {
  const menu = rectMenu.value;
  if (!menu) return;
  drawingsStore.updateStyle(market.instrument, menu.id, { opacity });
  if (selectedRect.value?.id === menu.id) syncSelected();
  else recalcRects();
}

/** Context-menu fill toggle (border-only ⇄ filled). */
function toggleFillInMenu(): void {
  const menu = rectMenu.value;
  if (!menu) return;
  const rect = drawingsStore.getFor(market.instrument).find((r) => r.id === menu.id);
  if (!rect) return;
  drawingsStore.updateStyle(market.instrument, menu.id, { filled: rect.filled === false });
  if (selectedRect.value?.id === menu.id) syncSelected();
  else recalcRects();
}

/** Context-menu delete. */
function deleteFromMenu(): void {
  const menu = rectMenu.value;
  if (!menu) return;
  drawingsStore.remove(market.instrument, menu.id);
  if (selectedRect.value?.id === menu.id) {
    selectedRect.value = null;
    editPanelPos.value = null;
  }
  rectMenu.value = null;
  closePalette();
  recalcRects();
}

function setColorSelected(color: string): void {
  if (!selectedRect.value) return;
  drawingsStore.updateStyle(market.instrument, selectedRect.value.id, { color });
  syncSelected();
}

function setOpacitySelected(opacity: number): void {
  if (!selectedRect.value) return;
  drawingsStore.updateStyle(market.instrument, selectedRect.value.id, { opacity });
  syncSelected();
}

/** Toggle background fill; border-only rects render at 100% opacity. */
function toggleFillSelected(): void {
  if (!selectedRect.value) return;
  drawingsStore.updateStyle(market.instrument, selectedRect.value.id, {
    filled: selectedRect.value.filled === false,
  });
  syncSelected();
}

/** Re-read the selected rect from the store and refresh the overlay. */
function syncSelected(): void {
  if (!selectedRect.value) return;
  const updated = drawingsStore.getFor(market.instrument).find((r) => r.id === selectedRect.value!.id);
  if (updated) selectedRect.value = updated;
  recalcRects();
}

function onResizeStart(e: MouseEvent, handle: string): void {
  if (!selectedRect.value || !adapter || !containerRef.value) return;
  e.preventDefault();
  e.stopPropagation();
  const rect = { ...selectedRect.value };
  rectMenu.value = null;

  // Map the dragged SCREEN edge to the stored corner currently sitting on it.
  // Corners can be un-ordered (after a flip mid-resize), so a fixed mapping
  // like "e" → time2 would grab the wrong side and make the rect jump.
  //   right edge = max(time1,time2), left = min; top = max(price1,price2)
  //   (higher price = higher on screen), bottom = min.
  const edgeTime =
    handle.includes("e") ? (rect.time1 > rect.time2 ? "time1" : "time2")
    : handle.includes("w") ? (rect.time1 > rect.time2 ? "time2" : "time1")
    : null;
  const edgePrice =
    handle.includes("n") ? (rect.price1 > rect.price2 ? "price1" : "price2")
    : handle.includes("s") ? (rect.price1 > rect.price2 ? "price2" : "price1")
    : null;

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const mx = ev.clientX - r.left;
    const my = ev.clientY - r.top;
    const t = adapter.xToTime(mx);
    const p = adapter.yToPrice(my);
    if (t === null || p === null) return;

    // Magnet: snap the dragged anchor to the candle high/low (only the
    // dragged axis is applied, so a vertical-edge drag stays vertical).
    const s = snapToCandle(t, p, magnetActive.value);

    // Only the dragged edge moves; the opposite edge stays anchored.
    const newRect: Partial<DrawingRect> = {};
    if (edgeTime) newRect[edgeTime] = s.time;
    if (edgePrice) newRect[edgePrice] = s.price;

    drawingsStore.updateRect(market.instrument, rect.id, newRect);
    // Update selectedRect reference
    const updated = drawingsStore.getFor(market.instrument).find((r) => r.id === rect.id);
    if (updated) selectedRect.value = updated;
    recalcRects();
    positionEditPanel(rect.id);
  };

  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/* ── Trendline interaction ──────────────────────────────────────────── */

/** Select a trendline and open its edit panel. */
function onTrendClick(id: string, e: MouseEvent): void {
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  linePaletteOpen.value = false;
  clearSingleSelection();
  if (drawingsStore.activeTool !== "cursor") {
    drawingsStore.activeTool = "cursor";
  }
  drawingsStore.selectedId = null;
  selectedRect.value = null;
  editPanelPos.value = null;
  drawingsStore.selectedLineId = id;
  selectedLine.value = drawingsStore.getLinesFor(market.instrument).find((l) => l.id === id) ?? null;
  recalcRects();
  positionLinePanel(id);
}

/** Anchors the floating edit panel to the trendline's RIGHT endpoint
 *  ("right corner"): 8px beside/above it, flipping when out of room,
 *  fully clamped inside the pane. */
function positionLinePanel(id: string): void {
  const px = trendPixels.value.find((t) => t.id === id);
  const pane = containerRef.value;
  if (!px || !pane) return;
  linePanelPos.value = computeLinePanelPos(px, pane);
  if (!linePanelEl.value) {
    void nextTick(() => {
      const sel = selectedLine.value;
      if (!linePanelEl.value || !sel || !containerRef.value) return;
      const p = trendPixels.value.find((t) => t.id === sel.id);
      if (p) linePanelPos.value = computeLinePanelPos(p, containerRef.value);
    });
  }
}

function computeLinePanelPos(pixel: TrendPixel, pane: HTMLElement): { x: number; y: number } {
  const w = linePanelEl.value?.offsetWidth || PANEL_W;
  const h = linePanelEl.value?.offsetHeight || PANEL_H;
  const gap = 8;
  const atStart = pixel.x1 >= pixel.x2; // right endpoint of the line
  const ex = atStart ? pixel.x1 : pixel.x2;
  const ey = atStart ? pixel.y1 : pixel.y2;
  // Prefer right of the endpoint, above it; flip left / below when clipped
  let x = ex + gap;
  let y = ey - h - gap;
  if (x + w > pane.clientWidth - 6) x = ex - w - gap;
  if (y < 4) y = ey + gap;
  x = Math.min(Math.max(4, x), Math.max(4, pane.clientWidth - w - 6));
  y = Math.min(Math.max(4, y), Math.max(4, pane.clientHeight - h - 6));
  return { x, y };
}

/** Drag the whole trendline (body press) — both endpoints move together. */
function onTrendDragStart(e: MouseEvent, id: string): void {
  if (e.button !== 0 || drawingsStore.activeTool !== "cursor") return;
  if (!adapter || !containerRef.value) return;
  const line = drawingsStore.getLinesFor(market.instrument).find((l) => l.id === id);
  if (!line) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  clearSingleSelection();

  drawingsStore.selectedId = null;
  selectedRect.value = null;
  editPanelPos.value = null;
  drawingsStore.selectedLineId = id;
  selectedLine.value = line;
  recalcRects();
  positionLinePanel(id);

  const r0 = containerRef.value.getBoundingClientRect();
  const startL = adapter.xToLogical(e.clientX - r0.left);
  const startP = adapter.yToPrice(e.clientY - r0.top);
  if (startL === null || startP === null) return;
  const orig = { time1: line.time1, price1: line.price1, time2: line.time2, price2: line.price2 };
  // Logical-space drag (same as rectangles): pixels are linear in logical
  // index, so an equal logical shift keeps pixel length constant across a
  // session gap. An equal *time* shift collapsed the line while straddling
  // the gap (in-gap time maps to almost no pixels) then sprang it back.
  const origL1 = adapter.timeToLogical(orig.time1);
  const origL2 = adapter.timeToLogical(orig.time2);
  if (origL1 === null || origL2 === null) return;

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const l = adapter.xToLogical(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (l === null || p === null) return;
    const dL = l - startL;
    const dp = p - startP;
    const t1 = adapter.logicalToTime(origL1 + dL);
    const t2 = adapter.logicalToTime(origL2 + dL);
    if (t1 === null || t2 === null) return;
    drawingsStore.updateLine(market.instrument, id, {
      time1: t1,
      price1: orig.price1 + dp,
      time2: t2,
      price2: orig.price2 + dp,
    });
    const updated = drawingsStore.getLinesFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedLine.value = updated;
    recalcRects();
    positionLinePanel(id);
  };

  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/** Drag an endpoint handle ("corner") to resize/redraw the line; the other
 *  endpoint stays anchored. */
function onTrendHandleStart(e: MouseEvent, id: string, which: 1 | 2): void {
  if (e.button !== 0 || !adapter || !containerRef.value) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  lineResize.value = { id, which };

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (t === null || p === null) return;
    const s = snapToCandle(t, p, magnetActive.value);
    let ft = s.time;
    let fp = s.price;
    if (ev.shiftKey) {
      const cur = drawingsStore.getLinesFor(market.instrument).find((x) => x.id === id);
      const ax = cur ? adapter.timeToX(which === 1 ? cur.time2 : cur.time1) : null;
      const ay = cur ? adapter.getPriceY(which === 1 ? cur.price2 : cur.price1) : null;
      const mx = adapter.timeToX(ft);
      const my = adapter.getPriceY(fp);
      if (ax !== null && ay !== null && mx !== null && my !== null) {
        const sp = snapAngleToPoint(ax, ay, mx, my);
        if (sp) {
          const nt = adapter.xToTime(sp.x);
          const np = adapter.yToPrice(sp.y);
          if (nt !== null) ft = nt;
          if (np !== null) fp = np;
        }
      }
    }
    drawingsStore.updateLine(market.instrument, id, which === 1 ? { time1: ft, price1: fp } : { time2: ft, price2: fp });
    const updated = drawingsStore.getLinesFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedLine.value = updated;
    if (ev.shiftKey) computeSnapXhair(ev.clientX, ev.clientY);
    recalcRects();
    positionLinePanel(id);
  };

  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    lineResize.value = null;
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function deleteSelectedLine(): void {
  if (!selectedLine.value) return;
  drawingsStore.removeLine(market.instrument, selectedLine.value.id);
  selectedLine.value = null;
  linePanelPos.value = null;
  linePaletteOpen.value = false;
  recalcRects();
}

function setLineColorSelected(color: string): void {
  if (!selectedLine.value) return;
  drawingsStore.updateLineStyle(market.instrument, selectedLine.value.id, { color });
  syncSelectedLine();
}

function setLineDashSelected(dash: DashStyle): void {
  if (!selectedLine.value) return;
  drawingsStore.updateLineStyle(market.instrument, selectedLine.value.id, { dash });
  syncSelectedLine();
}

/** Re-read the selected trendline from the store and refresh the overlay. */
function syncSelectedLine(): void {
  if (!selectedLine.value) return;
  const updated = drawingsStore.getLinesFor(market.instrument).find((l) => l.id === selectedLine.value!.id);
  if (updated) selectedLine.value = updated;
  recalcRects();
}

/* ── Polyline interaction ───────────────────────────────────────────── */

/** Select a polyline and open its edit panel (anchored at the LAST corner). */
function onPolyClick(id: string, e: MouseEvent): void {
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  polyPaletteOpen.value = false;
  linePaletteOpen.value = false;
  clearSingleSelection();
  if (drawingsStore.activeTool !== "cursor") {
    drawingsStore.activeTool = "cursor";
  }
  drawingsStore.selectedId = null;
  selectedRect.value = null;
  editPanelPos.value = null;
  drawingsStore.selectedLineId = null;
  selectedLine.value = null;
  linePanelPos.value = null;
  drawingsStore.selectedPolyId = id;
  selectedPoly.value = drawingsStore.getPolysFor(market.instrument).find((p) => p.id === id) ?? null;
  recalcRects();
  positionPolyPanel(id);
}

/** Anchors the floating edit panel to the polyline's LAST corner, clamped
 *  inside the pane, flipping when out of room. */
function positionPolyPanel(id: string): void {
  const px = polyPixels.value.find((p) => p.id === id);
  const pane = containerRef.value;
  if (!px || !pane) return;
  const corner = px.pts[px.pts.length - 1]!;
  polyPanelPos.value = computeCornerPanelPos(corner.x, corner.y, pane, polyPanelEl.value);
  if (!polyPanelEl.value) {
    void nextTick(() => {
      const sel = selectedPoly.value;
      if (!polyPanelEl.value || !sel || !containerRef.value) return;
      const p = polyPixels.value.find((q) => q.id === sel.id);
      if (p) {
        const c = p.pts[p.pts.length - 1]!;
        polyPanelPos.value = computeCornerPanelPos(c.x, c.y, containerRef.value, polyPanelEl.value);
      }
    });
  }
}

/** Shared corner-anchored panel placement (used by trendline + polyline).
 *  `forceW`/`forceH` may be passed so a first paint with a hidden panel
 *  (display:less measuring) never flips to the wrong side. */
function computeCornerPanelPos(
  ex: number,
  ey: number,
  pane: HTMLElement,
  el: HTMLElement | null,
  forceW?: number,
  forceH?: number
): { x: number; y: number } {
  const w = forceW != null ? forceW : el?.offsetWidth || PANEL_W;
  const h = forceH != null ? forceH : el?.offsetHeight || PANEL_H;
  const gap = 8;
  let x = ex + gap;
  let y = ey - h - gap;
  if (x + w > pane.clientWidth - 6) x = ex - w - gap;
  if (y < 4) y = ey + gap;
  x = Math.min(Math.max(4, x), Math.max(4, pane.clientWidth - w - 6));
  y = Math.min(Math.max(4, y), Math.max(4, pane.clientHeight - h - 6));
  return { x, y };
}

/** Drag the whole polyline — every vertex moves together. */
function onPolyDragStart(e: MouseEvent, id: string): void {
  if (e.button !== 0 || drawingsStore.activeTool !== "cursor") return;
  if (!adapter || !containerRef.value) return;
  const poly = drawingsStore.getPolysFor(market.instrument).find((p) => p.id === id);
  if (!poly) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  clearSingleSelection();
  drawingsStore.selectedId = null;
  selectedRect.value = null;
  editPanelPos.value = null;
  drawingsStore.selectedLineId = null;
  selectedLine.value = null;
  linePanelPos.value = null;
  drawingsStore.selectedPolyId = id;
  selectedPoly.value = poly;
  recalcRects();
  positionPolyPanel(id);

  const r0 = containerRef.value.getBoundingClientRect();
  const startL = adapter.xToLogical(e.clientX - r0.left);
  const startP = adapter.yToPrice(e.clientY - r0.top);
  if (startL === null || startP === null) return;
  const orig = poly.points.map((pt) => ({ ...pt }));
  // Logical-space drag (same as rectangles/trendlines): keeps pixel shape
  // constant across session gaps; a time delta collapsed it over gaps.
  const origLs = orig.map((pt) => adapter!.timeToLogical(pt.time));
  if (origLs.some((v) => v === null)) return;

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const l = adapter.xToLogical(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (l === null || p === null) return;
    const dL = l - startL;
    const dp = p - startP;
    const next: { time: number; price: number }[] = [];
    for (let i = 0; i < orig.length; i++) {
      const t = adapter.logicalToTime((origLs[i] as number) + dL);
      if (t === null) return;
      next.push({ time: t, price: orig[i]!.price + dp });
    }
    drawingsStore.updatePolyPoints(
      market.instrument,
      id,
      next
    );
    const updated = drawingsStore.getPolysFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedPoly.value = updated;
    recalcRects();
    positionPolyPanel(id);
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/** Drag one vertex ("corner") of the polyline; the other vertices stay. */
function onPolyVertexStart(e: MouseEvent, id: string, index: number): void {
  if (e.button !== 0 || !adapter || !containerRef.value) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (t === null || p === null) return;
    const s = snapToCandle(t, p, magnetActive.value);
    const poly = drawingsStore.getPolysFor(market.instrument).find((x) => x.id === id);
    if (!poly || !poly.points[index]) return;
    const next = poly.points.map((pt, i) => (i === index ? { time: s.time, price: s.price } : { ...pt }));
    drawingsStore.updatePolyPoints(market.instrument, id, next);
    const updated = drawingsStore.getPolysFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedPoly.value = updated;
    recalcRects();
    positionPolyPanel(id);
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function deleteSelectedPoly(): void {
  if (!selectedPoly.value) return;
  drawingsStore.removePoly(market.instrument, selectedPoly.value.id);
  selectedPoly.value = null;
  polyPanelPos.value = null;
  polyPaletteOpen.value = false;
  recalcRects();
}

function setPolyColorSelected(color: string): void {
  if (!selectedPoly.value) return;
  drawingsStore.updatePolyStyle(market.instrument, selectedPoly.value.id, { color });
  syncSelectedPoly();
}

function setPolyDashSelected(dash: DashStyle): void {
  if (!selectedPoly.value) return;
  drawingsStore.updatePolyStyle(market.instrument, selectedPoly.value.id, { dash });
  syncSelectedPoly();
}

/** Toggle the arrowhead on the polyline's last corner. */
function toggleArrowSelected(): void {
  if (!selectedPoly.value) return;
  drawingsStore.updatePolyStyle(market.instrument, selectedPoly.value.id, {
    arrow: selectedPoly.value.arrow === false,
  });
  syncSelectedPoly();
}

/** Re-read the selected polyline from the store and refresh the overlay. */
function syncSelectedPoly(): void {
  if (!selectedPoly.value) return;
  const updated = drawingsStore.getPolysFor(market.instrument).find((p) => p.id === selectedPoly.value!.id);
  if (updated) selectedPoly.value = updated;
  recalcRects();
}

/* ── Long / Short position interaction ──────────────────────────────── */

/** First click of the position tool: sets the entry price and the left
 *  edge; the preview then follows the mouse until the second click. */
function beginPos(e: MouseEvent): void {
  if (!adapter || !containerRef.value) return;
  const r = containerRef.value.getBoundingClientRect();
  const t = adapter.xToTime(e.clientX - r.left);
  const p = adapter.yToPrice(e.clientY - r.top);
  if (t === null || p === null) return;
  const s = snapToCandle(t, p, magnetActive.value);
  posState.value = { time1: s.time, entry: s.price };
  posCursor.value = { time: s.time, price: s.price };
  recalcRects();
  stopPosCursor();
  const move = (ev: MouseEvent) => {
    if (!posState.value || !adapter || !containerRef.value) return;
    const rr = containerRef.value.getBoundingClientRect();
    const ct = adapter.xToTime(ev.clientX - rr.left);
    const cp = adapter.yToPrice(ev.clientY - rr.top);
    if (ct !== null && cp !== null) {
      const cs = snapToCandle(ct, cp, magnetActive.value);
      posCursor.value = { time: cs.time, price: cs.price };
    }
    recalcRects();
  };
  window.addEventListener("pointermove", move);
  onPosMoveRef = move;
}

function stopPosCursor(): void {
  if (onPosMoveRef) {
    window.removeEventListener("pointermove", onPosMoveRef);
    onPosMoveRef = null;
  }
}

/** Second click of the position tool: sets the SL — below the entry it's a
 *  LONG, above it a SHORT. The right edge is the second click's time and the
 *  TP defaults to 2R from the entry (R = |entry − SL|). */
function finalizePos(e: MouseEvent): void {
  if (!adapter || !containerRef.value) return;
  const st = posState.value;
  posState.value = null;
  posCursor.value = null;
  stopPosCursor();
  if (st) {
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(e.clientX - r.left);
    const p = adapter.yToPrice(e.clientY - r.top);
    if (t !== null && p !== null) {
      // Snap the SL anchor to the candle high/low under the magnet
      const s = snapToCandle(t, p, magnetActive.value);
      if (Math.abs(s.price - st.entry) > 0) {
        const long = s.price < st.entry;
        const risk = Math.abs(st.entry - s.price);
        drawingsStore.addPosition(market.instrument, {
          direction: long ? "long" : "short",
          time1: st.time1,
          time2: s.time,
          entry: st.entry,
          sl: s.price,
          tp: st.entry + (long ? 1 : -1) * 3 * risk, // default R:R 1:3
        });
      }
    }
  }
  drawingsStore.activeTool = "cursor";
  recalcRects();
}

/** Deselect everything else and select this position, opening its panel. */
function onPosClick(id: string, e: MouseEvent): void {
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  clearSingleSelection();
  if (drawingsStore.activeTool !== "cursor") drawingsStore.activeTool = "cursor";
  drawingsStore.selectedId = null;
  selectedRect.value = null;
  editPanelPos.value = null;
  drawingsStore.selectedLineId = null;
  selectedLine.value = null;
  linePanelPos.value = null;
  drawingsStore.selectedPolyId = null;
  selectedPoly.value = null;
  polyPanelPos.value = null;
  drawingsStore.selectedPositionId = id;
  selectedPos.value = drawingsStore.getPositionsFor(market.instrument).find((p) => p.id === id) ?? null;
  recalcRects();
  positionPosPanel(id);
}

/** Panel anchored to the position's top-right corner (profit-box side).
 *  When the position is small the %/pips stats sit above the TP line, so
 *  the panel is lifted higher to never cover them. The panel's real size is
 *  cached (measured even while visibility-hidden) so the first placement —
 *  including the left/right flip decision — is already correct. */
let posPanelW = 0;
let posPanelH = 0;
function positionPosPanel(id: string): void {
  const px = posPixels.value.find((p) => p.id === id);
  const pane = containerRef.value;
  if (!px || !pane) return;
  const topY = Math.min(px.tpY, px.entryY);
  const anchorY = px.width >= 140 ? topY : topY - 35;
  const place = () => {
    const p2 = posPixels.value.find((q) => q.id === id);
    if (!p2 || !containerRef.value) return;
    const t2 = Math.min(p2.tpY, p2.entryY);
    posPanelPos.value = computeCornerPanelPos(
      p2.left + p2.width,
      p2.width >= 140 ? t2 : t2 - 35,
      containerRef.value,
      posPanelEl.value,
      posPanelW || undefined,
      posPanelH || undefined
    );
  };
  posPanelPos.value = computeCornerPanelPos(
    px.left + px.width,
    anchorY,
    pane,
    posPanelEl.value,
    posPanelW || undefined,
    posPanelH || undefined
  );
  if (!posPanelEl.value) {
    posPanelReady.value = false;
    void nextTick(() => {
      if (!posPanelEl.value) return;
      posPanelW = posPanelEl.value.offsetWidth;
      posPanelH = posPanelEl.value.offsetHeight;
      place();
      posPanelReady.value = true;
    });
  } else {
    posPanelW = posPanelEl.value.offsetWidth;
    posPanelH = posPanelEl.value.offsetHeight;
    posPanelReady.value = true;
  }
}

/** Never let a level cross its neighbour: SL stays on the loss side of the
 *  entry, TP on the profit side, entry between the two. */
function clampPosPrice(
  cur: DrawingPosition,
  which: "tp" | "entry" | "sl",
  price: number
): number {
  const long = cur.direction !== "short";
  if (which === "sl") return long ? Math.min(price, cur.entry) : Math.max(price, cur.entry);
  if (which === "tp") return long ? Math.max(price, cur.entry) : Math.min(price, cur.entry);
  const lo = Math.min(cur.sl, cur.tp);
  const hi = Math.max(cur.sl, cur.tp);
  return Math.min(Math.max(price, lo), hi);
}

/** Drag one price level (tp / entry / sl) vertically; the others stay. */
function onPosLevelStart(e: MouseEvent, id: string, which: "tp" | "entry" | "sl"): void {
  if (e.button !== 0 || !adapter || !containerRef.value) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (t === null || p === null) return;
    // Magnet: snap the level to the candle high/low under the cursor
    const sp = snapToCandle(t, p, magnetActive.value).price;
    const cur = drawingsStore.getPositionsFor(market.instrument).find((x) => x.id === id);
    const price = cur ? clampPosPrice(cur, which, sp) : sp;
    drawingsStore.updatePosition(market.instrument, id, { [which]: price });
    const updated = drawingsStore.getPositionsFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedPos.value = updated;
    recalcRects();
    positionPosPanel(id);
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/** Drag a vertical time edge (left / right) horizontally. */
function onPosEdgeStart(e: MouseEvent, id: string, which: "time1" | "time2"): void {
  if (e.button !== 0 || !adapter || !containerRef.value) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(ev.clientX - r.left);
    if (t === null) return;
    // Magnet: snap the edge to the candle under the cursor (needs a price
    // for the snap lookup; only the snapped time is applied)
    const p = adapter.yToPrice(ev.clientY - r.top);
    const st = p !== null ? snapToCandle(t, p, magnetActive.value) : null;
    drawingsStore.updatePosition(market.instrument, id, { [which]: st ? st.time : t });
    const updated = drawingsStore.getPositionsFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedPos.value = updated;
    recalcRects();
    positionPosPanel(id);
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/** Drag a corner handle of the position: vertical movement resizes that
 *  level's price, horizontal movement resizes the width on that side
 *  (left corners move the left edge, right corners the right edge). */
function onPosCornerStart(
  e: MouseEvent,
  id: string,
  which: "tp" | "entry" | "sl",
  side: "time1" | "time2"
): void {
  if (e.button !== 0 || !adapter || !containerRef.value) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (t === null || p === null) return;
    const s = snapToCandle(t, p, magnetActive.value);
    const cur = drawingsStore.getPositionsFor(market.instrument).find((x) => x.id === id);
    const price = cur ? clampPosPrice(cur, which, s.price) : s.price;
    drawingsStore.updatePosition(market.instrument, id, { [which]: price, [side]: s.time });
    const updated = drawingsStore.getPositionsFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedPos.value = updated;
    recalcRects();
    positionPosPanel(id);
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/** Drag the position body: everything (times + all three prices) moves. */
function onPosDragStart(e: MouseEvent, id: string): void {
  if (e.button !== 0 || drawingsStore.activeTool !== "cursor") return;
  if (!adapter || !containerRef.value) return;
  const pos = drawingsStore.getPositionsFor(market.instrument).find((p) => p.id === id);
  if (!pos) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  void onPosClick(id, e);

  const r0 = containerRef.value.getBoundingClientRect();
  const startL = adapter.xToLogical(e.clientX - r0.left);
  const startP = adapter.yToPrice(e.clientY - r0.top);
  if (startL === null || startP === null) return;
  const orig = { time1: pos.time1, time2: pos.time2, entry: pos.entry, sl: pos.sl, tp: pos.tp };
  // Logical-space drag (same as rectangles/trendlines): keeps pixel width
  // constant across session gaps; a time delta collapsed it over gaps.
  const origL1 = adapter.timeToLogical(orig.time1);
  const origL2 = adapter.timeToLogical(orig.time2);
  if (origL1 === null || origL2 === null) return;

  const onMove = (ev: MouseEvent) => {
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const l = adapter.xToLogical(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (l === null || p === null) return;
    const dL = l - startL;
    const t1 = adapter.logicalToTime(origL1 + dL);
    const t2 = adapter.logicalToTime(origL2 + dL);
    if (t1 === null || t2 === null) return;
    drawingsStore.updatePosition(market.instrument, id, {
      time1: t1,
      time2: t2,
      entry: orig.entry + (p - startP),
      sl: orig.sl + (p - startP),
      tp: orig.tp + (p - startP),
    });
    const updated = drawingsStore.getPositionsFor(market.instrument).find((x) => x.id === id);
    if (updated) selectedPos.value = updated;
    recalcRects();
    positionPosPanel(id);
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function deleteSelectedPos(): void {
  if (!selectedPos.value) return;
  drawingsStore.removePosition(market.instrument, selectedPos.value.id);
  selectedPos.value = null;
  posPanelPos.value = null;
  recalcRects();
}

function togglePosLevels(): void {
  if (!selectedPos.value) return;
  drawingsStore.updatePositionFlags(market.instrument, selectedPos.value.id, {
    showLevels: selectedPos.value.showLevels === false,
  });
  const updated = drawingsStore.getPositionsFor(market.instrument).find((p) => p.id === selectedPos.value!.id);
  if (updated) selectedPos.value = updated;
  recalcRects();
}

/* ── One-click line interaction (hline / hray / vline) ──────────────── */

/** Create the line at the clicked point (1 click) and select it. With CTRL
 *  held the price (or time, for vertical lines) snaps to the nearest candle. */
function createSingle(e: MouseEvent, kind: SingleKind): void {
  if (!adapter || !containerRef.value) return;
  const r = containerRef.value.getBoundingClientRect();
  const t = adapter.xToTime(e.clientX - r.left);
  const p = adapter.yToPrice(e.clientY - r.top);
  if (t === null || p === null) return;
  let item: Record<string, unknown>;
  if (kind === "vline") {
    item = { time: snapToCandle(t, p, magnetActive.value).time };
  } else {
    const s = snapToCandle(t, p, magnetActive.value);
    item = kind === "hray" ? { time: s.time, price: s.price } : { price: s.price };
  }
  const full = drawingsStore.addSingle(kind, market.instrument, item);
  drawingsStore.activeTool = "cursor";
  drawingsStore.selectedPositionId = null;
  selectedPos.value = null;
  posPanelPos.value = null;
  drawingsStore.selectedSingle = { kind, id: full.id };
  recalcRects();
  positionSinglePanel(kind, full.id);
}

function onSingleClick(kind: SingleKind, id: string, e: MouseEvent): void {
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  if (drawingsStore.activeTool !== "cursor") drawingsStore.activeTool = "cursor";
  drawingsStore.selectedId = null;
  selectedRect.value = null;
  editPanelPos.value = null;
  drawingsStore.selectedLineId = null;
  selectedLine.value = null;
  linePanelPos.value = null;
  drawingsStore.selectedPolyId = null;
  selectedPoly.value = null;
  polyPanelPos.value = null;
  drawingsStore.selectedPositionId = null;
  selectedPos.value = null;
  posPanelPos.value = null;
  drawingsStore.selectedSingle = { kind, id };
  recalcRects();
  positionSinglePanel(kind, id);
}

/** Panel anchored to the LINE's geometry (like rectangles/trendlines), not
 *  to the click point: hline → above the line's center, hray → above its
 *  anchor point, vline → beside the line at mid-height. Always deterministic,
 *  follows the line while dragging, never relocates. */
let singlePanelW = 0;
let singlePanelH = 0;
function positionSinglePanel(kind: SingleKind, id: string): void {
  const px = singlePixels.value.find((s) => s.id === id && s.kind === kind);
  const pane = containerRef.value;
  if (!px || !pane) return;
  const chartW = pane.clientWidth - axisRightW.value;
  const chartH = pane.clientHeight - axisBottomH.value;
  const anchor =
    kind === "hline" ? { x: chartW / 2, y: px.y }
    : kind === "hray" ? { x: px.x, y: px.y }
    : { x: px.x, y: chartH / 2 };

  const place = () => {
    const p2 = singlePixels.value.find((s) => s.id === id && s.kind === kind);
    if (!p2 || !containerRef.value) return;
    const chartW2 = containerRef.value.clientWidth - axisRightW.value;
    const chartH2 = containerRef.value.clientHeight - axisBottomH.value;
    const a =
      kind === "hline" ? { x: chartW2 / 2, y: p2.y }
      : kind === "hray" ? { x: p2.x, y: p2.y }
      : { x: p2.x, y: chartH2 / 2 };
    // Same placement math as the trendline panel: the panel's LEFT edge is
    // anchored at the corner + gap, so x never depends on the panel width
    // (only the rare right-edge flip does) — no first-paint shift.
    const w = singlePanelW || PANEL_W;
    const h = singlePanelH || PANEL_H;
    const gap = 8;
    let x = a.x + gap;
    let y = a.y - h - gap;
    if (x + w > containerRef.value.clientWidth - 6) x = a.x - w - gap;
    if (y < 4) y = a.y + gap;
    x = Math.min(Math.max(4, x), Math.max(4, containerRef.value.clientWidth - w - 6));
    y = Math.min(Math.max(4, y), Math.max(4, containerRef.value.clientHeight - h - 6));
    singlePanelPos.value = { x, y };
  };

  place();
  if (!singlePanelEl.value) {
    // First paint: hidden until the real size is measured and placement
    // recomputed — the panel never appears at a wrong spot.
    singlePanelReady.value = false;
    void nextTick(() => {
      if (!singlePanelEl.value) return;
      singlePanelW = singlePanelEl.value.offsetWidth;
      singlePanelH = singlePanelEl.value.offsetHeight;
      place();
      singlePanelReady.value = true;
    });
  } else {
    singlePanelW = singlePanelEl.value.offsetWidth;
    singlePanelH = singlePanelEl.value.offsetHeight;
    singlePanelReady.value = true;
  }
}

/** Drag a one-click line: hline vertical, vline horizontal, hray both.
 *  A 3px dead zone keeps accidental micro-movements (e.g. during a
 *  double-click) from dragging the line. */
function onSingleDragStart(e: MouseEvent, kind: SingleKind, id: string): void {
  if (e.button !== 0 || !adapter || !containerRef.value) return;
  e.preventDefault();
  e.stopPropagation();
  rectMenu.value = null;
  closePalette();
  drawingsStore.selectedId = null;
  selectedRect.value = null;
  editPanelPos.value = null;
  drawingsStore.selectedLineId = null;
  selectedLine.value = null;
  linePanelPos.value = null;
  drawingsStore.selectedPolyId = null;
  selectedPoly.value = null;
  polyPanelPos.value = null;
  drawingsStore.selectedPositionId = null;
  selectedPos.value = null;
  posPanelPos.value = null;
  drawingsStore.selectedSingle = { kind, id };
  recalcRects();
  positionSinglePanel(kind, id);

  const startX = e.clientX;
  const startY = e.clientY;
  let moved = false;

  const onMove = (ev: MouseEvent) => {
    if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 3) return;
    moved = true;
    if (!adapter || !containerRef.value) return;
    const r = containerRef.value.getBoundingClientRect();
    const t = adapter.xToTime(ev.clientX - r.left);
    const p = adapter.yToPrice(ev.clientY - r.top);
    if (t === null || p === null) return;
    if (kind === "hline") {
      drawingsStore.updateSingle(kind, market.instrument, id, { price: snapToCandle(t, p, magnetActive.value).price });
    } else if (kind === "vline") {
      drawingsStore.updateSingle(kind, market.instrument, id, { time: snapToCandle(t, p, magnetActive.value).time });
    } else {
      const s = snapToCandle(t, p, magnetActive.value);
      drawingsStore.updateSingle(kind, market.instrument, id, { time: s.time, price: s.price });
    }
    recalcRects();
    positionSinglePanel(kind, id);
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function deleteSelectedSingle(): void {
  const sel = drawingsStore.selectedSingle;
  if (!sel) return;
  drawingsStore.removeSingle(sel.kind, market.instrument, sel.id);
  singlePanelPos.value = null;
  recalcRects();
}

/** Deselect the one-click line (used when another drawing gets selected so
 *  only one edit panel is ever open). */
function clearSingleSelection(): void {
  if (!drawingsStore.selectedSingle && !singlePanelPos.value) return;
  drawingsStore.selectedSingle = null;
  singlePanelPos.value = null;
  recalcRects();
}

/* ── Toolbar "Remove all drawings" ──────────────────────────────────────
 * The confirm lives in DrawingToolbar; this pane performs the wipe because
 * it also holds the edit panels / in-progress drawing state. */
watch(
  () => drawingsStore.clearRequest,
  () => {
    drawingsStore.clearAll(market.instrument);
    drawingState.value = null;
    polyState.value = null;
    posState.value = null;
    lineResize.value = null;
    selectedRect.value = null;
    editPanelPos.value = null;
    rectMenu.value = null;
    selectedLine.value = null;
    linePanelPos.value = null;
    linePaletteOpen.value = false;
    selectedPoly.value = null;
    polyPanelPos.value = null;
    polyPaletteOpen.value = false;
    selectedPos.value = null;
    posPanelPos.value = null;
    singlePanelPos.value = null;
    recalcRects();
  }
);

// Undo / redo swapped the store state: re-project the overlay in the SAME tick
// so the drawing snaps back instantly instead of waiting for the next data
// tick or pan/zoom (which made undo feel delayed by up to ~1s).
watch(
  () => drawingsStore.historyRevision,
  () => {
    // The restored snapshot may not contain the drawing whose edit panel is
    // open — drop those stale panels so they don't float over nothing.
    if (selectedRect.value && !drawingsStore.getFor(market.instrument).some((r) => r.id === selectedRect.value!.id)) {
      selectedRect.value = null;
      editPanelPos.value = null;
      rectMenu.value = null;
    }
    if (selectedLine.value && !drawingsStore.getLinesFor(market.instrument).some((l) => l.id === selectedLine.value!.id)) {
      selectedLine.value = null;
      linePanelPos.value = null;
      linePaletteOpen.value = false;
      lineResize.value = null;
    }
    if (selectedPoly.value && !drawingsStore.getPolysFor(market.instrument).some((p) => p.id === selectedPoly.value!.id)) {
      selectedPoly.value = null;
      polyPanelPos.value = null;
      polyPaletteOpen.value = false;
    }
    if (selectedPos.value && !drawingsStore.getPositionsFor(market.instrument).some((p) => p.id === selectedPos.value!.id)) {
      selectedPos.value = null;
      posPanelPos.value = null;
    }
    const ss = drawingsStore.selectedSingle;
    if (ss && !drawingsStore.getSingles(ss.kind, market.instrument).some((i) => i.id === ss.id)) {
      drawingsStore.selectedSingle = null;
      singlePanelPos.value = null;
    }
    recalcRectsNow();
  }
);

function setSingleColor(color: string): void {
  const sel = drawingsStore.selectedSingle;
  if (!sel) return;
  drawingsStore.updateSingle(sel.kind, market.instrument, sel.id, { color });
  recalcRects();
}

function setSingleDash(dash: DashStyle): void {
  const sel = drawingsStore.selectedSingle;
  if (!sel) return;
  drawingsStore.updateSingle(sel.kind, market.instrument, sel.id, { dash });
  recalcRects();
}



onMounted(async () => {
  await nextTick();
  if (!containerRef.value) return;
  adapter = createChartAdapter(containerRef.value);
  adapter.setOverlayPainter(paintChartLayers);
  adapter.setChromePainter(paintChromeLayers);
  adapter.setAxisPainter(paintPriceAxis);
  adapter.setTimeAxisPainter(paintTimeAxis);
  applyChartStyle();
  adapter.setTheme(themeStore.theme === "dark");
  applyChartStyle(); // re-apply saved axis/crosshair colors over the theme reset
  adapter.onChartCrash((err) => {
    console.error("[chart] LWC internal error", err);
    scheduleChartRebuild();
  });
  window.addEventListener("error", onWindowChartError);
  if (props.instrument) adapter.setInstrument(props.instrument);
  commitChartData(displayCandles.value, true); // sanitized + atomic (cached candles may be unsorted)
  // Measure the price/time scales once LWC has laid out its panes
  requestAnimationFrame(updateAxisSizes);
  // Make sure drawings stored from a previous session render as soon as the
  // chart can project them — not seconds later on the next stray event.
  loadSettleDeadline = performance.now() + 5000;
  extendRecalcFrames(300);

  // Debug/testing hook: lets E2E tests read the chart viewport precisely.
  (window as unknown as Record<string, unknown>).__tkChartAdapter = adapter;

  visibleCb = (range) => {
    // Track the price marker + redraw rectangles on every pan/zoom.
    // SYNCHRONOUS projection: LWC fires this callback during its own
    // render with the final coordinates, so updating the overlay DOM here
    // lands in the SAME paint as the moved candles — on weak iGPU laptops
    // a deferred (next-frame) projection made overlays visibly detach
    // from the chart while panning.
    updateBadgePosition();
    // Always re-project synchronously: LWC fires this callback during its
    // own render with the final coordinates, so updating the overlay DOM
    // here lands in the SAME paint as the moved candles. The previous
    // drag-pan fast path (tryPanShift) translated drawings by a compositor
    // delta that could drift from the candles during fast pans (rigidity
    // check + rAF-deferred canvas repaint), which made drawings visibly
    // slide off their anchors when panning quickly. Correctness > speed.
    clearPanShift();
    recalcRectsNow();
    if (!range) return;
    // Replay freezes the price scale; a pan/zoom/lazy-load into another price
    // regime must refit it or the candles sit outside the pinned range and
    // the pane looks blank. A step or a resize keeps the visible bars, so
    // this never moves a frozen scale on its own. Never while a gesture has
    // the scale thawed (autoscale already fits it in-pass — see
    // beginReplayScaleGesture).
    if (replay.active && !replayScaleThawed && performance.now() - lastChartResizeAt > 400) {
      adapter?.refitPriceToVisible();
    }
    if (lazyThrottled) return;
    if (range.from > 15) return;
    if (market.isLoading || market.isLoadingMore || !market.hasMore) return;
    lazyThrottled = true;
    void market.loadMore().finally(() => {
      setTimeout(() => (lazyThrottled = false), 400);
    });
  };
  adapter.subscribeVisibleRange(visibleCb);

  // Re-project price-anchored overlays whenever the series data changes:
  // autoScale refits the price scale after load / live ticks / corrections,
  // which shifts every pixel position — without this, rectangles sit at a
  // stale height for a moment after refresh before the next interaction.
  dataCb = () => {
    updateBadgePosition();
    updateAxisSizes();
    // A full commit can replace the visible candles in place (TF switch,
    // replay cut, lazy-load) without the logical range moving.
    if (replay.active && !replayScaleThawed && performance.now() - lastChartResizeAt > 400) {
      adapter?.refitPriceToVisible();
    }
    // Coalesced through recalcRects' rAF. NOTE: no settle-deadline
    // extension here — routine tail ticks must not keep the per-frame
    // settle loop alive; only full history commits extend it (a
    // perpetually-unprojectable drawing otherwise spun the loop at 60fps
    // and panning lagged as data grew).
    recalcRects();
  };
  adapter.subscribeDataChanged(dataCb);

  // Tab return after a long absence: the resync merges many candles and
  // the chart engine settles over several frames — keep re-projecting the
  // drawing overlay every frame for 2s so it lands on the SETTLED state
  // (future-extending drawings otherwise held a shrunken projection until
  // the next unrelated event).
  const onVisRecalc = () => {
    if (document.visibilityState === "visible") extendRecalcFrames(2000);
  };
  document.addEventListener("visibilitychange", onVisRecalc);
  visibilityRecalcCb = onVisRecalc;

  // Vertical drags & pinch-zoom change the PRICE scale without firing the
  // time-range callback — track pointer/wheel directly for instant reposition.
  const el = containerRef.value;
  const onInteract = (e: Event) => {
    updateBadgePosition();
    recalcRects();
    extendRecalcFrames(250);
    // Wheel = zoom. Thaw the replay scale for the gesture and freeze it again
    // once the wheel goes quiet (see beginReplayScaleGesture).
    if (e.type === "wheel" && isInChartArea(e as WheelEvent)) {
      beginReplayScaleGesture();
      scheduleReplayScaleFreeze(220);
    }
  };
  el.addEventListener("pointermove", onInteract, { passive: true });
  el.addEventListener("pointerdown", onInteract, { passive: true });
  el.addEventListener("wheel", onInteract, { passive: true });
  el.addEventListener("touchmove", onInteract, { passive: true });
  interactionEl = el;
  interactCb = onInteract;

  // Wheel-zoom over drawings: the drawing/demo hit layers sit ABOVE the
  // chart canvas as SIBLINGS of the chart container, so a wheel over a
  // rectangle/position never reaches Lightweight Charts and zoom silently
  // dies. The forwarder lives on the common ancestor (.chart-pane) and
  // re-dispatches any wheel whose target is an overlay onto the chart's
  // own canvas — but ONLY when the cursor is over the pane area (wheels
  // over the demo panel, legend etc. stay untouched).
  const onOverlayWheel = (e: WheelEvent) => {
    if ((e.target as HTMLElement)?.tagName === "CANVAS") return;
    // UI islands on the pane (indicator legend/settings, the Pine editor
    // dock) scroll their own content — never zoom the chart from them.
    const t = e.target as HTMLElement | null;
    if (t?.closest?.(".indicator-legend")) return;
    if (t?.closest?.(".pine-editor")) return;
    const canvas = el.querySelector("canvas");
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    canvas.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      deltaZ: e.deltaZ,
      deltaMode: e.deltaMode,
      clientX: e.clientX,
      clientY: e.clientY,
      screenX: e.screenX,
      screenY: e.screenY,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      metaKey: e.metaKey,
    }));
  };
  const paneHost = el.parentElement; // .chart-pane — contains the overlay layers too
  if (paneHost) {
    paneHost.addEventListener("wheel", onOverlayWheel, true);
    overlayWheelEl = paneHost;
    overlayWheelCb = onOverlayWheel;
  }

  // While any button is held over the chart (pan drag, price-axis scale
  // drag), re-project overlays EVERY frame so they stay glued to the canvas
  // render instead of trailing it by a frame on coarse timeframes.
  const onPointerDown = (e: PointerEvent) => {
    pointerHeld = true;
    // A press on the chart BODY is a pan (or a drawing/replay drag): thaw the
    // replay scale so the fit happens in-pass instead of a frame late. A press
    // on the price/time axis is a manual scale drag — LWC turns autoscale off
    // there and it must stay off. Drawing tools and replay picking don't move
    // the view, so leave them frozen.
    if (drawingsStore.activeTool === "cursor" && !replay.picking && isInChartArea(e)) {
      beginReplayScaleGesture();
      // Lightweight Charts only pans TIME when the body is dragged; in replay
      // the frozen scale therefore felt locked vertically ("X moves, Y does
      // not"). Treat a vertical body drag as a price-scale drag too. Only a
      // press on the chart canvas starts one — drawings, demo lines and the
      // replay tag have their own hit layers, and the axis keeps its own
      // gesture.
      if (
        replay.active &&
        e.pointerType !== "touch" && // touch already pans Y via LWC's vertTouchDrag
        !replayVDrag &&
        (e.target as HTMLElement | null)?.tagName === "CANVAS" &&
        containerRef.value
      ) {
        const paneH = containerRef.value.clientHeight - axisBottomH.value;
        if (paneH > 0) {
          replayVDrag = { lastY: e.clientY, paneH };
          window.addEventListener("pointermove", onReplayVDragMove, { passive: true });
        }
      }
    }
    extendRecalcFrames(300);
  };
  const onPointerUp = () => {
    pointerHeld = false;
    endReplayVDrag();
    // Pan ended: drop the compositor shift and re-project exact pixels for
    // the final range SYNCHRONOUSLY (clearing without projecting would show
    // one frame at pre-pan pixels), then keep the settle window fresh.
    clearPanShift();
    recalcRectsNow();
    extendRecalcFrames(200);
    // Freeze the replay scale at the range the pan/zoom settled on.
    endReplayScaleGesture();
  };
  el.addEventListener("pointerdown", onPointerDown, { passive: true });
  window.addEventListener("pointerup", onPointerUp, { passive: true });
  // A cancelled pointer (touch interrupted, window loses the gesture) must end
  // the held state too — otherwise a replay scale stays thawed for good.
  window.addEventListener("pointercancel", onPointerUp, { passive: true });
  pointerDownEl = el;
  pointerDownCb = onPointerDown;
  pointerUpCb = onPointerUp;

  // Rectangle / trendline drawing: intercept left-presses BEFORE Lightweight
  // Charts sees them (capture phase) so the chart does not pan while a drawing
  // tool is active. In cursor mode this handler does nothing and the chart
  // behaves normally.
  const onChartMouseDown = (e: MouseEvent) => {
    // Any click on the chart closes the indicator settings popup
    indSettingsOpen.value = false;
    maSettingsId.value = null;
    pineSettingsId.value = null;
    // Demo limit placement: a click sets the draft entry price
    if (demo.active && draft.value) {
      if (e.button !== 0 || !isInChartArea(e) || !adapter || !containerRef.value) return;
      e.preventDefault();
      e.stopPropagation();
      const r = containerRef.value.getBoundingClientRect();
      const p = adapter.yToPrice(e.clientY - r.top);
      if (p !== null) {
        // Shift the whole structure (SL/TP keep their distances to entry)
        const delta = p - draft.value.entry;
        draft.value.entry = p;
        draft.value.sl += delta;
        draft.value.tp += delta;
      }
      recalcRects();
      return;
    }
    // Replay picking: a click on the chart starts replay at that candle —
    // everything to the right of the line becomes hidden.
    if (replay.active && replay.picking) {
      if (e.button !== 0 || !isInChartArea(e) || !adapter || !containerRef.value) return;
      e.preventDefault();
      e.stopPropagation();
      const t = replayTimeAt(e.clientX);
      if (t === null) return;
      // Touch has no hover preview, so a tap must NOT cut immediately —
      // on phones the first touch used to slice the chart wherever the
      // user happened to tap. Coarse pointers: a tap only MOVES the
      // preview line; the ▶ button in the replay panel confirms the cut.
      if (window.matchMedia("(pointer: coarse)").matches) {
        pickTime.value = t;
        recalcRects();
        return;
      }
      replay.startAt(t);
      // Cut here: jump so the last candle sits at the right with free space
      focusReplayEdge();
      return;
    }
    // The price/time scales are not drawing surfaces — ignore presses there
    if (!isInChartArea(e)) return;
    // ── Measure tool (or Shift+click from any tool): two clicks — start,
    //    end. Third press dismisses; a new measure replaces a finished one.
    //    A PENDING measure ends on the next click even without Shift held
    //    (the user may release Shift between the two clicks).
    const wantMeasure =
      (drawingsStore.activeTool === "measure" || e.shiftKey || (measure.value && !measure.value.done)) &&
      e.button === 0 && !drawingState.value && !posState.value;
    if (wantMeasure) {
      e.preventDefault();
      e.stopPropagation();
      if (!adapter || !containerRef.value) return;
      const r = containerRef.value.getBoundingClientRect();
      const mt = adapter.xToTime(e.clientX - r.left);
      const mp = adapter.yToPrice(e.clientY - r.top);
      if (mt === null || mp === null) return;
      const m = measure.value;
      if (m && !m.done) {
        // Second click: end — the measure stays on the chart, tool deselects
        measure.value = { ...m, t2: mt, p2: mp, done: true };
        stopMeasureFollow();
        drawingsStore.activeTool = "cursor";
      } else if (m && m.done && !e.shiftKey) {
        // Third press: dismiss
        measure.value = null;
        stopMeasureFollow();
      } else {
        // First click (or Shift-replace): start, preview follows cursor
        measure.value = { t1: mt, p1: mp, t2: mt, p2: mp, done: false };
        startMeasureFollow();
      }
      recalcRects();
      return;
    }
    // A finished measure disappears on the next chart press / new drawing
    if (measure.value?.done) {
      measure.value = null;
      stopMeasureFollow();
    }
    const tool = drawingsStore.activeTool;
    if (tool === "hline" || tool === "hray" || tool === "vline") {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      createSingle(e, tool);
      return;
    }
    if (tool === "position") {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (posState.value) {
        finalizePos(e); // second click: SL + direction
      } else {
        beginPos(e); // first click: entry
      }
      return;
    }
    if ((tool !== "rectangle" && tool !== "trendline" && tool !== "polyline") || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (tool === "polyline") {
      handlePolyClick(e);
    } else if (drawingState.value) {
      // Second press of click -> move -> click. Touch sends no pointermove
      // between two taps, so the free corner must be moved to THIS press
      // before finalizing — otherwise the shape has zero size and is
      // discarded (mouse is unaffected: move already put it at the cursor).
      if (adapter && containerRef.value) {
        const r = containerRef.value.getBoundingClientRect();
        const t = adapter.xToTime(e.clientX - r.left);
        const p = adapter.yToPrice(e.clientY - r.top);
        if (t !== null && p !== null) {
          const s2 = snapToCandle(t, p, magnetActive.value);
          drawingState.value.time2 = s2.time;
          drawingState.value.price2 = s2.price;
        }
      }
      if (tool === "trendline" && shiftHeld.value) snapTrendlineAngle();
      finalizeDraw(); // second click of click -> move -> click
    } else {
      beginDraw(e);
    }
  };
  el.addEventListener("pointerdown", onChartMouseDown as AnyListener, true);
  chartMouseDownEl = el;
  chartMouseDownCb = onChartMouseDown;

  // Touch deselect: LWC prevent-defaults touches on its canvas, so the
  // browser never synthesizes a `click` there and the container's
  // @click (desktop deselect) never fires. Detect a stationary touch tap
  // with pointer events instead. Taps on drawing/demo hit targets are
  // excluded — their own @click handlers select/deselect.
  let tapPress: { x: number; y: number; onHit: boolean } | null = null;
  const onTapDown = (e: MouseEvent) => {
    if ((e as PointerEvent).pointerType === "mouse") return;
    const target = e.target as HTMLElement | null;
    tapPress = {
      x: e.clientX,
      y: e.clientY,
      onHit: !!target?.closest?.(".drawing-hit-layer, .demo-hit-layer"),
    };
  };
  const onTapUp = (e: MouseEvent) => {
    const press = tapPress;
    tapPress = null;
    if (!press || (e as PointerEvent).pointerType === "mouse" || press.onHit) return;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) return; // pan/scroll
    if (!isInChartArea(e)) return;
    onChartClick();
  };
  el.addEventListener("pointerdown", onTapDown as AnyListener, true);
  window.addEventListener("pointerup", onTapUp as AnyListener);
  tapDownEl = el;
  tapDownCb = onTapDown;
  tapUpCb = onTapUp;

  // Touch crosshair hold: panning must never light the crosshair — only a
  // press-and-hold does (TradingView-style), and it disappears again on
  // release. A hold that then drags keeps the crosshair riding the finger;
  // drift beyond the slack before the timer fires cancels it (that was a
  // pan); a second finger (pinch-zoom) cancels it too.
  const XHAIR_HOLD_MS = 350;
  const XHAIR_HOLD_SLACK = 10; // px of drift still counted as a hold
  const cancelTouchHold = () => {
    if (touchHoldTimer) {
      clearTimeout(touchHoldTimer);
      touchHoldTimer = null;
    }
    touchXhairHold.value = false;
  };
  const onTouchHoldDown = (e: PointerEvent) => {
    if (e.pointerType === "mouse") return;
    touchPointers++;
    if (touchPointers > 1) {
      cancelTouchHold();
      return;
    }
    touchHoldStart = { x: e.clientX, y: e.clientY };
    touchLast = { ...touchHoldStart };
    touchXhairLive.value = true;
    touchXhairHold.value = false;
    touchHoldTimer = setTimeout(() => {
      touchHoldTimer = null;
      if (!touchXhairLive.value || !touchLast) return;
      // A stationary touch generates no pointermove — drive the crosshair
      // to the held position directly.
      touchXhairHold.value = true;
      pointerInChart.value = true;
      computeSnapXhair(touchLast.x, touchLast.y);
    }, XHAIR_HOLD_MS);
  };
  const onTouchHoldMove = (e: PointerEvent) => {
    if (e.pointerType === "mouse") return;
    touchLast = { x: e.clientX, y: e.clientY };
    if (
      touchHoldTimer &&
      touchHoldStart &&
      Math.hypot(e.clientX - touchHoldStart.x, e.clientY - touchHoldStart.y) > XHAIR_HOLD_SLACK
    ) {
      cancelTouchHold(); // moving before the hold fires = pan
    }
  };
  const onTouchHoldUp = (e: PointerEvent) => {
    if (e.pointerType === "mouse") return;
    touchPointers = Math.max(0, touchPointers - 1);
    if (touchPointers > 0) return; // pinch still in progress
    cancelTouchHold();
    touchHoldStart = null;
    touchXhairLive.value = false;
    // Deterministic hide on release — drawing interactions manage their
    // own crosshair (magnet snapping), so leave those alone.
    if (!drawingToolActive.value && !shiftSnapping.value) {
      snapXhair.value = null;
    }
  };
  el.addEventListener("pointerdown", onTouchHoldDown, true);
  el.addEventListener("pointermove", onTouchHoldMove, true);
  window.addEventListener("pointerup", onTouchHoldUp, true);
  window.addEventListener("pointercancel", onTouchHoldUp, true);
  touchHoldDownEl = el;
  touchHoldDownCb = onTouchHoldDown;
  touchHoldMoveCb = onTouchHoldMove;
  touchHoldUpCb = onTouchHoldUp;

  // Double-click finishes an in-progress polyline (TradingView-style);
  // the second press of the double-click adds no vertex (see handlePolyClick).
  const onChartDblClick = (e: MouseEvent) => {
    if (drawingsStore.activeTool !== "polyline" || !polyState.value) return;
    e.preventDefault();
    e.stopPropagation();
    finalizePoly();
  };
  el.addEventListener("dblclick", onChartDblClick as AnyListener);
  chartDblClickEl = el;
  chartDblClickCb = onChartDblClick;

  // Right-click ON THE CHART PANE: cancel in-progress drawing, deselect,
  // back to cursor. Scoped to the pane so the browser context menu still
  // works everywhere else in the app.
  const paneEl = (el.closest(".chart-pane") as HTMLElement | null) ?? el;
  const onPaneContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Right-click ON a rectangle → TradingView-style context menu for it
    const target = e.target as HTMLElement | null;
    const rectEl = target?.closest?.(".drawing-hit-rect") as HTMLElement | null;
    const rectId = rectEl?.getAttribute("data-rect-id") ?? null;
    if (rectId) {
      if (drawingsStore.activeTool !== "cursor") drawingsStore.activeTool = "cursor";
      drawingsStore.selectedId = rectId;
      selectedRect.value = drawingsStore.getFor(market.instrument).find((r) => r.id === rectId) ?? null;
      recalcRects();
      positionEditPanel(rectId);
      const paneRect = paneEl.getBoundingClientRect();
      // Keep the menu inside the pane (measured once mounted, fallback below)
      const pos = clampToPane(e.clientX - paneRect.left, e.clientY - paneRect.top, editMenuEl.value);
      rectMenu.value = { id: rectId, x: pos.x, y: pos.y };
      closePalette();
      return;
    }
    rectMenu.value = null;
    closePalette();
    if (drawingsStore.activeTool !== "cursor") drawingsStore.activeTool = "cursor";
    cancelDraw();
    if (drawingsStore.selectedId || selectedRect.value) {
      drawingsStore.selectedId = null;
      selectedRect.value = null;
      editPanelPos.value = null;
      recalcRects();
    }
    if (drawingsStore.selectedLineId || selectedLine.value) {
      drawingsStore.selectedLineId = null;
      selectedLine.value = null;
      linePanelPos.value = null;
      linePaletteOpen.value = false;
      recalcRects();
    }
    if (drawingsStore.selectedPolyId || selectedPoly.value) {
      drawingsStore.selectedPolyId = null;
      selectedPoly.value = null;
      polyPanelPos.value = null;
      polyPaletteOpen.value = false;
      recalcRects();
    }
    if (drawingsStore.selectedPositionId || selectedPos.value) {
      drawingsStore.selectedPositionId = null;
      selectedPos.value = null;
      posPanelPos.value = null;
      recalcRects();
    }
    if (drawingsStore.selectedSingle) {
      drawingsStore.selectedSingle = null;
      singlePanelPos.value = null;
      recalcRects();
    }
  };
  paneEl.addEventListener("contextmenu", onPaneContextMenu as AnyListener);
  paneCtxEl = paneEl;
  paneCtxCb = onPaneContextMenu;

  // Escape aborts an in-progress drawing; Delete removes the selected rectangle
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      cancelDraw();
      rectMenu.value = null;
      closePalette();
      linePaletteOpen.value = false;
      polyPaletteOpen.value = false;
    } else if (e.key === "Delete" || e.key === "Backspace") {
      // Never hijack typing inside form fields
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (selectedRect.value) {
        e.preventDefault();
        deleteSelected();
      } else if (selectedLine.value) {
        e.preventDefault();
        deleteSelectedLine();
      } else if (selectedPoly.value) {
        e.preventDefault();
        deleteSelectedPoly();
      } else if (selectedPos.value) {
        e.preventDefault();
        deleteSelectedPos();
      } else if (drawingsStore.selectedSingle) {
        e.preventDefault();
        deleteSelectedSingle();
      }
    }
  };
  window.addEventListener("keydown", onKey as AnyListener);
  escCb = onKey;

  // Magnet modifier: holding Ctrl forces snap-to-candle while held (the
  // toolbar magnet button latches it — the store's magnetActive drives both
  // the button highlight and the snapping crosshair). Blur clears the held
  // state so Ctrl released outside the window can't stick on.
  const onMagnetKey = (e: KeyboardEvent) => {
    if (e.key === "Control") {
      drawingsStore.setCtrlHeld(e.type === "keydown");
      if (e.type === "keyup") {
        // Releasing Ctrl must NOT drop the crosshair: re-project it at the
        // last pointer position (magnet -> cursor mode) instead of wiping it
        // and waiting for the next mouse move — Ctrl+Z / Ctrl+Y left the
        // v/h lines invisible until the cursor was wiggled again.
        if (lastPtrClient) computeSnapXhair(lastPtrClient.clientX, lastPtrClient.clientY);
        else snapXhair.value = null;
      }
    }
  };
  const onMagnetBlur = () => {
    drawingsStore.setCtrlHeld(false);
    snapXhair.value = null;
  };
  window.addEventListener("keydown", onMagnetKey);
  window.addEventListener("keyup", onMagnetKey);
  window.addEventListener("blur", onMagnetBlur);
  magnetKeyCb = onMagnetKey;
  magnetBlurCb = onMagnetBlur;

  const onShiftKey = (e: KeyboardEvent) => {
    if (e.key !== "Shift") return;
    shiftHeld.value = e.type === "keydown";
    const drawingTrend = !!drawingState.value && drawingsStore.activeTool === "trendline";
    if (!drawingTrend && !lineResize.value) return;
    if (e.type === "keydown") {
      if (drawingTrend) snapTrendlineAngle();
      else snapLineHandleAngle();
      syncCrosshairMode();
      recalcRects();
    } else {
      replayPointerAt(lastPtrClient);
      syncCrosshairMode();
      recalcRects();
    }
  };
  const onShiftBlur = () => {
    shiftHeld.value = false;
  };
  window.addEventListener("keydown", onShiftKey);
  window.addEventListener("keyup", onShiftKey);
  window.addEventListener("blur", onShiftBlur);
  shiftKeyCb = onShiftKey;
  shiftBlurCb = onShiftBlur;

  // Undo (Ctrl+Z) / Redo (Ctrl+Y) — TradingView-style. Only acts when the
  // current chart actually has a drawing history (i.e. the user has drawn or
  // edited something on this symbol); opening a fresh chart does nothing.
  const onUndoKey = (e: KeyboardEvent) => {
    if (!e.ctrlKey || e.metaKey || e.altKey) return;
    // Match the PHYSICAL key (e.code), not e.key: with a non-Latin keyboard
    // layout active (Persian, Arabic, Russian…) Ctrl+Z arrives as key "ظ",
    // "ز" or "я", so the shortcut died on those machines while the toolbar
    // button kept working. e.code is layout-independent.
    const isZ = e.code === "KeyZ" || e.key?.toLowerCase() === "z";
    const isY = e.code === "KeyY" || e.key?.toLowerCase() === "y";
    if (!isZ && !isY) return;
    const sym = market.instrument;
    if (!sym) return;
    // Don't steal the shortcut while typing in an input/textarea.
    const t = e.target as HTMLElement;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    e.preventDefault();
    // Ctrl+Z = undo; Ctrl+Shift+Z and Ctrl+Y = redo (both conventions).
    if (isZ && !e.shiftKey) {
      if (drawingsStore.canUndo(sym)) drawingsStore.undo(sym);
    } else if (drawingsStore.canRedo(sym)) {
      drawingsStore.redo(sym);
    }
  };
  window.addEventListener("keydown", onUndoKey);
  undoKeyCb = onUndoKey;

  // Invert price scale — Ctrl+I, same as TradingView. Toggles high prices
  // to the bottom and back; no toolbar button by design. Drawings, MAs,
  // Pine plots, replay tags and demo lines are all price-anchored (they
  // project through the chart's own price<->pixel conversion), so they
  // follow the flip; the overlay is re-projected here to land in the same
  // paint as the re-rendered candles.
  const onInvertKey = (e: KeyboardEvent) => {
    if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    // Physical key like Ctrl+Z: a Persian/Arabic layout reports "ی"/"ي",
    // so e.key alone would make the shortcut dead on those machines.
    if (e.code !== "KeyI" && e.key?.toLowerCase() !== "i") return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    e.preventDefault();
    scaleInverted.value = !scaleInverted.value;
    adapter?.setInvertScale(scaleInverted.value);
    recalcRects();
    extendRecalcFrames(120);
  };
  window.addEventListener("keydown", onInvertKey);
  invertKeyCb = onInvertKey;

  // Track the cursor globally (not just over the chart) so the magnet
  // toggle replay always uses the CURRENT pointer position, even when it
  // last passed over the edit panel or a toolbar.
  const onAnyMove = (e: PointerEvent) => {
    lastPtrClient = { clientX: e.clientX, clientY: e.clientY };
  };
  window.addEventListener("pointermove", onAnyMove, { passive: true });
  magnetAnyMoveCb = onAnyMove;

  // Snapping crosshair tracking: while a drawing tool + magnet are active,
  // the native crosshair is hidden and this one sticks to candle high/low
  // (or to the Shift-snapped trendline end). The last pointer position is
  // kept so the snapped crosshair appears the INSTANT Ctrl or Shift is
  // held — before any mouse movement. Position updates are coalesced to
  // one per animation frame: high-polling mice fire many pointermove
  // events per frame and per-event reactive flushes would waste the frame
  // budget and stall the lines behind fast moves.
  let xhairPending: { x: number; y: number } | null = null;
  const flushXhair = () => {
    xhairRaf = 0;
    if (!xhairPending) return;
    computeSnapXhair(xhairPending.x, xhairPending.y);
    xhairPending = null;
  };
  const onXhairMove = (e: MouseEvent) => {
    // TradingView-style: the crosshair keeps tracking while the cursor hovers
    // a DRAWING. The drawing/demo hit layers are SIBLINGS of the chart
    // container (their moves never bubble into it), so the listeners live on
    // the pane and this allow-list decides what counts as chart surface.
    // Floating UI islands (edit panels, context menus, legend, settings,
    // demo panel) still hide it — a tracking crosshair would paint its
    // body-level lines right over their controls.
    const t = e.target;
    if (
      t instanceof Element &&
      !t.closest(".chart-container, .drawing-hit-layer, .demo-hit-layer, .chart-symbol-label")
    ) {
      onXhairLeave();
      return;
    }
    lastPtrClient = { clientX: e.clientX, clientY: e.clientY };
    pointerInChart.value = true;
    xhairPending = { x: e.clientX, y: e.clientY };
    if (!xhairRaf) xhairRaf = requestAnimationFrame(flushXhair);
  };
  const onXhairLeave = () => {
    lastPtrClient = null;
    pointerInChart.value = false;
    xhairPending = null;
    if (xhairRaf) {
      cancelAnimationFrame(xhairRaf);
      xhairRaf = 0;
    }
    snapXhair.value = null;
  };
  paneEl.addEventListener("pointermove", onXhairMove);
  paneEl.addEventListener("pointerleave", onXhairLeave);
  xhairMoveEl = paneEl;
  xhairMoveCb = onXhairMove;
  xhairLeaveCb = onXhairLeave;

  // The overlay crosshair replaces the native one EVERYWHERE — the default
  // mode draws it with a gap at the pointer so the OS cross cursor stays
  // clearly visible on top of the lines. It only computes while the pointer
  // is over a chart surface (container or drawing/demo hit layers — hovering
  // a drawing keeps the lines) and hides over floating UI islands/header.
  const syncCrosshairMode = () => {
    adapter?.setCrosshairVisible(false);
    if ((shiftSnapping.value || pointerInChart.value) && lastPtrClient) {
      computeSnapXhair(lastPtrClient.clientX, lastPtrClient.clientY);
    } else {
      snapXhair.value = null;
    }
  };
  syncCrosshairMode();
  crosshairModeStop = watch(
    [drawingToolActive, magnetActive, shiftSnapping],
    syncCrosshairMode
  );

  // A mouseup released OUTSIDE the browser window never reaches us — without
  // this, the half-drawn preview stays alive and the next chart click
  // finalizes it as a duplicate rectangle.
  const onWindowLost = () => {
    cancelDraw();
    // A lost pointer ends any drag-pan: re-project exact pixels immediately.
    clearPanShift();
    recalcRectsNow();
    touchPointers = 0;
    touchHoldStart = null;
    touchXhairLive.value = false;
    if (touchHoldTimer) {
      clearTimeout(touchHoldTimer);
      touchHoldTimer = null;
    }
    touchXhairHold.value = false;
  };
  window.addEventListener("blur", onWindowLost);
  window.addEventListener("pointercancel", onWindowLost as AnyListener);
  windowLostCb = onWindowLost;

  // Countdown text + position tick (position also updates on pan/zoom above)
  updateCountdown();
  countdownTimer = setInterval(updateCountdown, 200);

  ro = new ResizeObserver(() => {
    const el = containerRef.value;
    if (!el || !adapter) return;
    const { clientWidth, clientHeight } = el;
    if (clientWidth === 0 || clientHeight === 0) return; // hidden mid-layout
    // Compare in the SAME even-pixel space applyChartResize lands on, so a
    // fractional intermediate layout doesn't count as a new size.
    paneW = Math.max(2, Math.floor(clientWidth / 2) * 2);
    paneH = Math.max(2, Math.floor(clientHeight / 2) * 2);
    if (lastAppliedW === 0) {
      // First layout: the chart is created at its resting size — normal fit.
      applyChartResize(paneW, paneH);
      armResizeSettle();
      return;
    }
    if (paneW === lastAppliedW && paneH === lastAppliedH) {
      // Same size — re-arm the settle timer (the tail of a burst can hold the
      // final tick while an early frame already applied it).
      updateSlideOffset();
      armResizeSettle();
      return;
    }
    // A width change re-fits the price scale (its range is derived from the
    // visible bars), so pin the range for the whole slide. Only its WIDTH may
    // change — the chart must not move vertically while a panel or rail does.
    if (!slideActive) {
      slideActive = true;
      slideStartedAt = performance.now();
      adapter.holdPriceScale();
    }
    if (paneW > lastAppliedW) {
      // Grow: give the canvas headroom ONCE, then let the widening pane reveal
      // already-rendered pixels (no per-frame library re-render).
      applyChartResize(paneW + RESIZE_GROW_MARGIN, Math.max(paneH, lastAppliedH));
    } else if (paneH > lastAppliedH) {
      // A taller pane cannot be revealed — resize the height (width kept).
      applyChartResize(lastAppliedW, paneH);
    } else {
      // Shrink (or grow within the granted headroom): the pane crops/reveals
      // the canvas. Nothing to render — only the overlay offset changes.
      updateSlideOffset();
    }
    armResizeSettle();
  });
  ro.observe(containerRef.value);
  // The fixed body-level tag layer tracks the pane's viewport position on
  // every resize (fullscreen, panel toggles, orientation) as well.
  window.addEventListener("resize", updatePaneRect);
  updatePaneRect();
});

onBeforeUnmount(() => {
  if (resizeTimer !== null) {
    clearTimeout(resizeTimer);
    resizeTimer = null;
  }
  document.removeEventListener("pointerdown", indSettingsOutside, true);
  // A VP anchor drag can't survive unmount — drop its listeners frozen.
  window.removeEventListener("pointermove", onVpDragMove);
  window.removeEventListener("pointerup", onVpDragUp);
  window.removeEventListener("pointercancel", onVpDragUp);
  if (visibleCb && adapter) adapter.unsubscribeVisibleRange(visibleCb);
  if (dataCb && adapter) adapter.unsubscribeDataChanged(dataCb);
  if (countdownTimer) clearInterval(countdownTimer);
  stopHold();
  stopPickingListeners();
  endReplayVDrag();
  demoLineDrag = null;
  if (replayTimer) {
    clearInterval(replayTimer);
    replayTimer = null;
  }
  if (replayScaleFreezeTimer !== null) {
    clearTimeout(replayScaleFreezeTimer);
    replayScaleFreezeTimer = null;
  }
  if (interactionEl && interactCb) {
    interactionEl.removeEventListener("pointermove", interactCb);
    interactionEl.removeEventListener("pointerdown", interactCb);
    interactionEl.removeEventListener("wheel", interactCb);
    interactionEl.removeEventListener("touchmove", interactCb);
  }
  if (overlayWheelEl && overlayWheelCb) {
    overlayWheelEl.removeEventListener("wheel", overlayWheelCb, true);
  }
  if (chartMouseDownEl && chartMouseDownCb) {
    chartMouseDownEl.removeEventListener("pointerdown", chartMouseDownCb as AnyListener, true);
  }
  if (tapDownEl && tapDownCb) {
    tapDownEl.removeEventListener("pointerdown", tapDownCb as AnyListener, true);
  }
  if (tapUpCb) {
    window.removeEventListener("pointerup", tapUpCb as AnyListener);
  }
  if (chartDblClickEl && chartDblClickCb) {
    chartDblClickEl.removeEventListener("dblclick", chartDblClickCb as AnyListener);
  }
  if (recalcRaf) cancelAnimationFrame(recalcRaf);
  if (pointerDownEl && pointerDownCb) {
    pointerDownEl.removeEventListener("pointerdown", pointerDownCb);
  }
  if (pointerUpCb) {
    window.removeEventListener("pointerup", pointerUpCb);
    window.removeEventListener("pointercancel", pointerUpCb);
  }
  if (paneCtxEl && paneCtxCb) {
    paneCtxEl.removeEventListener("contextmenu", paneCtxCb as AnyListener);
  }
  if (escCb) {
    window.removeEventListener("keydown", escCb as AnyListener);
  }
  if (magnetKeyCb) {
    window.removeEventListener("keydown", magnetKeyCb);
    window.removeEventListener("keyup", magnetKeyCb);
  }
  if (magnetBlurCb) {
    window.removeEventListener("blur", magnetBlurCb);
  }
  if (shiftKeyCb) {
    window.removeEventListener("keydown", shiftKeyCb);
    window.removeEventListener("keyup", shiftKeyCb);
  }
  if (shiftBlurCb) {
    window.removeEventListener("blur", shiftBlurCb);
  }
  if (undoKeyCb) {
    window.removeEventListener("keydown", undoKeyCb);
  }
  if (invertKeyCb) {
    window.removeEventListener("keydown", invertKeyCb);
  }
  window.removeEventListener("resize", updatePaneRect);
  if (magnetAnyMoveCb) {
    window.removeEventListener("pointermove", magnetAnyMoveCb);
  }
  if (xhairMoveEl && xhairMoveCb) {
    xhairMoveEl.removeEventListener("pointermove", xhairMoveCb);
    xhairMoveEl.removeEventListener("pointerleave", xhairLeaveCb!);
  }
  if (touchHoldDownEl && touchHoldDownCb) {
    touchHoldDownEl.removeEventListener("pointerdown", touchHoldDownCb, true);
    touchHoldDownEl.removeEventListener("pointermove", touchHoldMoveCb!, true);
  }
  if (touchHoldUpCb) {
    window.removeEventListener("pointerup", touchHoldUpCb, true);
    window.removeEventListener("pointercancel", touchHoldUpCb, true);
  }
  if (touchHoldTimer) {
    clearTimeout(touchHoldTimer);
    touchHoldTimer = null;
  }
  crosshairModeStop?.();
  if (xhairRaf) {
    cancelAnimationFrame(xhairRaf);
    xhairRaf = 0;
  }
  adapter?.setCrosshairVisible(true);
  if (windowLostCb) {
    window.removeEventListener("blur", windowLostCb);
    window.removeEventListener("pointercancel", windowLostCb as AnyListener);
  }
  if (visibilityRecalcCb) {
    document.removeEventListener("visibilitychange", visibilityRecalcCb);
    visibilityRecalcCb = null;
  }
  stopMeasureFollow();
  if (onMouseMoveRef) {
    window.removeEventListener("pointermove", onMouseMoveRef);
  }
  ro?.disconnect();
  window.removeEventListener("error", onWindowChartError);
  adapter?.destroy();
  adapter = null;
});
</script>

<template>
  <div ref="paneRef" class="chart-pane" :class="{ restoring: chartRestorePending }">
    <!-- Top-left symbol label like TradingView — transparent, only letters with flags -->
    <div v-if="instrument" class="chart-symbol-label">
      <span class="label-text" :style="{ color: autoInkColor }">
        <template v-for="(part, idx) in symbolParts(instrument)" :key="part">
          <img v-if="flagFor(part).type === 'img'" :src="flagFor(part).value" :alt="part" class="flag-img" />
          <span v-else class="flag-emoji">{{ flagFor(part).value }}</span>
          {{ part }}
          <span v-if="idx === 0 && symbolParts(instrument).length > 1"> / </span>
        </template>
        - {{ timeframeBadge }}
        - {{ instrument && providerOf(instrument) === "binance" ? "BINANCE" : providerOf(instrument) === "dukascopy" ? "DUKASCOPY" : providerOf(instrument) === "ctrader" ? "CTRADER" : "OANDA" }}
      </span>
    </div>

    <!-- Indicator legend (TradingView-style): one row per indicator,
         stacked UNDER the symbol label — never overlapping. SMA/EMA carry
         one row PER instance (multi-add with own length/color). -->
    <div v-if="instrument" class="indicator-legend">
      <div v-for="m in indicators.maCurrentList()" :key="m.id" class="legend-row">
        <span class="ind-legend-name" :style="{ color: m.color }" :class="{ off: !m.visible }">{{ m.kind === "sma" ? "SMA" : "EMA" }} {{ m.length }}</span>
        <button class="ind-legend-btn" type="button" :title="m.visible ? 'Hide' : 'Show'" @click="indicators.patchMaInstance(m.id, { visible: !m.visible })">
          <svg v-if="m.visible" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" /><circle cx="12" cy="12" r="2.6" /></svg>
          <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5c2 0 3.7.6 5.1 1.5M22 12s-3.5 6.5-10 6.5c-2 0-3.7-.6-5.1-1.5" /><path d="M4 20L20 4" /></svg>
        </button>
        <button class="ind-legend-btn" type="button" title="Settings" @click="maSettingsId = maSettingsId === m.id ? null : m.id">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h0a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h0a1.7 1.7 0 0 0 1.87-.34l-.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v0a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z" /></svg>
        </button>
        <button class="ind-legend-btn" type="button" title="Remove" @click="indicators.removeMaInstance(m.id)">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
        <div v-if="maSettingsId === m.id" class="ind-settings ma-settings" @click.stop>
          <div class="ind-settings-title">{{ m.kind === "sma" ? "SMA" : "EMA" }} {{ m.length }} — settings</div>
          <div class="ind-set-row">
            <input class="ind-set-color" type="color" :value="m.color" @input="indicators.patchMaInstance(m.id, { color: ($event.target as HTMLInputElement).value })" :aria-label="m.kind.toUpperCase() + ' color'" />
            <input class="rsi-num" type="number" min="2" max="500" :value="m.length" @change="indicators.patchMaInstance(m.id, { length: Number(($event.target as HTMLInputElement).value) })" :aria-label="m.kind.toUpperCase() + ' length'" />
            <span class="ma-len-hint">period</span>
          </div>
        </div>
      </div>
      <div v-if="indicators.sessionsAdded" class="legend-row">
      <span class="ind-legend-name" :class="{ off: !indicators.sessionsVisible }">Sessions</span>
      <button class="ind-legend-btn" type="button" :title="indicators.sessionsVisible ? 'Hide' : 'Show'" @click="indicators.sessionsVisible = !indicators.sessionsVisible">
        <svg v-if="indicators.sessionsVisible" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" />
          <circle cx="12" cy="12" r="2.6" />
        </svg>
        <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2 12s3.5-6.5 10-6.5c2 0 3.7.6 5.1 1.5M22 12s-3.5 6.5-10 6.5c-2 0-3.7-.6-5.1-1.5" />
          <path d="M4 20L20 4" />
        </svg>
      </button>
      <button class="ind-legend-btn" type="button" title="Settings" @click="indSettingsOpen = !indSettingsOpen">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h0a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h0a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v0a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z" />
        </svg>
      </button>
      <button class="ind-legend-btn" type="button" title="Remove" @click="indicators.removeSessions()">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
      <!-- Settings popup: enable/rename/recolor sessions; built-in windows
           are chained to real market opens and shown in the VISITOR's own
           local clock (DST adjusts itself); custom sessions are free. -->
      <div v-if="indSettingsOpen" class="ind-settings" @click.stop>
        <div class="ind-settings-title">Sessions — settings</div>
        <div v-for="s in indicators.defs" :key="s.id" class="ind-set-row ind-set-edit">
          <input type="checkbox" v-model="indicators.sessionsEnabled[s.id]" />
          <input
            class="ind-set-color"
            type="color"
            v-model="s.color"
            :aria-label="s.id + ' color'"
            :title="'Color of ' + s.name"
          />
          <input
            class="ind-set-name"
            type="text"
            v-model="s.name"
            maxlength="20"
            :aria-label="s.id + ' name'"
          />
          <span class="ind-set-time">{{ sessionWindowLocal(s) }}</span>
          <span class="ind-set-city">{{ s.city }}</span>
        </div>
        <div v-for="s in indicators.customs" :key="s.id" class="ind-set-row ind-set-edit">
          <input type="checkbox" v-model="indicators.sessionsEnabled[s.id]" />
          <input
            class="ind-set-color"
            type="color"
            v-model="s.color"
            :aria-label="s.id + ' color'"
            :title="'Color of ' + s.name"
          />
          <input
            class="ind-set-name"
            type="text"
            v-model="s.name"
            maxlength="20"
            :aria-label="s.id + ' name'"
          />
          <input class="ind-set-time" type="time" :value="toTimeStr(s.start)" @change="onCustomTimeChange(s, 'start', $event)" />
          <input class="ind-set-time" type="time" :value="toTimeStr(s.end)" @change="onCustomTimeChange(s, 'end', $event)" />
          <span class="ind-set-city">Custom</span>
          <button
            class="ind-set-remove"
            type="button"
            :title="'Delete ' + s.name"
            :aria-label="'Delete ' + s.name"
            @click="indicators.removeCustomSession(s.id)"
          >✕</button>
        </div>
        <!-- Add a new custom session (visitor's local clock) -->
        <div class="ind-set-add">
          <input class="ind-set-name" type="text" v-model="newSessName" maxlength="20" placeholder="Session name" aria-label="New session name" />
          <input class="ind-set-color" type="color" v-model="newSessColor" aria-label="New session color" title="Color" />
          <input class="ind-set-time" type="time" v-model="newSessStart" aria-label="New session start" />
          <input class="ind-set-time" type="time" v-model="newSessEnd" aria-label="New session end" />
          <button class="ind-set-add-btn" type="button" title="Add session" @click="onAddSession">+ Add</button>
        </div>
        <label class="ind-set-row">
          <input type="checkbox" v-model="indicators.sessionsLabels" />
          <span>Show session names</span>
        </label>
      </div>
      </div>
      <div v-if="indicators.vpAdded" class="legend-row">
        <span class="ind-legend-name" :style="{ color: indicators.vpPocColor }" :class="{ off: !indicators.vpVisible }">VP</span>
        <button class="ind-legend-btn" type="button" :title="indicators.vpVisible ? 'Hide' : 'Show'" @click="indicators.vpVisible = !indicators.vpVisible">
          <svg v-if="indicators.vpVisible" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" /><circle cx="12" cy="12" r="2.6" /></svg>
          <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5c2 0 3.7.6 5.1 1.5M22 12s-3.5 6.5-10 6.5c-2 0-3.7-.6-5.1-1.5" /><path d="M4 20L20 4" /></svg>
        </button>
        <button class="ind-legend-btn" type="button" title="Settings" @click="vpSettingsOpen = !vpSettingsOpen">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h0a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h0a1.7 1.7 0 0 0 1.87-.34l-.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v0a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z" /></svg>
        </button>
        <button class="ind-legend-btn" type="button" title="Remove" @click="indicators.removeVp()">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
        <div v-if="vpSettingsOpen" class="ind-settings vp-settings" @click.stop>
          <div class="ind-settings-title">Volume Profile — settings</div>
          <div class="ind-set-row">
            <input class="ind-set-color" type="color" v-model="indicators.vpUpColor" aria-label="Up volume color" title="Up volume" />
            <input class="ind-set-color" type="color" v-model="indicators.vpDownColor" aria-label="Down volume color" title="Down volume" />
            <span class="ma-len-hint">up / down</span>
          </div>
          <div class="ind-set-row">
            <input class="ind-set-color" type="color" v-model="indicators.vpPocColor" aria-label="POC color" title="POC line" />
            <input class="ind-set-color" type="color" v-model="indicators.vpVaColor" aria-label="Value Area color" title="Value Area lines" />
            <span class="ma-len-hint">poc / va</span>
          </div>
          <div class="ind-set-row">
            <input class="rsi-num" type="number" min="1" max="200" v-model.number="indicators.vpRows" aria-label="Row count" />
            <span class="ma-len-hint">rows</span>
            <input class="rsi-num" type="number" min="0" max="100" v-model.number="indicators.vpVaPercent" aria-label="Value area percent" />
            <span class="ma-len-hint">% va</span>
          </div>
          <div class="ind-set-row">
            <input class="rsi-num" type="number" min="5" max="80" v-model.number="indicators.vpWidthPercent" aria-label="Histogram width percent" />
            <span class="ma-len-hint">% width</span>
            <label class="vp-set-check">
              <input type="checkbox" v-model="indicators.vpShowPocLabel" aria-label="Show POC label" />
              <span>POC label</span>
            </label>
            <label class="vp-set-check">
              <input type="checkbox" v-model="indicators.vpShowVaLines" aria-label="Show Value Area lines" />
              <span>VA lines</span>
            </label>
          </div>
          <div class="vp-set-hint">Drag the dashed lines to resize the range</div>
        </div>
      </div>
      <!-- Pine Script user indicators: same legend controls as the built-ins
           (eye / inputs / remove) plus the script editor pencil. -->
      <div v-for="pid in pine.currentAdded()" :key="pid" class="legend-row">
        <button
          v-if="pine.runtimeErrors[pid]"
          class="ind-legend-btn"
          type="button"
          style="color: var(--offline); font-size: 12px; font-weight: 800; line-height: 1"
          :title="`Script error, line ${pine.runtimeErrors[pid]!.line}: ${pine.runtimeErrors[pid]!.message} — click to edit`"
          aria-label="Script error — open the editor"
          @click.stop="pine.openEditor(pid)"
        >!</button>
        <span class="ind-legend-name pine-legend-name" :class="{ off: !pine.isVisible(market.instrument, pid) }">
          <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" style="opacity:0.75"><text x="3" y="17" font-size="13" font-weight="700" font-family="Georgia, serif" font-style="italic" fill="currentColor">ƒx</text></svg>
          {{ pineScriptName(pid) }}
        </span>
        <button class="ind-legend-btn" type="button" :title="pine.isVisible(market.instrument, pid) ? 'Hide' : 'Show'" @click="pine.setVisible(market.instrument, pid, !pine.isVisible(market.instrument, pid))">
          <svg v-if="pine.isVisible(market.instrument, pid)" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" /><circle cx="12" cy="12" r="2.6" /></svg>
          <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5c2 0 3.7.6 5.1 1.5M22 12s-3.5 6.5-10 6.5c-2 0-3.7-.6-5.1-1.5" /><path d="M4 20L20 4" /></svg>
        </button>
        <button v-if="pineInputsFor(pid).length > 0" class="ind-legend-btn" type="button" title="Inputs" @click="pineSettingsId = pineSettingsId === pid ? null : pid">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h0a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h0a1.7 1.7 0 0 0 1.87-.34l-.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v0a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z" /></svg>
        </button>
        <button class="ind-legend-btn" type="button" title="Edit script" @click.stop="pine.openEditor(pid)">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
        </button>
        <button class="ind-legend-btn" type="button" title="Remove" @click.stop="pine.removeFromCurrent(pid)">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
        <!-- Inputs popup (gear) — values live in the pine store and re-run
             the script on change, exactly like the built-in indicator settings -->
        <div v-if="pineSettingsId === pid" class="ind-settings ma-settings" @click.stop>
          <div class="ind-settings-title">{{ pineScriptName(pid) }} — inputs</div>
          <div v-for="inp in pineInputsFor(pid)" :key="inp.title" class="ind-set-row">
            <span class="pine-inp-label" :title="inp.title">{{ inp.title }}</span>
            <input
              v-if="inp.type === 'int'"
              class="rsi-num"
              type="number"
              step="1"
              :value="Number(pine.inputValuesFor(pid)[inp.title] ?? inp.def)"
              @change="pine.setInputValues(pid, { ...pine.inputValuesFor(pid), [inp.title]: Math.round(Number(($event.target as HTMLInputElement).value)) })"
            />
            <input
              v-else-if="inp.type === 'float'"
              class="rsi-num"
              type="number"
              step="any"
              :value="Number(pine.inputValuesFor(pid)[inp.title] ?? inp.def)"
              @change="pine.setInputValues(pid, { ...pine.inputValuesFor(pid), [inp.title]: Number(($event.target as HTMLInputElement).value) })"
            />
            <button
              v-else-if="inp.type === 'bool'"
              class="pine-inp-check"
              :class="{ on: Boolean(pine.inputValuesFor(pid)[inp.title] ?? inp.def) }"
              type="button"
              @click="pine.setInputValues(pid, { ...pine.inputValuesFor(pid), [inp.title]: !(pine.inputValuesFor(pid)[inp.title] ?? inp.def) })"
            >
              {{ Boolean(pine.inputValuesFor(pid)[inp.title] ?? inp.def) ? "ON" : "OFF" }}
            </button>
            <input
              v-else-if="inp.type === 'color'"
              class="ind-set-color"
              type="color"
              :value="String(pine.inputValuesFor(pid)[inp.title] ?? inp.def)"
              @input="pine.setInputValues(pid, { ...pine.inputValuesFor(pid), [inp.title]: String(($event.target as HTMLInputElement).value) })"
            />
            <select
              v-else-if="inp.type === 'string' && inp.options?.length"
              class="pine-inp-select"
              :value="String(pine.inputValuesFor(pid)[inp.title] ?? inp.def)"
              @change="pine.setInputValues(pid, { ...pine.inputValuesFor(pid), [inp.title]: String(($event.target as HTMLSelectElement).value) })"
            >
              <option v-for="o in inp.options" :key="o" :value="o">{{ o }}</option>
            </select>
            <select
              v-else-if="inp.type === 'source'"
              class="pine-inp-select"
              :value="String(pine.inputValuesFor(pid)[inp.title] ?? inp.def)"
              @change="pine.setInputValues(pid, { ...pine.inputValuesFor(pid), [inp.title]: String(($event.target as HTMLSelectElement).value) })"
            >
              <option v-for="o in ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'volume']" :key="o" :value="o">{{ o }}</option>
            </select>
            <input
              v-else
              class="pine-inp-select"
              type="text"
              :value="String(pine.inputValuesFor(pid)[inp.title] ?? inp.def)"
              @change="pine.setInputValues(pid, { ...pine.inputValuesFor(pid), [inp.title]: String(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div v-if="pineInputsFor(pid).length === 0" class="vp-set-hint">No inputs declared</div>
        </div>
      </div>
    </div>

    <!-- Pine Script editor dock (bottom overlay) -->
    <PineEditor v-if="pineEditorOpen" />

    <div v-if="isLoading && candles.length === 0" class="overlay center loading-only">
      <span class="overlay-spinner large"></span>
    </div>
    <!-- A history-fetch failure must NEVER blank a chart that still has
         candles (the live stream keeps the head fresh) — it surfaces as a
         small banner instead of the full-screen error. -->
    <div v-else-if="error && candles.length > 0" class="data-hiccup">⚠ {{ error }} — retrying…</div>
    <div v-else-if="error" class="overlay error">⚠ {{ error }}</div>
    <!-- Provider backlog (OANDA's practice pricing feed during a news burst):
         frames keep arriving but minutes old, so the tail is refreshed from
         REST instead. Say it out loud — a frozen-looking last candle must
         never be mistaken for a quiet market. -->
    <div v-else-if="market.feedDelayed && candles.length > 0" class="data-hiccup">
      ⚠ Live feed delayed — refreshing the last candles from history…
    </div>
    <div v-else-if="candles.length === 0" class="overlay muted center">
      <span class="overlay-title">No candles yet — waiting for market data</span>
      <span class="hint">Check that the market server is running and OANDA credentials are configured. On weekends the market is closed.</span>
    </div>
    <div v-if="market.isLoadingMore" class="overlay loading-more">Loading more…</div>
    <!-- Candle countdown: painted on the price axis's own canvas now (see
         paintCountdownTag) — directly under the native last-value label. -->
    <!-- Pine drawing objects: lines, boxes and labels are painted on the
         chart's own canvas (below the candles). Only tables stay DOM — they
         are real layout (cells, borders, per-cell colours) at a pane corner. -->
    <div
      v-if="pineTablePx.length"
      class="pine-objects-layer drawing-clip"
      :style="{ right: axisRightW + 'px', bottom: overlayBottom + 'px' }"
    >
      <div
        v-for="t in pineTablePx"
        :key="t.key"
        class="pine-table"
        :class="'pine-table-' + t.pos"
      >
        <table>
          <tr v-for="(row, ri) in t.rows" :key="ri">
            <td
              v-for="(cell, ci) in row"
              :key="ci"
              :style="'color:' + cell.color + '; background:' + cell.bg + '; text-align:' + cell.align"
            >{{ cell.text }}</td>
          </tr>
        </table>
      </div>
    </div>
    <!-- Volume-profile hint: the only piece of the profile left in the DOM.
         Histogram, POC/VA lines and anchor dashes are painted on the chart's
         canvas below the candles. -->
    <div
      v-if="indicators.vpAdded && indicators.vpVisible && vpPixels.noData"
      class="vp-layer drawing-clip"
      :style="{ right: axisRightW + 'px', bottom: overlayBottom + 'px' }"
    >
      <div class="vp-no-data">No volume data for this instrument</div>
    </div>
    <!-- VP hit layer: the only VP elements that capture the pointer — the
         two anchor strips. The window body stays pointer-transparent (the
         chart's own crosshair/pan works between the lines). Ties with the
         drawing hit layer, which comes later in the DOM → a selected
         drawing's handles keep pointer priority where they overlap. -->
    <div
      v-if="indicators.vpAdded && indicators.vpVisible && vpPixels.anchors"
      class="vp-hit-layer drawing-clip"
      :style="{ right: axisRightW + 'px', bottom: overlayBottom + 'px' }"
    >
      <div
        class="vp-anchor"
        :style="{ left: vpPixels.anchors.start + 'px' }"
        @pointerdown.stop.prevent="onVpDown($event, 'start')"
      >
        <span class="vp-grip" :style="{ background: indicators.vpVaColor }"></span>
        <span class="vp-grip" :style="{ background: indicators.vpVaColor }"></span>
      </div>
      <div
        class="vp-anchor"
        :style="{ left: vpPixels.anchors.end + 'px' }"
        @pointerdown.stop.prevent="onVpDown($event, 'end')"
      >
        <span class="vp-grip" :style="{ background: indicators.vpVaColor }"></span>
        <span class="vp-grip" :style="{ background: indicators.vpVaColor }"></span>
      </div>
    </div>

    <!-- Measure tool layer: ABOVE the candle canvases — the drawing layer
         is deliberately behind them, but the measure must stay readable
         when drawn over candle bodies. -->
    <div class="measure-layer drawing-clip" :style="{ right: axisRightW + 'px', bottom: overlayBottom + 'px' }">
      <div
        v-if="measureView"
        class="measure-box"
        :class="measureView.dir"
        :style="{
          left: measureView.left + 'px',
          top: measureView.top + 'px',
          width: measureView.width + 'px',
          height: measureView.height + 'px',
        }"
      >
        <span class="measure-arrow" aria-hidden="true"></span>
        <span class="measure-tip" aria-hidden="true"></span>
      </div>
      <div
        v-if="measureView"
        class="measure-label"
        :class="measureView.dir"
        :style="{ left: measureView.labelLeft + 'px', top: measureView.labelTop + 'px' }"
      >
        <div class="measure-l1">{{ measureView.row1 }}</div>
        <div class="measure-l2">{{ measureView.row2 }}</div>
      </div>
    </div>

    <!-- Interaction layer: invisible duplicates of the same geometry sitting
         ABOVE the candles, carrying hit-testing, the selection handles and
         the context-menu target — so a behind-the-candles rectangle stays
         selectable and resizable. -->
    <div
      ref="hitLayerEl"
      class="drawing-hit-layer drawing-clip"
      :class="{ 'drawing-mode': drawingToolActive || replay.picking }"
      :style="{ right: axisRightW + 'px', bottom: overlayBottom + 'px' }"
    >
      <div
        v-for="rect in hitRects"
        :key="rect.id"
        class="drawing-hit-rect"
        :class="{ selected: rect.selected, 'border-only': rect.filled === false }"
        :data-rect-id="rect.id === '__preview' ? null : rect.id"
        :data-hovered="hoverRectId === rect.id ? '1' : null"
        :style="{
          left: rect.left + 'px',
          top: rect.top + 'px',
          width: rect.width + 'px',
          height: rect.height + 'px',
        }"
        @pointerenter="onRectHover(rect.id)"
        @pointerleave="onRectHover(null)"
      >
        <!-- TradingView-style: the filled body hovers (highlight + move
             cursor) but NEVER blocks the chart crosshair or pan — drag starts
             from here, and press-select still works. All 4 edge strips always
             resize-select, even unselected. -->
        <div class="rect-body-hit" @pointerdown.stop="onRectDragStart($event, rect.id)" @click.stop="onRectClick(rect.id, $event)"></div>
        <div class="rect-edge-hit top" @pointerdown.stop="onRectEdgeStart($event, rect.id, 'n')" @click.stop="onRectClick(rect.id, $event)"></div>
        <div class="rect-edge-hit bottom" @pointerdown.stop="onRectEdgeStart($event, rect.id, 's')" @click.stop="onRectClick(rect.id, $event)"></div>
        <div class="rect-edge-hit left" @pointerdown.stop="onRectEdgeStart($event, rect.id, 'w')" @click.stop="onRectClick(rect.id, $event)"></div>
        <div class="rect-edge-hit right" @pointerdown.stop="onRectEdgeStart($event, rect.id, 'e')" @click.stop="onRectClick(rect.id, $event)"></div>
        <template v-if="rect.selected">
          <div class="resize-handle nw" @pointerdown.stop.prevent="onResizeStart($event, 'nw')"></div>
          <div class="resize-handle ne" @pointerdown.stop.prevent="onResizeStart($event, 'ne')"></div>
          <div class="resize-handle sw" @pointerdown.stop.prevent="onResizeStart($event, 'sw')"></div>
          <div class="resize-handle se" @pointerdown.stop.prevent="onResizeStart($event, 'se')"></div>
          <div class="resize-handle n" @pointerdown.stop.prevent="onResizeStart($event, 'n')"></div>
          <div class="resize-handle s" @pointerdown.stop.prevent="onResizeStart($event, 's')"></div>
          <div class="resize-handle w" @pointerdown.stop.prevent="onResizeStart($event, 'w')"></div>
          <div class="resize-handle e" @pointerdown.stop.prevent="onResizeStart($event, 'e')"></div>
        </template>
      </div>

      <!-- Trendline hit-testing sits AFTER the rectangle hit-rects in DOM
           order: when a line crosses a rectangle body, the line's fat
           transparent stroke wins the pointer so it stays selectable. -->
      <svg class="trend-hit-svg">
        <g v-for="t in hitTrends" :key="t.id">
          <line
            :x1="t.x1" :y1="t.y1" :x2="t.x2" :y2="t.y2"
            class="trend-hit"
            :class="{ selected: t.selected }"
            stroke="transparent"
            stroke-width="14"
            stroke-linecap="round"
            @pointerdown.stop="onTrendDragStart($event, t.id)"
            @click.stop="onTrendClick(t.id, $event)"
          />
          <template v-if="t.selected">
            <circle
              :cx="t.x1" :cy="t.y1" r="5"
              class="trend-handle"
              @pointerdown.stop.prevent="onTrendHandleStart($event, t.id, 1)"
            />
            <circle
              :cx="t.x2" :cy="t.y2" r="5"
              class="trend-handle"
              @pointerdown.stop.prevent="onTrendHandleStart($event, t.id, 2)"
            />
          </template>
        </g>
      </svg>

      <!-- Polyline hit-testing: fat transparent stroke over the whole path
           plus a handle on every vertex when selected. -->
      <svg class="trend-hit-svg poly-hit-svg">
        <g v-for="p in hitPolys" :key="p.id">
          <polyline
            :points="p.pts.map((q) => q.x + ',' + q.y).join(' ')"
            class="trend-hit"
            :class="{ selected: p.selected }"
            fill="none"
            stroke="transparent"
            stroke-width="14"
            stroke-linecap="round"
            stroke-linejoin="round"
            @pointerdown.stop="onPolyDragStart($event, p.id)"
            @click.stop="onPolyClick(p.id, $event)"
          />
          <template v-if="p.selected">
            <circle
              v-for="q in p.pts"
              :key="q.src"
              :cx="q.x" :cy="q.y" r="5"
              class="trend-handle"
              @pointerdown.stop.prevent="onPolyVertexStart($event, p.id, q.src)"
            />
          </template>
        </g>
      </svg>

      <!-- Long/Short position hit areas: full body (move), the three price
           level lines (resize entry/TP/SL), the two time edges, and corner
           handles on every level end. -->
      <div
        v-for="p in posPixels"
        v-show="p.id !== '__pospreview'"
        :key="p.id"
        class="pos-hit"
        :class="{ selected: p.selected }"
        :style="{
          left: p.left + 'px',
          top: Math.min(p.tpY, p.slY) + 'px',
          width: p.width + 'px',
          height: Math.abs(p.slY - p.tpY) + 'px',
        }"
        @pointerdown.stop="onPosDragStart($event, p.id)"
        @click.stop="onPosClick(p.id, $event)"
      >
        <template v-if="p.selected">
          <div
            class="pos-level-hit"
            :style="{ top: p.tpY - Math.min(p.tpY, p.slY) - 4 + 'px' }"
            @pointerdown.stop.prevent="onPosLevelStart($event, p.id, 'tp')"
          ></div>
          <div
            class="pos-level-hit"
            :style="{ top: p.entryY - Math.min(p.tpY, p.slY) - 4 + 'px' }"
            @pointerdown.stop.prevent="onPosLevelStart($event, p.id, 'entry')"
          ></div>
          <div
            class="pos-level-hit"
            :style="{ top: p.slY - Math.min(p.tpY, p.slY) - 4 + 'px' }"
            @pointerdown.stop.prevent="onPosLevelStart($event, p.id, 'sl')"
          ></div>
          <div
            class="pos-edge-hit"
            :style="{ left: '-3px' }"
            @pointerdown.stop.prevent="onPosEdgeStart($event, p.id, 'time1')"
          ></div>
          <div
            class="pos-edge-hit"
            :style="{ right: '-3px' }"
            @pointerdown.stop.prevent="onPosEdgeStart($event, p.id, 'time2')"
          ></div>
          <!-- corner handles at both ends of each level line: vertical drag
               resizes the level's price, horizontal drag resizes the width -->
          <div
            v-for="(lvl, li) in [
              { y: p.tpY - Math.min(p.tpY, p.slY), kind: 'tp' },
              { y: p.entryY - Math.min(p.tpY, p.slY), kind: 'entry' },
              { y: p.slY - Math.min(p.tpY, p.slY), kind: 'sl' },
            ]"
            :key="li"
          >
            <div
              class="resize-handle pos-handle"
              :style="{ top: lvl.y - 4 + 'px', left: '-4px' }"
              @pointerdown.stop.prevent="onPosCornerStart($event, p.id, lvl.kind as any, 'time1')"
            ></div>
            <div
              class="resize-handle pos-handle"
              :style="{ top: lvl.y - 4 + 'px', right: '-4px' }"
              @pointerdown.stop.prevent="onPosCornerStart($event, p.id, lvl.kind as any, 'time2')"
            ></div>
          </div>
        </template>
      </div>

      <!-- One-click line hit areas: fat invisible strips over each line -->
      <div
        v-for="s in singlePixels"
        :key="'hit-' + s.id"
        class="single-hit"
        :class="[s.kind, { selected: s.selected }]"
        :style="
          s.kind === 'vline'
            ? { left: s.x - 4 + 'px' }
            : { top: s.y - 4 + 'px', left: s.kind === 'hray' ? s.x - 4 + 'px' : '0px' }
        "
        @pointerdown.stop="onSingleDragStart($event, s.kind, s.id)"
        @click.stop="onSingleClick(s.kind, s.id, $event)"
      ></div>

      <!-- One-click line resize corners: middle of hline / middle of vline /
           left anchor of hray (drags like the trendline end dots) -->
      <template v-for="s in singlePixels" :key="'hd-' + s.id">
        <div
          v-if="s.selected"
          class="resize-handle single-handle"
          :class="s.kind"
          :style="{ top: s.hy - 4 + 'px', left: s.hx - 4 + 'px' }"
          @pointerdown.stop.prevent="onSingleDragStart($event, s.kind, s.id)"
        ></div>
      </template>
    </div>

    <!-- Axis tags + crosshair, rendered in a FIXED body-level layer: nothing
         inside the chart's stacking tree (canvases included) can ever paint
         over them, on any browser. Coordinates = pane box + drawing offset. -->
    <Teleport to="body">
      <div class="axis-tag-layer-fixed">
        <!-- Crosshair: v/h lines + price/time tags are painted on the chart's
             own canvases now (paintCrosshairLines / paintCursorPriceTag /
             paintTimeAxis) — nothing left in this layer but the one-click
             lines' axis tags. -->
        <!-- Axis tags for one-click lines: vertical line → time/date tag on
             the time scale (always); horizontal line / ray → current price
             tag on the price scale while selected. -->
        <!-- One-click lines' axis tags, grouped by axis so the drag-pan shift
             can move them with the line (time tags follow the horizontal
             delta, price tags the vertical one) — without this they freeze
             mid-pan while the line moves pixel-locked. -->
        <div ref="singleTimeTagBandEl" class="single-tag-band">
          <template v-for="s in singlePixels" :key="'timetag-' + s.id">
            <div
              v-if="s.kind === 'vline' && !vlineTagDup(s.x)"
              class="single-time-tag"
              :class="{ selected: s.selected }"
              :style="{ left: paneRect.left + s.x + 'px', bottom: innerH - paneRect.bottom + Math.max(2, axisBottomH / 2 - 9) + 'px' }"
            >{{ fmtAxisTime(s.time) }}</div>
          </template>
        </div>
        <div ref="singlePriceTagBandEl" class="single-tag-band">
          <template v-for="s in singlePixels" :key="'pricetag-' + s.id">
            <div
              v-if="s.kind !== 'vline' && s.selected"
              class="single-price-tag"
              :style="{ top: paneRect.top + s.y - 9 + 'px', right: innerW - paneRect.right + 'px', background: s.color }"
            >{{ fmtPrice(s.price, instrumentPrecision(market.instrument)) }}</div>
          </template>
        </div>
      </div>
    </Teleport>

    <!-- Edit panel for selected rectangle -->
    <div
      v-if="selectedRect && editPanelPos"
      ref="editPanelEl"
      class="rect-edit-panel"
      :style="{ left: editPanelPos.x + 'px', top: editPanelPos.y + 'px' }"
      @click.stop
    >
      <div class="edit-colors">
        <button
          v-for="c in drawingsStore.PANEL_COLORS"
          :key="c"
          class="color-swatch"
          :class="{ active: selectedRect.color === c }"
          :style="{ backgroundColor: c }"
          @click="setColorSelected(c)"
        />
        <div class="palette-anchor">
          <button
            class="color-more"
            :class="{ active: paletteOpen === 'panel' }"
            title="More colors"
            @click.stop="togglePalette('panel')"
          >＋</button>
          <div v-if="paletteOpen === 'panel'" class="palette-pop" @click.stop>
            <button
              v-for="c in drawingsStore.PRESET_COLORS"
              :key="c"
              class="color-swatch"
              :class="{ active: selectedRect.color === c }"
              :style="{ backgroundColor: c }"
              @click="setColorSelected(c); paletteOpen = null"
            />
          </div>
        </div>
      </div>
      <span class="panel-divider" />
      <label class="opacity-row" title="Fill opacity">
        <span class="opacity-icon">◻</span>
        <input
          type="range"
          class="opacity-slider"
          min="0"
          max="100"
          :value="Math.round((selectedRect.opacity ?? 0.3) * 100)"
          @input="setOpacitySelected(Number(($event.target as HTMLInputElement).value) / 100)"
        />
        <span class="opacity-value">{{ Math.round((selectedRect.opacity ?? 0.3) * 100) }}%</span>
      </label>
      <span class="panel-divider" />
      <span class="panel-divider" />
      <button
        class="edit-btn"
        :class="{ off: selectedRect.filled === false }"
        :title="selectedRect.filled === false ? 'Show background fill' : 'Border only (no fill)'"
        @click="toggleFillSelected"
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <rect
            x="2.25"
            y="3.25"
            width="11.5"
            height="9.5"
            rx="2"
            :fill="selectedRect.filled === false ? 'none' : 'currentColor'"
            :fill-opacity="selectedRect.filled === false ? 0 : 0.32"
            stroke="currentColor"
            stroke-width="1.5"
          />
        </svg>
      </button>
      <button class="edit-btn danger" @click="deleteSelected" title="Delete rectangle">
        <svg
          viewBox="0 0 16 16"
          width="15"
          height="15"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M2.75 4.5h10.5" />
          <path d="M5.75 4.5V3.4c0-.5.4-.9.9-.9h2.7c.5 0 .9.4.9.9v1.1" />
          <path d="M4.4 4.5l.5 7.9c.05.64.57 1.1 1.2 1.1h3.8c.63 0 1.15-.46 1.2-1.1l.5-7.9" />
          <path d="M6.7 7.2v3.9M9.3 7.2v3.9" />
        </svg>
      </button>
    </div>

    <!-- Edit panel for selected trendline (anchored to its right endpoint) -->
    <div
      v-if="selectedLine && linePanelPos"
      ref="linePanelEl"
      class="rect-edit-panel"
      :style="{ left: linePanelPos.x + 'px', top: linePanelPos.y + 'px' }"
      @click.stop
    >
      <div class="edit-colors">
        <button
          v-for="c in drawingsStore.PANEL_COLORS"
          :key="c"
          class="color-swatch"
          :class="{ active: selectedLine.color === c }"
          :style="{ backgroundColor: c }"
          @click="setLineColorSelected(c)"
        />
        <div class="palette-anchor">
          <button
            class="color-more"
            :class="{ active: linePaletteOpen }"
            title="More colors"
            @click.stop="linePaletteOpen = !linePaletteOpen"
          >＋</button>
          <div v-if="linePaletteOpen" class="palette-pop" @click.stop>
            <button
              v-for="c in drawingsStore.PRESET_COLORS"
              :key="c"
              class="color-swatch"
              :class="{ active: selectedLine.color === c }"
              :style="{ backgroundColor: c }"
              @click="setLineColorSelected(c); linePaletteOpen = false"
            />
          </div>
        </div>
      </div>
      <span class="panel-divider" />
      <div class="dash-row" title="Line style">
        <button
          v-for="d in DASH_STYLES"
          :key="d"
          class="dash-btn"
          :class="{ active: selectedLine.dash === d }"
          :title="d.charAt(0).toUpperCase() + d.slice(1)"
          @click="setLineDashSelected(d)"
        >
          <span class="dash-sample" :class="d"></span>
        </button>
      </div>
      <span class="panel-divider" />
      <button class="edit-btn danger" @click="deleteSelectedLine" title="Delete trendline">
        <svg
          viewBox="0 0 16 16"
          width="15"
          height="15"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M2.75 4.5h10.5" />
          <path d="M5.75 4.5V3.4c0-.5.4-.9.9-.9h2.7c.5 0 .9.4.9.9v1.1" />
          <path d="M4.4 4.5l.5 7.9c.05.64.57 1.1 1.2 1.1h3.8c.63 0 1.15-.46 1.2-1.1l.5-7.9" />
          <path d="M6.7 7.2v3.9M9.3 7.2v3.9" />
        </svg>
      </button>
    </div>

    <!-- Edit panel for selected polyline (anchored at its last corner) -->
    <div
      v-if="selectedPoly && polyPanelPos"
      ref="polyPanelEl"
      class="rect-edit-panel"
      :style="{ left: polyPanelPos.x + 'px', top: polyPanelPos.y + 'px' }"
      @click.stop
    >
      <div class="edit-colors">
        <button
          v-for="c in drawingsStore.PANEL_COLORS"
          :key="c"
          class="color-swatch"
          :class="{ active: selectedPoly.color === c }"
          :style="{ backgroundColor: c }"
          @click="setPolyColorSelected(c)"
        />
        <div class="palette-anchor">
          <button
            class="color-more"
            :class="{ active: polyPaletteOpen }"
            title="More colors"
            @click.stop="polyPaletteOpen = !polyPaletteOpen"
          >＋</button>
          <div v-if="polyPaletteOpen" class="palette-pop" @click.stop>
            <button
              v-for="c in drawingsStore.PRESET_COLORS"
              :key="c"
              class="color-swatch"
              :class="{ active: selectedPoly.color === c }"
              :style="{ backgroundColor: c }"
              @click="setPolyColorSelected(c); polyPaletteOpen = false"
            />
          </div>
        </div>
      </div>
      <span class="panel-divider" />
      <div class="dash-row" title="Line style">
        <button
          v-for="d in DASH_STYLES"
          :key="d"
          class="dash-btn"
          :class="{ active: selectedPoly.dash === d }"
          :title="d.charAt(0).toUpperCase() + d.slice(1)"
          @click="setPolyDashSelected(d)"
        >
          <span class="dash-sample" :class="d"></span>
        </button>
      </div>
      <span class="panel-divider" />
      <button
        class="edit-btn"
        :class="{ off: selectedPoly.arrow === false }"
        :title="selectedPoly.arrow === false ? 'Add arrow on last corner' : 'Remove arrow'"
        @click="toggleArrowSelected"
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <path d="M2.5 12.5 L10.5 6.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
          <path d="M8.2 4.9 L13.6 4.4 L12.6 9.6 Z" fill="currentColor" stroke="none" />
        </svg>
      </button>
      <button class="edit-btn danger" @click="deleteSelectedPoly" title="Delete polyline">
        <svg
          viewBox="0 0 16 16"
          width="15"
          height="15"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M2.75 4.5h10.5" />
          <path d="M5.75 4.5V3.4c0-.5.4-.9.9-.9h2.7c.5 0 .9.4.9.9v1.1" />
          <path d="M4.4 4.5l.5 7.9c.05.64.57 1.1 1.2 1.1h3.8c.63 0 1.15-.46 1.2-1.1l.5-7.9" />
          <path d="M6.7 7.2v3.9M9.3 7.2v3.9" />
        </svg>
      </button>
    </div>

    <!-- Edit panel for the selected Long/Short position -->
    <div
      v-if="selectedPos && posPanelPos"
      ref="posPanelEl"
      class="rect-edit-panel"
      :style="{ left: posPanelPos.x + 'px', top: posPanelPos.y + 'px', visibility: posPanelReady ? 'visible' : 'hidden' }"
      @click.stop
    >
      <button
        class="edit-btn"
        :class="{ off: selectedPos.showLevels === false }"
        :title="selectedPos.showLevels === false ? 'Show 1R..NR reward lines' : 'Hide reward lines'"
        @click="togglePosLevels"
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
          <path d="M3 4.5h10" />
          <path d="M3 8h10" stroke-dasharray="2.5 2" />
          <path d="M3 11.5h10" stroke-dasharray="2.5 2" />
        </svg>
      </button>
      <button class="edit-btn danger" @click="deleteSelectedPos" title="Delete position">
        <svg
          viewBox="0 0 16 16"
          width="15"
          height="15"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M2.75 4.5h10.5" />
          <path d="M5.75 4.5V3.4c0-.5.4-.9.9-.9h2.7c.5 0 .9.4.9.9v1.1" />
          <path d="M4.4 4.5l.5 7.9c.05.64.57 1.1 1.2 1.1h3.8c.63 0 1.15-.46 1.2-1.1l.5-7.9" />
          <path d="M6.7 7.2v3.9M9.3 7.2v3.9" />
        </svg>
      </button>
    </div>

    <!-- Replay cut line + its ▶ knob, and the replay price tag: painted on
         the chart's own canvases now (paintReplayLine / paintDemoPriceTags). -->
    <!-- Demo trading: entry/SL/TP lines for the active symbol's positions
         and pending orders, with drag strips and price tags on the scale -->
    <template v-if="demo.active">
      <!-- Level lines + left-edge labels: painted on the pane canvas.
           The drag strips below stay DOM so SL/TP/entry remain draggable. -->
      <div class="demo-hit-layer" :class="{ 'drawing-mode': replay.picking }" :style="{ right: axisRightW + 'px', bottom: (overlayBottom + demoBottomH) + 'px' }">
        <div
          v-for="l in demoLines"
          :key="'dhit-' + l.id + l.level"
          class="demo-line-hit"
          :style="{ top: l.y - 4 + 'px' }"
          @pointerdown.stop.prevent="onDemoLineDragStart($event, l.id, l.level)"
        ></div>
      </div>
      <!-- Level price tags on the scale: painted on the price axis canvas. -->
    </template>

    <!-- Demo money management (compact, top-right, collapsible) -->
    <div v-if="demo.active" class="demo-mgr" :class="{ mini: demoMini }">
      <div class="demo-mgr-head">
        <span v-if="!demoMini" class="demo-mgr-title">DEMO</span>
        <button class="demo-mini-btn" :title="demoMini ? 'Expand' : 'Minimize'" @click.stop="demoMini = !demoMini">{{ demoMini ? "+" : "−" }}</button>
      </div>
      <template v-if="!demoMini">
        <div class="demo-size-modes">
          <button class="demo-mode" :class="{ active: demo.sizeMode === 'lot' }" title="Size by lot (risk $ per SL)" @click.stop="demo.sizeMode = 'lot'">Lot</button>
          <button class="demo-mode" :class="{ active: demo.sizeMode === 'percent' }" title="Risk = % of balance" @click.stop="demo.sizeMode = 'percent'">%</button>
          <button class="demo-mode" :class="{ active: demo.sizeMode === 'usd' }" title="Risk = entered $ amount" @click.stop="demo.sizeMode = 'usd'">$</button>
        </div>
        <label v-if="demo.sizeMode === 'lot'" class="demo-mgr-inp"><span>Lot</span><input type="number" min="0.01" step="0.01" v-model.number="demo.lot" /></label>
        <label v-if="demo.sizeMode === 'usd'" class="demo-mgr-inp"><span>Risk $</span><input type="number" min="1" step="1" v-model.number="demo.riskUsd" /></label>
        <label v-if="demo.sizeMode === 'percent'" class="demo-mgr-inp"><span>Risk %</span><input type="number" min="0.1" step="0.1" v-model.number="demo.riskPct" /></label>
        <div class="demo-mgr-btns">
          <button class="dm-btn buy" title="Buy Limit — lines draw on the chart, then Set" @click.stop="armDemo('long', 'limit')">Buy Lim</button>
          <button class="dm-btn sell" title="Sell Limit — lines draw on the chart, then Set" @click.stop="armDemo('short', 'limit')">Sell Lim</button>
          <button class="dm-btn buy" title="Market Buy — lines draw, then Set fills at market" @click.stop="armDemo('long', 'market')">Buy</button>
          <button class="dm-btn sell" title="Market Sell — lines draw, then Set fills at market" @click.stop="armDemo('short', 'market')">Sell</button>
        </div>
        <div v-if="draft" class="demo-draft-btns">
          <button class="dm-btn set" title="Place the order" @click.stop="setDemoDraft">Set</button>
          <button class="dm-btn cancel" title="Cancel" @click.stop="cancelDemoDraft">✕</button>
        </div>
        <div v-if="demo.error" class="demo-err">{{ demo.error }}</div>
      </template>
    </div>

    <!-- Replay control panel: when the demo panel is open it sits above
         it, right of the Open P/L stat -->
    <div
      v-if="replay.active"
      class="replay-panel"
      :class="{ 'demo-shift': demo.active }"
      :style="demo.active ? { bottom: demoBottomH + 6 + 'px', right: '12px', left: 'auto', transform: 'none' } : undefined"
    >
      <template v-if="replay.picking">
        <span class="replay-hint">Replay — click a candle to start</span>
        <button class="rp-btn accent" title="Start replay at the line" @click="togglePlay">▶</button>
        <button class="rp-btn danger" title="Exit replay" @click="onReplayExit">✕</button>
      </template>
      <template v-else>
        <button
          class="rp-btn"
          title="Step back (hold to repeat)"
          @pointerdown.prevent="holdStep(-1)"
          @mouseup="stopHold"
          @pointerup="stopHold"
          @pointercancel="stopHold"
          @mouseleave="stopHold"
        >⏮</button>
        <button class="rp-btn accent" :title="replay.playing ? 'Pause' : 'Play'" @click="togglePlay">
          {{ replay.playing ? "⏸" : "▶" }}
        </button>
        <button
          class="rp-btn"
          title="Step forward (hold to repeat)"
          @pointerdown.prevent="holdStep(1)"
          @mouseup="stopHold"
          @pointerup="stopHold"
          @pointercancel="stopHold"
          @mouseleave="stopHold"
        >⏭</button>
        <span class="rp-sep" />
        <button
          v-for="s in [1, 2, 5, 10]"
          :key="s"
          class="rp-btn speed"
          :class="{ active: replay.speed === s }"
          :title="`Speed ${s}x`"
          @click="replay.speed = s as any"
        >{{ s }}x</button>
        <span class="rp-sep" />
        <button class="rp-btn danger" title="Exit replay" @click="onReplayExit">✕</button>
      </template>
    </div>

    <!-- Edit panel for the selected one-click line -->
    <div
      v-if="drawingsStore.selectedSingle && singlePanelPos"
      ref="singlePanelEl"
      class="rect-edit-panel"
      :style="{ left: singlePanelPos.x + 'px', top: singlePanelPos.y + 'px', visibility: singlePanelReady ? 'visible' : 'hidden' }"
      @click.stop
    >
      <div class="edit-colors">
        <button
          v-for="c in drawingsStore.PANEL_COLORS"
          :key="c"
          class="color-swatch"
          :class="{ active: getSingle(drawingsStore.selectedSingle.kind, drawingsStore.selectedSingle.id)?.color === c }"
          :style="{ backgroundColor: c }"
          @click="setSingleColor(c)"
        />
      </div>
      <span class="panel-divider" />
      <div class="dash-row" title="Line style">
        <button
          v-for="d in DASH_STYLES"
          :key="d"
          class="dash-btn"
          :class="{ active: getSingle(drawingsStore.selectedSingle.kind, drawingsStore.selectedSingle.id)?.dash === d }"
          :title="d.charAt(0).toUpperCase() + d.slice(1)"
          @click="setSingleDash(d)"
        >
          <span class="dash-sample" :class="d"></span>
        </button>
      </div>
      <span class="panel-divider" />
      <button class="edit-btn danger" @click="deleteSelectedSingle" title="Delete line">
        <svg
          viewBox="0 0 16 16"
          width="15"
          height="15"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M2.75 4.5h10.5" />
          <path d="M5.75 4.5V3.4c0-.5.4-.9.9-.9h2.7c.5 0 .9.4.9.9v1.1" />
          <path d="M4.4 4.5l.5 7.9c.05.64.57 1.1 1.2 1.1h3.8c.63 0 1.15-.46 1.2-1.1l.5-7.9" />
          <path d="M6.7 7.2v3.9M9.3 7.2v3.9" />
        </svg>
      </button>
    </div>

    <!-- TradingView-style right-click menu on a rectangle -->
    <div
      v-if="rectMenu"
      ref="editMenuEl"
      class="rect-edit-panel rect-context-menu"
      :style="{ left: rectMenu.x + 'px', top: rectMenu.y + 'px' }"
      @click.stop
      @contextmenu.prevent.stop
    >
      <div class="edit-colors">
        <button
          v-for="c in drawingsStore.PANEL_COLORS"
          :key="c"
          class="color-swatch"
          :class="{ active: selectedRect?.id === rectMenu.id && selectedRect.color === c }"
          :style="{ backgroundColor: c }"
          @click="setColorInMenu(c)"
        />
        <div class="palette-anchor">
          <button
            class="color-more"
            :class="{ active: paletteOpen === 'menu' }"
            title="More colors"
            @click.stop="togglePalette('menu')"
          >＋</button>
          <div v-if="paletteOpen === 'menu'" class="palette-pop" @click.stop>
            <button
              v-for="c in drawingsStore.PRESET_COLORS"
              :key="c"
              class="color-swatch"
              :class="{ active: menuRectColor === c }"
              :style="{ backgroundColor: c }"
              @click="setColorInMenu(c); paletteOpen = null"
            />
          </div>
        </div>
      </div>
      <span class="panel-divider" />
      <label class="opacity-row" title="Fill opacity">
        <span class="opacity-icon">◻</span>
        <input
          type="range"
          class="opacity-slider"
          min="0"
          max="100"
          :value="Math.round(menuRectOpacity * 100)"
          @input="setOpacityInMenu(Number(($event.target as HTMLInputElement).value) / 100)"
        />
        <span class="opacity-value">{{ Math.round(menuRectOpacity * 100) }}%</span>
      </label>
      <span class="panel-divider" />
      <span class="panel-divider" />
      <button
        class="edit-btn"
        :class="{ off: !menuRectFilled }"
        :title="menuRectFilled ? 'Border only (no fill)' : 'Show background fill'"
        @click="toggleFillInMenu"
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <rect
            x="2.25"
            y="3.25"
            width="11.5"
            height="9.5"
            rx="2"
            :fill="menuRectFilled ? 'currentColor' : 'none'"
            :fill-opacity="menuRectFilled ? 0.32 : 0"
            stroke="currentColor"
            stroke-width="1.5"
          />
        </svg>
      </button>
      <button class="edit-btn danger" @click="deleteFromMenu" title="Delete rectangle">
        <svg
          viewBox="0 0 16 16"
          width="15"
          height="15"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M2.75 4.5h10.5" />
          <path d="M5.75 4.5V3.4c0-.5.4-.9.9-.9h2.7c.5 0 .9.4.9.9v1.1" />
          <path d="M4.4 4.5l.5 7.9c.05.64.57 1.1 1.2 1.1h3.8c.63 0 1.15-.46 1.2-1.1l.5-7.9" />
          <path d="M6.7 7.2v3.9M9.3 7.2v3.9" />
        </svg>
      </button>
    </div>

    <div
      ref="containerRef"
      class="chart-container"
      :class="{ 'rect-mode': drawingToolActive }"
      @click="onChartClick"
    />

    <!-- Demo positions / history / stats panel (under the chart) -->
    <div v-if="demo.active" class="demo-bottom">
      <div class="demo-bottom-head">
        <span class="demo-badge">DEMO</span>
        <span class="demo-stat">Balance <b>{{ fmtMoney(demo.balance) }}</b></span>
        <span class="demo-stat">Equity <b>{{ fmtMoney(demo.equity) }}</b></span>
        <span class="demo-stat">Open P/L <b :class="pnlClass(demo.unrealized)">{{ fmtMoney(demo.unrealized) }}</b></span>
        <span class="demo-flex" />
        <button class="demo-reset" title="Reset demo account to $100,000" @click="demo.resetAccount()">Reset</button>
      </div>
      <div class="demo-tabs">
        <button class="demo-tab" :class="{ active: demoTab === 'positions' }" @click="demoTab = 'positions'">Positions ({{ demo.openPositions.length + pendingOrders.length }})</button>
        <button class="demo-tab" :class="{ active: demoTab === 'history' }" @click="demoTab = 'history'">History ({{ demo.closedPositions.length }})</button>
        <button class="demo-tab" :class="{ active: demoTab === 'stats' }" @click="demoTab = 'stats'">Stats</button>
        <span class="demo-flex" />
        <template v-if="demoTab === 'stats'">
          <button v-for="p in ['day', 'week', 'month', 'all']" :key="p" class="demo-period" :class="{ active: demoPeriod === p }" @click="demoPeriod = p as any">{{ p === 'day' ? 'Day' : p === 'week' ? 'Week' : p === 'month' ? 'Month' : 'All' }}</button>
        </template>
      </div>
      <div v-if="demoTab === 'positions'" class="demo-table">
        <div v-if="!demo.openPositions.length && !pendingOrders.length" class="demo-empty">No open positions — place a trade from the toolbar above the chart.</div>
        <table v-if="demo.openPositions.length">
          <thead><tr><th>Symbol</th><th>Side</th><th>Lot</th><th>Entry</th><th>SL</th><th>TP</th><th>P/L $</th><th>P/L %</th><th></th></tr></thead>
          <tbody>
            <tr v-for="p in demo.openPositions" :key="p.id">
              <td>{{ p.symbol.replace('_', '/') }}</td>
              <td :class="p.direction === 'long' ? 'pos' : 'neg'">{{ p.direction === 'long' ? 'LONG' : 'SHORT' }}</td>
              <td>{{ p.lot }}</td>
              <td>{{ p.entry }}</td>
              <td>{{ p.sl ?? '-' }}</td>
              <td>{{ p.tp ?? '-' }}</td>
              <td :class="pnlClass(demo.pnlFor(p, p.lastPrice ?? p.entry))">{{ fmtMoney(demo.pnlFor(p, p.lastPrice ?? p.entry)) }}</td>
              <td :class="pnlClass(((p.lastPrice ?? p.entry) - p.entry) * (p.direction === 'long' ? 1 : -1))">{{ (((p.lastPrice ?? p.entry) - p.entry) * (p.direction === 'long' ? 1 : -1) * 100 / p.entry).toFixed(2) }}%</td>
              <td><button class="demo-close" title="Close position" @click="demo.closeAtMarket(p.id)">✕</button></td>
            </tr>
          </tbody>
        </table>
        <table v-if="pendingOrders.length">
          <thead><tr><th colspan="6" style="text-align:left">Pending orders</th><th></th><th></th><th></th></tr></thead>
          <tbody>
            <tr v-for="p in pendingOrders" :key="p.id">
              <td>{{ p.symbol.replace('_', '/') }}</td>
              <td :class="p.direction === 'long' ? 'pos' : 'neg'">{{ p.direction === 'long' ? 'BUY LIM' : 'SELL LIM' }}</td>
              <td>{{ p.lot }}</td>
              <td>{{ p.entry }}</td>
              <td>{{ p.sl ?? '-' }}</td>
              <td>{{ p.tp ?? '-' }}</td>
              <td></td>
              <td></td>
              <td><button class="demo-close" title="Delete pending order" @click="demo.removePending(p.id)">✕</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else-if="demoTab === 'history'" class="demo-table">
        <div v-if="!demo.closedPositions.length" class="demo-empty">No closed trades yet.</div>
        <table v-else>
          <thead><tr><th>Symbol</th><th>Side</th><th>Lot</th><th>Entry</th><th>Exit</th><th>Reason</th><th>P/L $</th><th>P/L %</th><th>Closed</th></tr></thead>
          <tbody>
            <tr v-for="p in [...demo.closedPositions].reverse()" :key="p.id">
              <td>{{ p.symbol.replace('_', '/') }}</td>
              <td :class="p.direction === 'long' ? 'pos' : 'neg'">{{ p.direction === 'long' ? 'LONG' : 'SHORT' }}</td>
              <td>{{ p.lot }}</td>
              <td>{{ p.entry }}</td>
              <td>{{ p.closePrice }}</td>
              <td>{{ (p.closeReason ?? '').toUpperCase() }}</td>
              <td :class="pnlClass(p.pnl)">{{ fmtMoney(p.pnl ?? 0) }}</td>
              <td :class="pnlClass(p.pnlPct)">{{ (p.pnlPct ?? 0) >= 0 ? '+' : '' }}{{ (p.pnlPct ?? 0).toFixed(2) }}%</td>
              <td>{{ p.closeTime ? new Date(p.closeTime * 1000).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="demo-table">
        <div class="demo-stats">
          <div class="demo-stat-card"><span>Trades</span><b>{{ demoSummary.trades }}</b></div>
          <div class="demo-stat-card"><span>Wins</span><b>{{ demoSummary.wins }}</b></div>
          <div class="demo-stat-card"><span>Winrate</span><b>{{ demoSummary.winrate }}%</b></div>
          <div class="demo-stat-card"><span>Profit factor</span><b>{{ demoSummary.profitFactor ?? '-' }}</b></div>
          <div class="demo-stat-card"><span :class="pnlClass(demoSummary.profit)">P/L %</span><b :class="pnlClass(demoSummary.profit)">{{ demoSummary.profitPct >= 0 ? '+' : '' }}{{ demoSummary.profitPct.toFixed(2) }}%</b></div>
          <div class="demo-stat-card"><span>Gross profit</span><b class="pos">{{ fmtMoney(demoSummary.grossProfit) }}</b></div>
          <div class="demo-stat-card"><span>Gross loss</span><b class="neg">{{ fmtMoney(demoSummary.grossLoss) }}</b></div>
          <div class="demo-stat-card"><span>Symbols</span><b>{{ demo.tradedSymbols.length }}</b></div>
        </div>
      </div>
    </div>

    <!-- RSI indicator sub-pane (TradingView-style, under the chart) -->
    <!-- RSI legend floats over the LWC sub-pane (bottom-left, above the time axis) -->
    <div v-if="indicators.rsiAdded && instrument" class="rsi-legend" :style="{ bottom: rsiLegendBottom + 6 + 'px' }">
      <span class="rsi-name" :style="{ color: indicators.rsiColor }">RSI {{ indicators.rsiLength }}</span>
      <button class="rsi-legend-btn" type="button" title="Settings" aria-label="RSI settings" @click="rsiSettingsOpen = !rsiSettingsOpen">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h0a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h0a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v0a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z" /></svg>
      </button>
      <button class="rsi-legend-btn" type="button" title="Remove" aria-label="Remove RSI" @click="indicators.rsiAdded = false">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
    <div v-if="rsiSettingsOpen" class="rsi-settings-backdrop" @click="rsiSettingsOpen = false"></div>
    <div v-if="rsiSettingsOpen" class="rsi-settings" @click.stop>
      <div class="cs-label" style="margin-bottom:6px">RSI — settings</div>
      <div class="cs-row">
        <span class="cs-cap">Length</span>
        <input class="rsi-num" type="number" min="2" max="200" v-model.number="indicators.rsiLength" aria-label="RSI length" />
      </div>
      <div class="cs-row">
        <span class="cs-cap">RSI</span>
        <input type="color" v-model="indicators.rsiColor" aria-label="RSI line color" />
      </div>
      <div class="cs-row">
        <span class="cs-cap">Lines</span>
        <input type="color" v-model="indicators.rsiLevelColor" aria-label="Level lines color" />
      </div>
      <div class="cs-row">
        <span class="cs-cap">Upper</span>
        <input class="rsi-num" type="number" min="1" max="100" v-model.number="indicators.rsiUpper" aria-label="Upper level" />
        <span class="cs-cap">Lower</span>
        <input class="rsi-num" type="number" min="0" max="99" v-model.number="indicators.rsiLower" aria-label="Lower level" />
      </div>
    </div>

    <!-- Chart settings: TradingView-style gear in the bottom-right corner +
         a centered panel for background (solid/gradient) and candle colors -->
    <button
      class="chart-settings-btn"
      type="button"
      title="Chart settings"
      aria-label="Chart settings"
      :style="{ right: '0px', bottom: (demo.active ? demoBottomH : 0) + 'px', width: axisRightW + 'px', height: axisBottomH + 'px', color: autoInkColor }"
      data-corner-gear="true"
      @click="chartSettingsOpen = !chartSettingsOpen"
    >
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h0a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h0a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v0a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z" />
      </svg>
    </button>
    <template v-if="chartSettingsOpen">
      <div class="chart-settings-backdrop" @click="chartSettingsOpen = false"></div>
      <div class="chart-settings-panel" role="dialog" aria-label="Chart settings">
        <div class="cs-head">
          <span class="cs-title">Chart settings</span>
          <button class="cs-close" type="button" aria-label="Close" @click="chartSettingsOpen = false">✕</button>
        </div>
        <div class="cs-section">
          <div class="cs-label">
            Background
            <button class="cs-theme-btn" type="button" title="Default" @click="resetGroup('bg')">⟲ theme</button>
          </div>
          <div class="cs-row">
            <span class="cs-cap">Type</span>
            <div class="cs-modes">
              <button class="cs-mode" :class="{ on: chartStyle.bgMode === 'solid' }" type="button" @click="chartStyle.bgMode = 'solid'">Solid</button>
              <button class="cs-mode" :class="{ on: chartStyle.bgMode === 'gradient' }" type="button" @click="chartStyle.bgMode = 'gradient'">Gradient</button>
            </div>
          </div>
          <div v-if="chartStyle.bgMode === 'solid'" class="cs-row">
            <span class="cs-cap">Color</span>
            <input type="color" :value="eff(chartStyle.bgSolid, themeBgPair()[0])" @input="setColor('bgSolid', $event)" aria-label="Background color" />
          </div>
          <template v-if="chartStyle.bgMode === 'gradient'">
            <div class="cs-row">
              <span class="cs-cap">Top</span>
              <input type="color" :value="eff(chartStyle.bgTop, themeBgPair()[0])" @input="setColor('bgTop', $event)" aria-label="Gradient top color" />
            </div>
            <div class="cs-row">
              <span class="cs-cap">Bottom</span>
              <input type="color" :value="eff(chartStyle.bgBottom, themeBgPair()[1])" @input="setColor('bgBottom', $event)" aria-label="Gradient bottom color" />
            </div>
          </template>
        </div>
        <div class="cs-section">
          <div class="cs-label">
            Candles
            <button class="cs-theme-btn" type="button" title="Default" @click="resetGroup('candles')">⟲ theme</button>
          </div>
          <div class="cs-dir-wrap">
            <div class="cs-dir">
              <span class="cs-dir-cap up">▲ Bull</span>
              <label class="cs-candle"><input type="color" :value="eff(chartStyle.up, DEFAULT_CANDLES.up)" @input="setColor('up', $event)" /><span>Body</span></label>
              <label class="cs-candle"><input type="color" :value="eff(chartStyle.borderUp, DEFAULT_CANDLES.borderUp)" @input="setColor('borderUp', $event)" /><span>Border</span></label>
              <label class="cs-candle"><input type="color" :value="eff(chartStyle.wickUp, DEFAULT_CANDLES.wickUp)" @input="setColor('wickUp', $event)" /><span>Wick</span></label>
              <button class="cs-apply" type="button" title="Apply the body color to border & wick" @click="applyBodyToGroup('up')">Apply body ⇄</button>
            </div>
            <div class="cs-dir">
              <span class="cs-dir-cap down">▼ Bear</span>
              <label class="cs-candle"><input type="color" :value="eff(chartStyle.down, DEFAULT_CANDLES.down)" @input="setColor('down', $event)" /><span>Body</span></label>
              <label class="cs-candle"><input type="color" :value="eff(chartStyle.borderDown, DEFAULT_CANDLES.borderDown)" @input="setColor('borderDown', $event)" /><span>Border</span></label>
              <label class="cs-candle"><input type="color" :value="eff(chartStyle.wickDown, DEFAULT_CANDLES.wickDown)" @input="setColor('wickDown', $event)" /><span>Wick</span></label>
              <button class="cs-apply" type="button" title="Apply the body color to border & wick" @click="applyBodyToGroup('down')">Apply body ⇄</button>
            </div>
          </div>
        </div>
        <div class="cs-section">
          <div class="cs-label">
            Price & time scale
            <button class="cs-theme-btn" type="button" title="Default" @click="resetGroup('scales')">⟲ theme</button>
          </div>
          <div class="cs-row">
            <span class="cs-cap">Text</span>
            <input type="color" :value="eff(chartStyle.axisText, themeAxisPair()[0])" @input="setColor('axisText', $event)" aria-label="Axis text color" />
          </div>
          <div class="cs-row">
            <span class="cs-cap">Border</span>
            <input type="color" :value="eff(chartStyle.axisBorder, themeAxisPair()[1])" @input="setColor('axisBorder', $event)" aria-label="Axis border color" />
          </div>
        </div>
        <div class="cs-section">
          <div class="cs-label">
            Crosshair
            <button class="cs-theme-btn" type="button" title="Default" @click="resetGroup('cross')">⟲ theme</button>
          </div>
          <div class="cs-row">
            <span class="cs-cap">Vertical</span>
            <input type="color" :value="eff(chartStyle.crossVert, '#758696')" @input="setColor('crossVert', $event)" aria-label="Crosshair vertical color" />
          </div>
          <div class="cs-row">
            <span class="cs-cap">Horizontal</span>
            <input type="color" :value="eff(chartStyle.crossHorz, '#758696')" @input="setColor('crossHorz', $event)" aria-label="Crosshair horizontal color" />
          </div>
        </div>
        <div class="cs-templates">
          <select class="cs-select" v-model="selectedTpl" @change="onTemplateChange" @click="reapplySelected" aria-label="Template">
            <option value="" disabled>Template</option>
            <option value="__defaults__">Defaults</option>
            <option v-for="t in templates" :key="t.name" :value="t.name">{{ t.name }}</option>
          </select>
          <button v-if="selectedTpl && selectedTpl !== '__defaults__'" class="cs-del" type="button" title="Delete this template" @click="deleteTemplate">Delete</button>
          <input class="cs-tpl-name" v-model="tplName" maxlength="24" placeholder="Template name" aria-label="Template name" />
          <button class="cs-save" type="button" title="Save current colors as a template" @click="saveTemplate">Save as</button>
        </div>
      </div>
    </template>

  </div>
</template>

<style scoped>
.data-hiccup {
  position: absolute;
  top: 44px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 20;
  padding: 6px 14px;
  border-radius: 999px;
  background: rgba(251, 191, 36, 0.92);
  color: #1f2430;
  font-size: 11.5px;
  font-weight: 700;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
  pointer-events: none;
}
/* RSI indicator sub-pane */
.rsi-legend {
  position: absolute;
  left: 12px;
  z-index: 2;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 700;
}
.rsi-name {
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
}
.rsi-legend-btn {
  width: 17px;
  height: 17px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  padding: 0;
}
.rsi-legend-btn:hover {
  color: var(--text);
  background: var(--btn-hover);
}
.rsi-settings-backdrop {
  position: fixed;
  inset: 0;
  z-index: 299;
}
.rsi-settings {
  position: fixed;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  z-index: 300;
  min-width: 260px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--glass-border);
  background: var(--bg-panel, #171b26);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
  cursor: default;
}
.rsi-num {
  width: 60px;
  font-size: 11px;
  color: var(--text);
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 2px 5px;
}
.rsi-num:focus {
  outline: none;
  border-color: var(--accent);
}
.cs-label {
  display: flex;
  align-items: center;
}
/* Chart settings: corner gear + centered panel (TradingView-style) */
.chart-settings-btn {
  position: absolute;
  z-index: 40;
  display: grid;
  place-items: center;
  border: none;
  border-left: 1px solid var(--border);
  border-top: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all 160ms;
  padding: 0;
}
.chart-settings-btn:hover {
  color: var(--accent);
  border-color: var(--accent);
}
.chart-settings-backdrop {
  position: absolute;
  inset: 0;
  z-index: 60;
  background: transparent;
}
.chart-settings-panel {
  position: absolute;
  z-index: 61;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  width: min(360px, calc(100% - 32px));
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--glass-border);
  background: var(--bg-panel, #171b26);
  backdrop-filter: blur(22px) saturate(1.4);
  -webkit-backdrop-filter: blur(22px) saturate(1.4);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
}
.cs-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}
.cs-title {
  font-size: 12px;
  font-weight: 800;
  color: var(--text);
}
.cs-close {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
}
.cs-close:hover {
  color: var(--text);
  background: var(--btn-hover);
}
.cs-section {
  padding: 8px 0;
  border-top: 1px solid var(--border);
}
.cs-label {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 8px;
}
.cs-modes {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
}
.cs-mode {
  flex: 1;
  padding: 6px 0;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}
.cs-mode.on {
  border-color: var(--accent);
  color: var(--accent);
  background: rgba(59, 130, 246, 0.08);
}
.cs-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 0;
}
.cs-cap {
  font-size: 11px;
  font-weight: 600;
  color: var(--text);
  width: 60px;
}
.cs-dir-wrap {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.cs-dir {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 5px;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.cs-dir-cap {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.05em;
}
.cs-dir-cap.up { color: #26a69a; }
.cs-dir-cap.down { color: #ef5350; }
.cs-candle span {
  flex: 1;
}
.cs-apply {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  font-size: 10.5px;
  font-weight: 700;
  border-radius: 6px;
  padding: 4px 6px;
  cursor: pointer;
}
.cs-apply:hover {
  color: var(--accent);
  border-color: var(--accent);
}
.cs-candles {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}
.cs-candle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text);
  cursor: pointer;
}
.cs-candle input[type="color"] {
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  cursor: pointer;
}
.cs-theme-btn {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 9.5px;
  font-weight: 700;
  cursor: pointer;
  padding: 1px 5px;
  border-radius: 5px;
}
.cs-theme-btn:hover {
  color: var(--accent);
  background: var(--btn-hover);
}
.cs-templates {
  padding-top: 10px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.cs-select {
  max-width: 110px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text);
  background: var(--bg-panel-solid, #171b26);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 5px 4px;
  cursor: pointer;
}
.cs-del {
  border: none;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  padding: 2px 4px;
  border-radius: 5px;
}
.cs-del {
  font-size: 10.5px;
  font-weight: 700;
  color: #ef5350;
  border: 1px solid rgba(239, 83, 80, 0.4);
  padding: 4px 8px;
  white-space: nowrap;
}
.cs-del:hover {
  background: rgba(242, 54, 69, 0.12);
}
.cs-tpl-name {
  flex: 1;
  min-width: 80px;
  font-size: 11px;
  color: var(--text);
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 5px 7px;
}
.cs-tpl-name:focus {
  outline: none;
  border-color: var(--accent);
}
.cs-save {
  border: none;
  background: var(--accent, #3b82f6);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  padding: 6px 10px;
  border-radius: 7px;
  cursor: pointer;
  white-space: nowrap;
}
.cs-save:hover {
  filter: brightness(1.12);
}
.cs-reset {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 700;
  padding: 6px 10px;
  border-radius: 7px;
  cursor: pointer;
}
.cs-reset:hover {
  color: var(--text);
  border-color: var(--text-muted);
}
.chart-pane {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  /* Crop/reveal offset applied to the DOM overlays while a panel or rail
     animates the chart's width (see updateSlideOffset). */
  --tk-chart-dx: 0px;
  /* Gradient painted in CSS (not by the charting canvas) so the drawing
     layer can sit between this background and the candle canvas */
  background: var(--chart-bg-gradient);
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-lg);
  margin: 8px;
  overflow: hidden;
  box-shadow: var(--glass-shadow);
  border: 1px solid var(--border);
  /* Own stacking context: keeps the chart canvases and every overlay layer
     in one well-defined composite so a behind-the-canvas layer is never
     occluded/cached against an ancestor's paint. */
  isolation: isolate;
}
.chart-container {
  flex: 1;
  min-width: 0;
  min-height: 0;
  width: 100%;
  /* cross cursor over the chart at all times (TradingView-style) */
  cursor: crosshair;
  /* Chart gestures (pan, pinch, price-axis drag, drawing drags) are handled
     by Lightweight Charts and the drawing pointer handlers. With the default
     `auto`, the phone/tablet browser claims the touch for scroll arbitration
     and fires pointercancel mid-gesture — drawings never land and axis drags
     die instantly. `none` keeps every gesture inside the chart handlers. */
  touch-action: none;
}
/* Pin the library's host to the RIGHT edge of the chart box.
 *
 * The ResizeObserver runs after the pane has already been re-laid-out but
 * before paint, so for that instant the host's geometry is still the old one.
 * Right-pinned, its right edge (where the price scale paints) sits exactly on
 * the pane's right edge in every frame; a left-pinned host would instead hang
 * the stale width off to the right side of the pane. The library then resizes
 * and repaints synchronously (see adapter.resize), so the host's left edge
 * catches up in the same frame — the scale never leaves the pane's edge. */
.chart-container > :deep(.tv-lightweight-charts) {
  position: absolute;
  top: 0;
  right: 0;
  left: auto;
}
.chart-symbol-label {
  position: absolute;
  top: 10px;
  left: 14px;
  z-index: 6; /* above rectangles so drawings never cover the symbol label */
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: transparent;
  border: none;
  padding: 0;
  pointer-events: none;
}
/* Indicator legend row under the symbol label */
.indicator-legend {
  position: absolute;
  top: 30px;
  left: 14px;
  z-index: 7;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  pointer-events: auto;
}
.legend-row {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  position: relative;
}
.ma-settings {
  top: 100%;
  left: 0;
  margin-top: 4px;
  min-width: 190px;
}
.ma-len-hint {
  font-size: 10px;
  color: var(--text-muted);
}
.ind-legend-name {
  font-size: 10.5px;
  font-weight: 800;
  /* theme-opposite ink: dark on the light chart bg, light on dark */
  color: var(--text);
  margin-right: 3px;
  white-space: nowrap;
}
.ind-legend-name.off {
  text-decoration: line-through;
  opacity: 0.55;
}
.pine-legend-name {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text);
}
.pine-inp-label {
  flex: 1;
  min-width: 0;
  font-size: 10.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pine-inp-select {
  max-width: 92px;
  background: var(--btn-bg);
  border: 1px solid var(--glass-border);
  border-radius: 6px;
  color: var(--text);
  font-size: 11px;
  padding: 4px 6px;
  outline: none;
}
.pine-inp-check {
  width: 50px;
  border-radius: 99px;
  border: 1px solid var(--glass-border);
  background: var(--btn-bg);
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 800;
  padding: 4px 0;
  cursor: pointer;
}
.pine-inp-check.on {
  background: rgba(45, 212, 167, 0.15);
  color: var(--live);
  border-color: rgba(45, 212, 167, 0.3);
}
.ind-legend-btn {
  color: var(--text);
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  padding: 0;
}
.ind-legend-btn:hover {
  background: var(--btn-hover);
  color: var(--text);
}
.ind-settings {
  position: absolute;
  top: 22px;
  left: 0;
  z-index: 8;
  min-width: 205px;
  max-height: min(420px, 62vh);
  overflow-y: auto;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--glass-border);
  background: var(--bg-panel, #171b26);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
  cursor: default;
}
.ind-settings-title {
  font-size: 10px;
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--text-muted);
  margin-bottom: 6px;
}
.ind-set-row {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text);
  padding: 3px 0;
  cursor: pointer;
  white-space: nowrap;
}
.ind-set-row input[type="checkbox"] {
  accent-color: var(--accent, #3b82f6);
  margin: 0;
}
.ind-set-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
}
.ind-set-color {
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
  flex-shrink: 0;
}
.ind-set-time {
  margin-left: auto;
  font-size: 10px;
  color: var(--text-muted);
  font-weight: 600;
  padding-left: 10px;
}
/* Editable session rows: enable ✓ + color dot + name + start/end times */
.ind-set-edit {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ind-set-name {
  width: 92px;
  font-size: 11px;
  font-weight: 700;
  color: var(--text);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  padding: 2px 4px;
}
.ind-set-name:hover,
.ind-set-name:focus {
  border-color: var(--border, #444);
  outline: none;
}
.ind-set-edit .ind-set-time {
  margin-left: 0;
  font-size: 10.5px;
  color: var(--text);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  padding: 1px 2px;
  width: 84px;
}
.ind-set-edit .ind-set-time:hover,
.ind-set-edit .ind-set-time:focus {
  border-color: var(--border, #444);
  outline: none;
}
.ind-set-city {
  font-size: 9.5px;
  color: var(--text-muted);
  margin-left: auto;
  white-space: nowrap;
}
.ind-set-remove {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  cursor: pointer;
  padding: 0 3px;
  border-radius: 4px;
  line-height: 1;
}
.ind-set-remove:hover {
  color: #f23645;
  background: rgba(242, 54, 69, 0.12);
}
.ind-set-add {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--border, #444);
}
.ind-set-add .ind-set-name {
  flex: 1;
  min-width: 0;
  border-color: var(--border, #444);
}
.ind-set-add .ind-set-time {
  margin-left: 0;
  width: 84px;
  font-size: 10.5px;
  color: var(--text);
  background: transparent;
  border: 1px solid var(--border, #444);
  border-radius: 4px;
  padding: 1px 2px;
}
.ind-set-add-btn {
  border: none;
  background: var(--accent, #3b82f6);
  color: #fff;
  font-size: 10.5px;
  font-weight: 700;
  padding: 4px 8px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
}
.ind-set-add-btn:hover {
  filter: brightness(1.12);
}
.label-text {
  font-weight: 800;
  font-size: 13px;
  letter-spacing: -0.02em;
  text-shadow: 0 1px 8px rgba(0, 0, 0, 0.08);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.flag-img {
  width: 16px;
  height: 12px;
  object-fit: cover;
  border-radius: 2px;
  vertical-align: middle;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.06);
}
/* Round coin/metal logos are square — the 16×12 flag frame crops their
   tops and bottoms. Crypto icons are vendored same-origin under /icons/coins
   (legacy jsDelivr kept for cached pages), metals are data-URIs. */
.flag-img[src*="/icons/coins/"],
.flag-img[src*="jsdelivr"],
.flag-img[src^="data:"] {
  width: 17px;
  height: 17px;
  border-radius: 50%;
  object-fit: contain;
  background: var(--btn-bg);
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.08);
  vertical-align: middle;
}

.flag-emoji {
  font-size: 12px;
  line-height: 1;
}
.overlay {
  position: absolute;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 5; /* above the drawing layer (3) */
  background: var(--bg-panel);
  border: 1px solid var(--border);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  padding: 8px 14px;
  border-radius: 20px;
  max-width: 90%;
  text-align: center;
  pointer-events: none;
  box-shadow: var(--card-shadow);
  backdrop-filter: blur(12px);
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.overlay.center {
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  flex-direction: column;
  padding: 0;
  border-radius: 16px;
}
.overlay.loading-only {
  background: transparent;
  border: none;
  box-shadow: none;
  backdrop-filter: none;
}
.loading-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.loading-title {
  font-weight: 800;
  font-size: 13px;
  color: var(--text);
}
.loading-sub {
  font-size: 11px;
  color: var(--text-muted);
  font-weight: 500;
}
.overlay.error {
  border-color: rgba(239, 83, 80, 0.35);
  color: #ef5350;
  background: rgba(239, 83, 80, 0.08);
}
.overlay.muted {
  flex-direction: column;
  gap: 4px;
  color: var(--text-muted);
  padding: 12px 16px;
  border-radius: 12px;
}
.overlay.loading-more {
  top: auto;
  bottom: 12px;
  background: var(--bg-panel);
  font-size: 11px;
  padding: 6px 10px;
  border-radius: 12px;
}
.overlay-title {
  color: var(--text);
  font-weight: 700;
}
.overlay-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  flex-shrink: 0;
}
.overlay-spinner.large {
  width: 40px;
  height: 40px;
  border-width: 4px;
  border-color: transparent;
  border-top-color: var(--accent);
  border-right-color: var(--accent);
  filter: drop-shadow(0 0 6px rgba(41, 98, 255, 0.35));
}
.hint {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  opacity: 0.85;
  font-weight: 500;
  max-width: 420px;
}
.axis-tag {
  position: absolute;
  right: 0;
  z-index: 5; /* above the drawing layer (3) so rects never cover the countdown */
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--accent); /* same blue as the live-price label */
  color: #fff;
  border-radius: 3px 0 0 3px;
  pointer-events: none;
  box-sizing: border-box;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
  white-space: nowrap;
  padding: 0 6px;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* ── Drawing overlay ─────────────────────────────────────────────────── */
/* Two stacked layers over the chart:
 *   .drawing-layer     — visible rectangles, z-ordered BEHIND the candle
 *                        painting (LWC's series canvas sits at z-index 1,
 *                        crosshair at 2), so a small rectangle drawn on a
 *                        low timeframe hides behind candle bodies on
 *                        coarser ones instead of covering them.
 *   .drawing-hit-layer — invisible duplicates ABOVE the candles carrying
 *                        all hit-testing (select / drag / resize handles).
 * The whole visible layer is pointer-transparent; only the hit rects
 * capture the pointer. */
.drawing-layer {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  /* Windows Chromium WITHOUT GPU acceleration (software rendering) coalesced
     this behind-the-canvas layer's repaints with the candle canvas painting
     on top, so moved rectangles/trendlines froze in screen space while the
     chart panned. Promoting the layer to its own composited layer keeps its
     invalidation independent of the canvas — drawings stay glued to the
     chart. (No visual change: translateZ(0) is a no-op transform.) */
  transform: translate3d(var(--tk-chart-dx, 0px), 0, 0);
  will-change: transform;
  backface-visibility: hidden;
}
/* Measure tool layer: ABOVE the candle canvases so the box and its stats
   label stay readable when drawn over candle bodies. */
.measure-layer {
  position: absolute;
  inset: 0;
  z-index: 6;
  pointer-events: none;
  transform: translate3d(var(--tk-chart-dx, 0px), 0, 0);
}
/* Sessions indicator background boxes — behind the drawings layer. */
.pine-objects-layer {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  transform: translate3d(var(--tk-chart-dx, 0px), 0, 0);
  will-change: transform;
  backface-visibility: hidden;
}
.pine-objects-layer svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.pine-box {
  position: absolute;
  pointer-events: none;
}
.pine-label {
  position: absolute;
  font-size: 10px;
  font-weight: 700;
  pointer-events: none;
  white-space: pre;
  transform: translateY(-100%);
  padding: 2px 4px;
  border-radius: 3px;
}
.pine-label-label_up {
  transform: translateY(0);
}
.pine-label-label_left {
  transform: translate(-100%, -50%);
}
.pine-label-label_right {
  transform: translate(0, -50%);
}
/* Dashboard tables rendered by user scripts (table.new / table.cell). */
.pine-table {
  position: absolute;
  pointer-events: none;
  font-size: 11px;
  line-height: 1.5;
  border-radius: 4px;
  overflow: hidden;
}
.pine-table table {
  border-collapse: collapse;
}
.pine-table td {
  padding: 2px 8px;
  white-space: pre;
  font-weight: 600;
}
.pine-table-top_right { top: 8px; right: 12px; }
.pine-table-top_left { top: 8px; left: 12px; }
.pine-table-top_center { top: 8px; left: 50%; transform: translateX(-50%); }
.pine-table-middle_right { top: 50%; right: 12px; transform: translateY(-50%); }
.pine-table-middle_left { top: 50%; left: 12px; transform: translateY(-50%); }
.pine-table-middle_center { top: 50%; left: 50%; transform: translate(-50%, -50%); }
.pine-table-bottom_right { bottom: 8px; right: 12px; }
.pine-table-bottom_left { bottom: 8px; left: 12px; }
.pine-table-bottom_center { bottom: 8px; left: 50%; transform: translateX(-50%); }
.session-layer {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  /* Same software-rendering projection fix as .drawing-layer above. */
  transform: translate3d(var(--tk-chart-dx, 0px), 0, 0);
  will-change: transform;
  backface-visibility: hidden;
}
.session-box {
  position: absolute;
}
.session-label {
  position: absolute;
  left: 5px;
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.03em;
  white-space: nowrap;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
}
/* ── Fixed Range Volume Profile ──────────────────────────────────────────
 * .vp-layer      — window shading + up/down histogram + POC/VA lines,
 *                  BEHIND the candles (z-0, same stacking as sessions).
 * .vp-hit-layer  — anchor strips + window body above the candles (z-2),
 *                  below the drawing hit layer (z-3). */
.vp-layer {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  /* Same software-rendering projection fix as .session-layer above. */
  transform: translate3d(var(--tk-chart-dx, 0px), 0, 0);
  will-change: transform;
  backface-visibility: hidden;
}
.vp-bar {
  position: absolute;
}
.vp-line {
  position: absolute;
  height: 2px;
  margin-top: -1px;
  border-radius: 1px;
}
.vp-poc-label {
  position: absolute;
  right: 6px;
  transform: translateY(-50%);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 3px;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  z-index: 1;
}
.vp-line-dashed {
  background: none; /* color arrives as a repeating-gradient inline */
  height: 1px;
  margin-top: 0;
}
.vp-anchor-line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
}
.vp-no-data {
  position: absolute;
  right: 10px;
  top: 10px;
  font-size: 11px;
  color: var(--text-muted);
  background: var(--bg-panel, rgba(0, 0, 0, 0.25));
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 9px;
  pointer-events: none;
}
.vp-hit-layer {
  position: absolute;
  inset: 0;
  /* z-3: must beat LWC's pane canvas (z-2, later in DOM — it won the tie at
     z-2 and swallowed every pointerdown, so the anchors were undraggable).
     Ties with .drawing-hit-layer (z-3, later) → a selected drawing's handles
     keep pointer priority where they overlap. */
  z-index: 3;
  pointer-events: none;
  transform: translate3d(var(--tk-chart-dx, 0px), 0, 0);
}
.vp-anchor {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 13px;
  margin-left: -6px;
  cursor: ew-resize;
  pointer-events: auto;
  touch-action: none;
}
.vp-grip {
  position: absolute;
  left: 50%;
  width: 11px;
  height: 4px;
  margin-left: -5.5px;
  border-radius: 2px;
  opacity: 0.9;
}
.vp-grip:first-child {
  top: 8px;
}
.vp-grip:last-child {
  bottom: 8px;
}
.vp-set-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--text);
  white-space: nowrap;
  cursor: pointer;
}
.vp-set-hint {
  font-size: 10.5px;
  color: var(--text-muted);
  padding: 2px 4px 0;
}
/* Clip overlay children (boxes, hit areas, handles) to the chart area so
   nothing renders over or can be drawn on the price/time scales. */
.drawing-clip {
  overflow: hidden;
}
.drawing-hit-layer {
  position: absolute;
  inset: 0;
  z-index: 3;
  pointer-events: none;
  transform: translate3d(var(--tk-chart-dx, 0px), 0, 0);
}
/* The SELECTED drawing's grab areas always win the pointer — resizing
   follows the selection no matter which drawings overlap it. Handles
   only exist on the selected drawing, so lifting them is safe too. */
.drawing-hit-rect.selected,
.drawing-hit-rect.selected .rect-edge-hit,
.trend-hit.selected,
.pos-hit.selected,
.pos-hit.selected .pos-level-hit,
.pos-hit.selected .pos-edge-hit,
.pos-hit.selected .resize-handle.pos-handle,
.single-hit.selected,
.single-handle,
.resize-handle {
  z-index: 30;
}

/* Touch: a finger-drag on a drawing must move the drawing, not scroll the
   page — without this the browser fires pointercancel mid-gesture */
.drawing-hit-rect,
.rect-edge-hit,
.resize-handle,
.trend-hit,
.trend-handle,
.pos-hit,
.pos-level-hit,
.pos-edge-hit,
.single-hit,
.demo-line-hit {
  touch-action: none;
}
/* While a drawing tool is active, existing drawings must not swallow
   the press, and the live preview is never interactive. */
.drawing-hit-layer.drawing-mode .drawing-hit-rect,
.drawing-hit-layer.drawing-mode .rect-edge-hit,
.drawing-hit-layer.drawing-mode .trend-hit,
.drawing-hit-layer.drawing-mode .trend-handle,
.drawing-hit-layer.drawing-mode .pos-hit,
.drawing-hit-layer.drawing-mode .pos-level-hit,
.drawing-hit-layer.drawing-mode .pos-edge-hit,
.drawing-hit-layer.drawing-mode .pos-handle,
.drawing-hit-layer.drawing-mode .single-hit,
.drawing-hit-layer.drawing-mode .single-handle {
  pointer-events: none;
}
/* Replay pick mode: the click must cut the chart, never select a drawing
   or grab a demo line — all hit targets go click-transparent. */
.demo-hit-layer.drawing-mode .demo-line-hit {
  pointer-events: none;
}
.chart-container.rect-mode,
.chart-container.rect-mode * {
  cursor: crosshair;
}
.drawing-rect {
  position: absolute;
  border: 1.5px solid;
  border-radius: 2px;
  pointer-events: none;
  transition: box-shadow 150ms;
}
/* Measure tool (TradingView-style): direction-colored translucent box with
   an arrow through the middle pointing at the change, and a solid blue
   stats label at the end side (above for +, below for −). */
.measure-box {
  position: absolute;
  pointer-events: none;
  overflow: hidden;
  z-index: 4;
}
.measure-box.up {
  background: rgba(41, 98, 255, 0.18);
  border: 1px solid rgba(41, 98, 255, 0.9);
}
.measure-box.down {
  background: rgba(239, 83, 80, 0.16);
  border: 1px solid rgba(239, 83, 80, 0.9);
}
.measure-arrow {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  width: 2px;
}
.measure-box.up .measure-arrow {
  top: 12px;
  bottom: 3px;
  background: rgba(41, 98, 255, 0.95);
}
.measure-box.down .measure-arrow {
  top: 3px;
  bottom: 12px;
  background: rgba(239, 83, 80, 0.95);
}
.measure-tip {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  width: 0;
  height: 0;
  border-left: 6px solid transparent;
  border-right: 6px solid transparent;
}
.measure-box.up .measure-tip {
  top: 2px;
  border-bottom: 10px solid rgba(41, 98, 255, 0.95);
}
.measure-box.down .measure-tip {
  bottom: 2px;
  border-top: 10px solid rgba(239, 83, 80, 0.95);
}
.measure-label {
  position: absolute;
  z-index: 5;
  background: #2962ff;
  border: 1px solid rgba(255, 255, 255, 0.35);
  border-radius: 6px;
  padding: 4px 10px;
  text-align: center;
  pointer-events: none;
  white-space: nowrap;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
}
.measure-label.up {
  transform: translate(-50%, calc(-100% - 5px));
}
.measure-label.down {
  transform: translate(-50%, 5px);
}
.measure-l1 {
  font-size: 13px;
  font-weight: 700;
  color: #fff;
}
.measure-l2 {
  font-size: 11px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.92);
  margin-top: 1px;
}
.drawing-hit-rect {
  position: absolute;
  /* Wrapper stays click-transparent — only the body/edge children below
     take the pointer, so gaps between them always reach the chart. */
  pointer-events: none;
  cursor: crosshair;
}
/* Border-only rectangles: same rule — body transparent, edges interactive
   (the selector below keeps .rect-edge-hit at pointer-events: auto). */
.drawing-hit-rect.border-only {
  pointer-events: none;
}
/* Unselected body: fully click-transparent — the chart's own crosshair
   (h/v lines) shows through, no move cursor, no highlight. Selection
   happens only via the edges below. */
.rect-body-hit {
  position: absolute;
  inset: 0;
  pointer-events: none;
  cursor: crosshair;
  background: transparent;
}
/* Selected body: draggable — move cursor, faint tint, h/v lines still show
   (tint is translucent). Dragging here moves the whole rect. */
.drawing-hit-rect.selected .rect-body-hit {
  pointer-events: auto;
  cursor: move;
  background: rgba(41, 98, 255, 0.04);
}
.rect-edge-hit {
  position: absolute;
  pointer-events: auto;
  /* Unselected edge: the "selecting" cursor — hover invites a click that
     selects + opens handles/panel. */
  cursor: pointer;
}
.drawing-hit-rect.selected .rect-edge-hit.top,
.drawing-hit-rect.selected .rect-edge-hit.bottom { cursor: ns-resize; }
.drawing-hit-rect.selected .rect-edge-hit.left,
.drawing-hit-rect.selected .rect-edge-hit.right { cursor: ew-resize; }
.rect-edge-hit.top {
  top: -2px;
  left: 0;
  right: 0;
  height: 4px;
}
.rect-edge-hit.bottom {
  bottom: -2px;
  left: 0;
  right: 0;
  height: 4px;
}
.rect-edge-hit.left {
  left: -2px;
  top: 0;
  bottom: 0;
  width: 4px;
}
.rect-edge-hit.right {
  right: -2px;
  top: 0;
  bottom: 0;
  width: 4px;
}
.drawing-hit-rect.selected {
  cursor: move;
}
.drawing-rect:hover {
  box-shadow: 0 0 0 1px rgba(41, 98, 255, 0.4);
}
.drawing-rect.selected {
  border-width: 2px;
  box-shadow: 0 0 0 2px rgba(41, 98, 255, 0.5);
}
/* Border-only mode: ~1.5× border thickness. 2.25px would be snapped to 2px
   by the browser, so 2.5px is used to keep the step visible (3px selected). */
.drawing-rect.border-only {
  border-width: 2.5px;
}
.drawing-rect.border-only.selected {
  border-width: 3px;
  box-shadow: 0 0 0 1px rgba(41, 98, 255, 0.5);
}

/* ── Trendline SVG layers ─────────────────────────────────────────────── */
.trend-svg,
.trend-hit-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
}
/* Fat transparent stroke grabs the pointer; handles sit on top of it */
.trend-hit {
  pointer-events: stroke;
  cursor: move;
}
.trend-hit:hover {
  cursor: pointer;
}
/* Grab target only — the dot itself is painted on the chart canvas. */
.trend-handle {
  pointer-events: all;
  fill: transparent;
  stroke: transparent;
  stroke-width: 1.5;
  cursor: pointer;
}
/* Invisible halo doubling the grab area of each handle */
.trend-handle::before {
  content: "";
  position: absolute;
  inset: -6px;
}
/* Grab target only — the visible square is painted on the chart canvas
   (above the candles), so the DOM node stays fully transparent. */
.resize-handle {
  position: absolute;
  width: 8px;
  height: 8px;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 2px;
  pointer-events: auto;
}
/* Invisible halo that doubles the grab area of each handle so aiming is easy */
.resize-handle::before {
  content: "";
  position: absolute;
  inset: -5px;
}
.resize-handle.nw {
  left: -4px;
  top: -4px;
  cursor: nw-resize;
}
.resize-handle.ne {
  right: -4px;
  top: -4px;
  cursor: ne-resize;
}
.resize-handle.sw {
  left: -4px;
  bottom: -4px;
  cursor: sw-resize;
}
.resize-handle.se {
  right: -4px;
  bottom: -4px;
  cursor: se-resize;
}
.resize-handle.n {
  left: 50%;
  top: -4px;
  transform: translateX(-50%);
  cursor: n-resize;
}
.resize-handle.s {
  left: 50%;
  bottom: -4px;
  transform: translateX(-50%);
  cursor: s-resize;
}
.resize-handle.w {
  left: -4px;
  top: 50%;
  transform: translateY(-50%);
  cursor: w-resize;
}
.resize-handle.e {
  right: -4px;
  top: 50%;
  transform: translateY(-50%);
  cursor: e-resize;
}

/* ── Rectangle edit panel ────────────────────────────────────────────── */
.rect-edit-panel {
  position: absolute;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15);
  pointer-events: auto;
}
/* Phones/tablets: the panel row is ~366px wide — on a small pane the delete
   button would land off-chart (clipped by the pane). Let it wrap and cap it
   to the viewport instead, with slightly larger touch targets. */
@media (max-width: 640px) {
  .rect-edit-panel {
    max-width: calc(100vw - 24px);
    flex-wrap: wrap;
    row-gap: 6px;
    padding: 5px 6px;
  }
  .edit-btn {
    width: 30px;
    height: 30px;
  }
  .color-swatch {
    width: 20px;
    height: 20px;
  }
}
.edit-colors {
  display: flex;
  gap: 4px;
}
.color-swatch {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  border: 2px solid transparent;
  cursor: pointer;
  transition: all 120ms;
}
.color-swatch:hover {
  transform: scale(1.15);
}
.color-swatch.active {
  border-color: var(--text);
  transform: scale(1.1);
}
/* Icon buttons (fill toggle / delete) and group separators */
.panel-divider {
  width: 1px;
  height: 18px;
  background: var(--border);
  flex-shrink: 0;
}
.edit-btn {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
  border-radius: 7px;
  cursor: pointer;
  flex-shrink: 0;
  transition:
    color 140ms,
    background 140ms,
    border-color 140ms,
    transform 140ms;
}
.edit-btn:hover {
  color: var(--accent);
  border-color: var(--accent);
  background: rgba(41, 98, 255, 0.1);
  transform: translateY(-1px);
}
.edit-btn:active {
  transform: translateY(0);
}
/* Border-only state: dashed outline echoes the rect's border-only look */
.edit-btn.off {
  color: var(--text-muted);
  border-style: dashed;
}
.edit-btn.off:hover {
  color: var(--accent);
  border-style: solid;
}
.edit-btn.danger:hover {
  color: #ef5350;
  border-color: rgba(239, 83, 80, 0.55);
  background: rgba(239, 83, 80, 0.1);
}
.rect-context-menu {
  z-index: 30; /* above the edit panel (20) and rectangles (2) */
}
/* "More colors" chip + toggleable palette popup */
.palette-anchor {
  position: relative;
  display: inline-flex;
}
.color-more {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  cursor: pointer;
  border: 1px dashed var(--border);
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1;
  display: grid;
  place-items: center;
  padding: 0;
  transition: all 120ms;
}
.color-more:hover,
.color-more.active {
  border-color: var(--accent);
  color: var(--accent);
}
.palette-pop {
  position: absolute;
  top: 24px;
  left: 0;
  z-index: 40;
  display: grid;
  grid-template-columns: repeat(4, 18px);
  gap: 5px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
}
/* Opacity slider row */
.opacity-row {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: default;
}
.opacity-icon {
  font-size: 10px;
  color: var(--text-muted);
}
.opacity-slider {
  width: 64px;
  height: 3px;
  accent-color: var(--accent);
  cursor: pointer;
}
.opacity-value {
  font-size: 10px;
  color: var(--text-muted);
  min-width: 26px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
/* Dash style switcher row (trendline edit panel) */
.dash-row {
  display: inline-flex;
  gap: 4px;
}
.dash-btn {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
  border-radius: 7px;
  cursor: pointer;
  flex-shrink: 0;
  transition: all 140ms;
}
.dash-btn:hover {
  color: var(--accent);
  border-color: var(--accent);
}
.dash-btn.active {
  color: var(--accent);
  border-color: var(--accent);
  background: rgba(41, 98, 255, 0.1);
}
.dash-sample {
  display: block;
  width: 16px;
  border-top: 2px solid currentColor;
}
.dash-sample.dotted {
  border-top-style: dotted;
  border-top-width: 3px;
}
.dash-sample.dashed {
  border-top-style: dashed;
}

/* ── Long / Short position layers ────────────────────────────────────── */
.pos-svg {
  /* inherits .trend-svg geometry (absolute inset 0, pointer-events none) */
}
.pos-hit {
  position: absolute;
  pointer-events: auto;
  cursor: move;
  /* invisible: geometry only */
}
.pos-level-hit {
  position: absolute;
  left: 0;
  right: 0;
  height: 8px;
  cursor: ns-resize;
}
.pos-edge-hit {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 6px;
  cursor: ew-resize;
}
.pos-handle {
  cursor: nwse-resize;
}
.pos-label-layer {
  position: absolute;
  inset: 0;
  /* BELOW the hit layer (3) so the corner handles never hide behind a
     label, but still above the candle canvas (1) and the drawing boxes. */
  z-index: 2;
  pointer-events: none;
}
.pos-label {
  position: absolute;
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  padding: 1px 5px;
  border-radius: 4px;
  white-space: nowrap;
  /* Adaptive: derived from the EFFECTIVE chart background (custom/template
     colors included) so R:R / TP / SL labels stay readable on any chart
     background — matching the symbol label and axis ink. */
  background: var(--pos-label-bg, var(--bg-panel));
  border: 1px solid var(--pos-label-border, var(--border));
  color: var(--pos-label-ink, var(--text));
}
.pos-label.entry {
  color: var(--accent);
  border-color: rgba(41, 98, 255, 0.5);
}
.pos-label.tp {
  color: #26a69a;
  border-color: rgba(38, 166, 154, 0.5);
}
.pos-label.sl {
  color: #ef5350;
  border-color: rgba(239, 83, 80, 0.5);
}
.pos-label.rline {
  color: #26a69a;
  border-color: rgba(38, 166, 154, 0.35);
  min-width: 14px;
  text-align: center;
  padding: 1px 3px;
}
.pos-direction-badge {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.04em;
  padding: 3px 8px;
  border-radius: 6px;
  color: #fff;
  flex-shrink: 0;
}
.pos-direction-badge.long {
  background: #26a69a;
}
.pos-direction-badge.short {
  background: #ef5350;
}

/* ── One-click lines (hline / hray / vline) ──────────────────────────── */
.single-line {
  position: absolute;
  pointer-events: none;
}
.single-line.hline {
  left: 0;
  right: 0;
  border-top: 2px solid;
}
.single-line.hray {
  right: 0;
  border-top: 2px solid;
}
.single-line.vline {
  top: 0;
  bottom: 0;
  border-left: 2px solid;
}
.single-line.dashed {
  border-top-style: dashed;
  border-left-style: dashed;
}
.single-line.dotted {
  border-top-style: dotted;
  border-left-style: dotted;
}
.single-line.selected.hline,
.single-line.selected.hray {
  border-top-width: 3px;
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.25);
}
.single-line.selected.vline {
  border-left-width: 3px;
}
.single-hit {
  position: absolute;
  pointer-events: auto;
}
.single-hit.hline {
  left: 0;
  right: 0;
  height: 9px;
  cursor: ns-resize;
}
.single-hit.hray {
  right: 0;
  height: 9px;
  cursor: move;
}
.single-hit.vline {
  top: 0;
  bottom: 0;
  width: 9px;
  cursor: ew-resize;
}
/* Resize corners: middle of hline/vline, left anchor of hray */
.single-handle.hline {
  cursor: ns-resize;
}
.single-handle.vline {
  cursor: ew-resize;
}
.single-handle.hray {
  cursor: move;
}
/* Axis tags + crosshair rendered in a fixed body-level layer (teleported
   out of the chart's stacking tree — no canvas can ever paint over them) */
/* Shift bands for the one-click lines' axis tags: full-size static wrappers
   inside the fixed layer, transformed by the drag-pan shift (time band
   horizontally, price band vertically) so the tags move with their line
   instead of freezing mid-pan. */
.single-tag-band {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.axis-tag-layer-fixed {
  position: fixed;
  inset: 0;
  z-index: 9999;
  pointer-events: none;
}
.single-price-tag,
.single-time-tag {
  position: absolute;  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: #fff;
  padding: 2px 6px;
  border-radius: 3px;
  white-space: nowrap;
  background: #2962ff;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
}
/* Price tag pinned to the price scale (flush right, like LWC's own labels) */
.single-price-tag {
  right: 0;
  border-radius: 3px 0 0 3px;
}
/* ── Magnet snapping crosshair ───────────────────────────────────────── */
.xhair-line {
  position: absolute;
  z-index: 6;
  pointer-events: none;
  will-change: transform;
}
.xhair-line.v {
  top: 0;
  bottom: 0;
  width: 2px;
  /* explicit 4px dash / 4px gap — identical to the native crosshair's
     LineStyle.Dashed at width 2, so both crosshairs look the same */
  background-image: repeating-linear-gradient(to bottom, #758696 0 4px, transparent 4px 8px);
}
.xhair-line.h {
  left: 0;
  right: 0;
  height: 2px;
  background-image: repeating-linear-gradient(to right, #758696 0 4px, transparent 4px 8px);
}
.single-time-tag {
  transform: translateX(-50%);
}

/* ── Replay mode ─────────────────────────────────────────────────────── */
.replay-layer {
  position: absolute;
  inset: 0;
  z-index: 4;
  pointer-events: none;
}
.replay-vl {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1.5px;
  background: var(--accent);
  box-shadow: 0 0 8px rgba(41, 98, 255, 0.5);
}
.replay-vl.picking {
  background: #f59e0b;
  box-shadow: 0 0 8px rgba(245, 158, 11, 0.5);
}
.replay-vl.playing {
  background: #26a69a;
  box-shadow: 0 0 8px rgba(38, 166, 154, 0.5);
}
.replay-vl-knob {
  position: absolute;
  top: 6px;
  left: 50%;
  transform: translateX(-50%);
  background: var(--bg-panel);
  border: 1px solid var(--accent);
  color: var(--accent);
  border-radius: 4px;
  font-size: 8px;
  line-height: 1;
  padding: 2px 3px;
}
.replay-panel {
  position: absolute;
  bottom: 40px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 25;
  display: flex;
  align-items: center;
  gap: 5px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 6px 10px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.3);
  pointer-events: auto;
}
.replay-hint {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-muted);
  margin-right: 4px;
  white-space: nowrap;
}
.rp-btn {
  min-width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  padding: 0 6px;
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
  border-radius: 7px;
  cursor: pointer;
  font-size: 11px;
  font-weight: 700;
  flex-shrink: 0;
  transition: all 140ms;
  user-select: none;
}
.rp-btn:hover {
  color: var(--accent);
  border-color: var(--accent);
}
.rp-btn.accent {
  background: var(--accent-gradient);
  border-color: transparent;
  color: #fff;
}
.rp-btn.danger:hover {
  color: #ef5350;
  border-color: rgba(239, 83, 80, 0.55);
}
.rp-btn.speed.active {
  color: var(--accent);
  border-color: var(--accent);
  background: rgba(41, 98, 255, 0.12);
}
.replay-price-tag {
  position: absolute;
  right: 0;
  /* Above LWC's canvases (series 1, crosshair 2) — like the countdown
     .axis-tag (5): the badge's solid background must paint OVER the axis
     text, or the black gridline prices show through it on the scale. */
  z-index: 5;
  background: #26a69a;
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  padding: 2px 6px;
  border-radius: 3px 0 0 3px;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
}

/* ── Demo trading (paper trading) ── */
.demo-lines,
.demo-hit-layer,
.demo-tag-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  transform: translate3d(var(--tk-chart-dx, 0px), 0, 0);
}
.demo-lines,
.demo-tag-layer {
  z-index: 5;
}
.demo-hit-layer {
  z-index: 7;
}
.demo-line {
  position: absolute;
  left: 0;
  right: 0;
  height: 1.5px;
  pointer-events: none;
}
.demo-line.dashed {
  background: repeating-linear-gradient(90deg, currentColor 0 6px, transparent 6px 11px);
}
.demo-line-hit {
  position: absolute;
  left: 0;
  right: 0;
  height: 9px;
  pointer-events: auto;
  cursor: ns-resize;
}
.demo-tag-layer {
  position: absolute;
  inset: 0;
  z-index: 8;
  pointer-events: none;
}
.demo-axis-tag {
  position: absolute;
  right: 0;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: #fff;
  padding: 2px 6px;
  border-radius: 3px 0 0 3px;
  white-space: nowrap;
}
.demo-axis-tag.entry {
  background: #2962ff;
}
.demo-axis-tag.sl {
  background: #ef5350;
}
.demo-axis-tag.tp {
  background: #26a69a;
}
/* Left-edge line labels: lot + $ loss on SL, $ reward + R:R on TP —
   solid level colors with white text so they stay readable on any
   background / theme */
.demo-line-label {
  position: absolute;
  /* pinned to the left edge of the chart pane */
  left: 2px;
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: 4px;
  color: #fff;
  background: #2962ff;
  white-space: nowrap;
  pointer-events: none;
  text-shadow: none;
}
.demo-line-label.entry {
  background: #2962ff;
}
.demo-line-label.sl {
  background: #ef5350;
}
.demo-line-label.tp {
  background: #26a69a;
}
.demo-size-modes {
  display: inline-flex;
  gap: 2px;
  background: var(--btn-bg);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 2px;
}
.demo-mode {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 800;
  padding: 3px 8px;
  border-radius: 5px;
  cursor: pointer;
}
.demo-mode.active {
  background: var(--accent-gradient);
  color: #fff;
}
.demo-err {
  font-size: 10px;
  color: #ef5350;
  font-weight: 700;
  white-space: nowrap;
}
.demo-mgr {
  position: absolute;
  top: 12px;
  right: 12px; /* near the watchlist side of the chart */
  z-index: 26;
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 132px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 6px 8px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.3);
}
.demo-mgr.mini {
  width: auto;
  padding: 3px;
  background: transparent;
  border: none;
  box-shadow: none;
}
.demo-mgr-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.demo-mgr-title {
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 0.08em;
  color: #26a69a;
}
.demo-mini-btn {
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text-muted);
  border-radius: 5px;
  cursor: pointer;
  font-size: 11px;
  line-height: 1;
  padding: 0;
}
.demo-mini-btn:hover {
  color: var(--text);
  border-color: var(--border-strong, var(--border));
}
.demo-mgr-inp {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  font-size: 10px;
  color: var(--text-muted);
  font-weight: 600;
}
.demo-mgr-inp input {
  width: 64px;
  padding: 3px 6px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text);
  font-size: 11px;
  font-weight: 700;
  outline: none;
  text-align: right;
}
.demo-mgr-inp input:focus {
  border-color: var(--accent);
}
.demo-mgr-btns,
.demo-draft-btns {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
}
.demo-draft-btns {
  grid-template-columns: 2fr 1fr;
}
.dm-btn {
  height: 24px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
  transition: all 140ms;
  white-space: nowrap;
}
.dm-btn.buy:hover {
  color: #26a69a;
  border-color: #26a69a;
}
.dm-btn.sell:hover {
  color: #ef5350;
  border-color: #ef5350;
}
.dm-btn.set {
  background: var(--accent-gradient);
  border-color: transparent;
  color: #fff;
}
.dm-btn.cancel {
  color: var(--text-muted);
}
.dm-btn.cancel:hover {
  color: #ef5350;
  border-color: rgba(239, 83, 80, 0.5);
}
.demo-tb-title {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.08em;
  color: #26a69a;
  margin-right: 2px;
}
.demo-inp {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-muted);
}
.demo-inp input {
  width: 62px;
  padding: 4px 6px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text);
  font-size: 11px;
  font-weight: 700;
  outline: none;
}
.demo-inp input:focus {
  border-color: var(--accent);
}
.demo-tb-btn {
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  transition: all 140ms;
}
.demo-tb-btn.buy:hover {
  color: #26a69a;
  border-color: #26a69a;
}
.demo-tb-btn.sell:hover {
  color: #ef5350;
  border-color: #ef5350;
}
.demo-tb-btn.buy.armed,
.demo-tb-btn.sell.armed {
  background: var(--accent-gradient);
  border-color: transparent;
  color: #fff;
  box-shadow: 0 2px 10px rgba(41, 98, 255, 0.35);
}
.demo-err {
  font-size: 10px;
  color: #ef5350;
  font-weight: 700;
  white-space: nowrap;
}
.demo-bottom {
  /* in-flow section UNDER the chart (flex column sibling) — never covers
     the candles */
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
  max-height: 240px;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
}
.demo-bottom-head {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 8px 12px 4px;
  flex-wrap: wrap;
}
.demo-badge {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.08em;
  color: #fff;
  background: #26a69a;
  border-radius: 5px;
  padding: 3px 8px;
}
.demo-stat {
  font-size: 11px;
  color: var(--text-muted);
  font-weight: 600;
}
.demo-stat b {
  color: var(--text);
  font-weight: 800;
  margin-left: 4px;
  font-variant-numeric: tabular-nums;
}
.demo-flex {
  flex: 1;
}
.demo-reset {
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 700;
  border-radius: 6px;
  padding: 3px 8px;
  cursor: pointer;
}
.demo-reset:hover {
  color: #ef5350;
  border-color: rgba(239, 83, 80, 0.5);
}
.demo-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 12px 6px;
}
.demo-tab {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 700;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.demo-tab.active {
  background: var(--btn-bg);
  color: var(--text);
}
.demo-period {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 700;
  border-radius: 6px;
  padding: 2px 7px;
  cursor: pointer;
}
.demo-period.active {
  color: var(--accent);
  border-color: var(--accent);
}
.demo-table {
  overflow: auto;
  padding: 0 12px 10px;
}
.demo-empty {
  font-size: 11px;
  color: var(--text-muted);
  padding: 8px 4px;
}
.demo-table table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}
.demo-table th {
  text-align: left;
  color: var(--text-muted);
  font-weight: 700;
  padding: 3px 8px;
  border-bottom: 1px solid var(--border);
  position: sticky;
  top: 0;
  background: var(--bg-panel);
}
.demo-table td {
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
  font-variant-numeric: tabular-nums;
  color: var(--text);
}
.demo-table .pos {
  color: #26a69a;
}
.demo-table .neg {
  color: #ef5350;
}
.demo-close {
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 11px;
  padding: 2px 4px;
  border-radius: 4px;
}
.demo-close:hover {
  color: #ef5350;
  background: rgba(239, 83, 80, 0.1);
}
.demo-stats {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  padding: 4px 0 2px;
}
.demo-stat-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px 12px;
  min-width: 90px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.demo-stat-card span {
  font-size: 9px;
  color: var(--text-muted);
  font-weight: 700;
  letter-spacing: 0.04em;
}
.demo-stat-card b {
  font-size: 13px;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.demo-stat-card .pos {
  color: #26a69a;
}
.demo-stat-card .neg {
  color: #ef5350;
}
.rp-sep {
  width: 1px;
  height: 18px;
  background: var(--border);
  flex-shrink: 0;
}

/* ── Phone touch targets: fingers need fat hit areas ────────────────────
   Desktop aiming is fine with 4px edge strips, 9px line bands and 14px
   strokes; a finger is not — taps on rectangles/lines kept missing and
   the edit panel needed several touches to open. Only COARSE pointers
   (phones/tablets) get enlarged INVISIBLE hit areas; the drawn visuals
   and desktop geometry are untouched. Bands extend mostly INWARD so the
   chart between drawings still pans, and the deep interior of an
   unfilled rectangle stays pan-through. */
@media (pointer: coarse) {
  /* Rectangle edges: 4px strips → ~26px bands straddling the border */
  .rect-edge-hit.top {
    top: -8px;
    height: 26px;
  }
  .rect-edge-hit.bottom {
    bottom: -8px;
    height: 26px;
  }
  .rect-edge-hit.left {
    left: -8px;
    width: 26px;
  }
  .rect-edge-hit.right {
    right: -8px;
    width: 26px;
  }
  /* Trendline / polyline: 14px → 30px fat transparent stroke */
  .trend-hit {
    stroke-width: 30px;
  }
  /* Horizontal line / ray / vertical line: inline `top`/`left` position the
     band, so the enlargement re-centers with transform instead of fighting
     the inline styles: 9px bands → 28px centered on the drawn line. */
  .single-hit.hline,
  .single-hit.hray {
    height: 28px;
    transform: translateY(-10px);
  }
  .single-hit.vline {
    width: 28px;
    transform: translateX(-10px);
  }
  /* Position levels/edges (selected-state resize affordances); inline
     `top`/`left`/`right` stay authoritative — widen and re-center. */
  .pos-level-hit {
    height: 26px;
    transform: translateY(-9px);
  }
  .pos-edge-hit {
    width: 20px;
  }
  /* Handles: keep the 8px visual anchor, grow only the invisible grab
     halo so the corner anchors never shift. */
  .resize-handle::before {
    inset: -9px;
  }
  .trend-handle {
    r: 9px;
  }
}
</style>
