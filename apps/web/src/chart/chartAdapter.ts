/**
 * Lightweight Charts adapter.
 *
 * Encapsulates all direct interaction with `lightweight-charts` so the Vue
 * layer never touches the charting library directly. This keeps the store
 * and components provider-agnostic and makes it trivial to swap the charting
 * engine later without rewriting app logic.
 */
import {
  createChart,
  type IChartApi,
  type ISeriesApi,
  type IPriceLine,
  type CandlestickData,
  type Time,
  type ISeriesPrimitive,
  type IPrimitivePaneView,
  type PrimitivePaneViewZOrder,
  ColorType,
  CrosshairMode,
  LineStyle,
  LineType,
  CandlestickSeries,
  LineSeries,
  HistogramSeries,
  AreaSeries,
  TickMarkType,
  TrackingModeExitMode,
} from "lightweight-charts";
import type { Candle } from "@traderkomak/shared";
import { instrumentPrecision } from "@traderkomak/shared";

/** Draws inside the chart pane, in CSS pixels, origin = pane top-left. */
export type OverlayPaintFn = (ctx: CanvasRenderingContext2D, width: number, height: number) => void;

export interface ChartAdapter {
  /** Exact right price-scale width, from the chart API. */
  priceScaleWidth(): number;
  /** Exact time-scale height, from the chart API. */
  timeScaleHeight(): number;
  /** Current bar spacing (CSS px between bar centers). */
  barSpacing(): number;
  setData(candles: Candle[]): void;
  /** Ascending UNIX seconds of EVERY bar the caller knows about for the
   *  current series — a superset of setData's array, which replay truncates
   *  at the cut. Projecting a time that sits in the hidden future (a drawing
   *  edge, a position box) needs the REAL bar spacing: uniform
   *  seconds-per-bar extrapolation ignores session gaps, so such an edge
   *  landed hundreds of bars off and snapped back once the gap was revealed. */
  setBarTimes(times: readonly number[]): void;
  /** Strict tail contract: true = pure tail update applied (last-bar
   *  correction or newer-bar append). false = diverged (mid-bar correction
   *  or out-of-order bucket) — untouched; caller must do a full setData
   *  commit, since non-tail series.update() calls re-index rows under the
   *  render loop and crash it ("Value is null"). */
  updateCandle(candle: Candle): boolean;
  fitContent(): void;
  /** Scroll so the newest candle sits at the right edge with the standard
   *  free margin — used by replay mode on start / play / exit. */
  focusLast(back?: number): void;
  /** Freeze / unfreeze the right price scale (replay mode keeps it fixed
   *  so stepping or playing never moves the chart). */
  setPriceAutoScale(on: boolean): void;
  /** Pin the right price scale to its CURRENT range while a panel/rail slide
   *  re-sizes the chart on every frame. Autoscale is derived from the visible
   *  bars, so any width change would re-fit it — but resizing a sidebar must
   *  not move the chart at all. The pin stays EXACTLY where it was for the
   *  whole slide and is released when the TIME view changes (pan, zoom, a new
   *  dataset), never because the pane changed width. No-op when the scale is
   *  already frozen (replay, manual scaling). */
  holdPriceScale(): void;
  /** End-of-slide check: keep the pinned range untouched (a width change must
   *  never move the price scale) and refresh the hold's anchors so the width
   *  change is not mistaken for a user zoom. */
  settlePriceScale(): void;
  /** Replay only: the price scale is frozen, so panning / zooming / lazy-loading
   *  into a different price regime left every candle outside the pinned range —
   *  the chart drew an empty grid (looked blank) until reload. Refit the range
   *  to the strictly visible bars, but ONLY when they no longer fit: stepping
   *  or a panel slide keeps the visible bars unchanged, so a frozen scale still
   *  never moves. */
  refitPriceToVisible(): void;
  /** True while the frozen scale shows a range the USER dragged on the price
   *  axis. That range wins over every automatic refit (and must not be thawed
   *  by a pan/zoom gesture) until replay ends or the visible candles leave it. */
  hasManualPriceScale(): boolean;
  /** Replay only: drag the frozen price scale by a vertical pixel delta
   *  (dragging the chart body up/down moves the chart in Y, like the price
   *  axis does). The moved range becomes the user's manual range. */
  panPriceByPixels(dy: number, paneHeight: number): void;
  /** Invert the price scale (TradingView Ctrl+I): high prices at the
   *  bottom. Price<->pixel conversion follows, so candles, indicators,
   *  drawings and every overlay stay attached. */
  setInvertScale(on: boolean): void;
  /** Show / hide the series' own last-value label on the price scale
   *  (replay mode hides it and shows the replay price tag instead). */
  setLastValueVisible(on: boolean): void;
  /** Disable chart pan/zoom while a drawing tool is active — without this,
   *  touch drawing pans the chart and the shape never lands. */
  setDrawingMode(on: boolean): void;
  resize(width: number, height: number): void;
  destroy(): void;
  setTheme(isDark: boolean): void;
  setInstrument(instrument: string): void;
  /** Restyle the candles (chart-settings panel). Pass theme defaults to reset. */
  setCandleColors(o: { up: string; down: string; borderUp: string; borderDown: string; wickUp: string; wickDown: string }): void;
  /** Moving-average overlays — one series per instance id ("ma-<n>"). */
  setMaData(id: string, points: { time: number; value: number }[]): void;
  updateMaLast(id: string, point: { time: number; value: number }): void;
  setMaStyle(id: string, color: string): void;
  setMaVisible(id: string, visible: boolean): void;
  removeMa(id: string): void;
  /** Removes every MA series not in `keep` (symbol switch / deletes). */
  pruneMas(keep: string[]): void;
  setRsiData(points: { time: number; value: number }[]): void;
  updateRsiLast(point: { time: number; value: number }): void;
  setRsiStyle(color: string): void;
  setRsiLevels(upper: number, lower: number, color: string): void;
  removeRsi(): void;
  rsiPaneHeight(): number;
  /** Pixel height of every pane, index-aligned (main pane = 0). */
  paneHeights(): number[];
  /** Axis text/border colors; null = follow the active theme. */
  setAxisColors(o: { text: string | null; border: string | null }): void;
  /** Crosshair line colors; null = follow the active theme. */
  setCrosshairColors(o: { vert: string | null; horz: string | null }): void;
  getLogicalRange(): { from: number; to: number } | null;
  setLogicalRange(range: { from: number; to: number } | null): void;
  getPriceY(price: number): number | null;
  /** Height of an axis price label, derived from the chart's font size. */
  getPriceLabelHeight(): number;
  /** Width of a price-axis label for the given text (chart font metrics). */
  getPriceLabelWidth(text: string): number;
  /** Converts a UNIX timestamp (seconds) to an x-pixel on the chart. */
  timeToX(time: number): number | null;
  /** Converts a logical bar index to an x-pixel (works in the margins too). */
  logicalToX(logical: number): number | null;
  /** Converts an x-pixel on the chart back to a UNIX timestamp (seconds). */
  xToTime(x: number): number | null;
  /** Converts an x-pixel to a logical (fractional) bar index — the inverse of
   *  logicalToX on the calibrated grid. Pixels are linear in logical index,
   *  NOT in time, so body-drags translate here to keep pixel size constant
   *  across session gaps. */
  xToLogical(x: number): number | null;
  /** Converts a UNIX timestamp (seconds) to a logical (fractional) bar index
   *  (gap-aware; exact inverse of logicalToTime inside the data). */
  timeToLogical(time: number): number | null;
  /** Converts a logical (fractional) bar index back to a UNIX timestamp
   *  (seconds), interpolating across session gaps. */
  logicalToTime(logical: number): number | null;
  /** Converts a y-pixel on the chart back to a price. */
  yToPrice(y: number): number | null;
  subscribeVisibleRange(cb: (range: { from: number; to: number } | null) => void): void;
  unsubscribeVisibleRange(cb: (range: { from: number; to: number } | null) => void): void;
  /** Fires whenever the series data changes (live ticks, corrections) —
   *  callers re-project price-anchored overlays (drawings) after this. */
  subscribeDataChanged(cb: () => void): void;
  unsubscribeDataChanged(cb: () => void): void;
  /** Show / hide the library's own crosshair (magnet mode replaces it with
   *  a snapping crosshair while a drawing tool is active). */
  setCrosshairVisible(on: boolean): void;
  /** Paints the chart-owned background layers (sessions, volume profile,
   *  pine boxes/lines/labels) on the chart's own canvas, below the candles. */
  setOverlayPainter(fn: OverlayPaintFn | null): void;
  /** Repaint the overlay now — call after new pixel geometry is projected. */
  requestOverlayPaint(): void;
  /** Paints the selection chrome (resize handles, position badges) ABOVE
   *  the candles, in the chart's own render pass. */
  setChromePainter(fn: OverlayPaintFn | null): void;
  /** Repaint the chrome now — call after a selection/handle geometry change. */
  requestChromePaint(): void;
  /** Paints price-axis badges (the candle countdown) on the axis widget's
   *  own top canvas — above the axis tick labels. */
  setAxisPainter(fn: OverlayPaintFn | null): void;
  /** Paints time-axis badges (the cursor's time tag) on the time axis's
   *  own top canvas. */
  setTimeAxisPainter(fn: OverlayPaintFn | null): void;
  /** Fires when an internal Lightweight-Charts call throws (render-loop
   *  corruption — e.g. the intermittent "Value is null"). The host rebuilds
   *  the chart in place instead of leaving a permanently blank canvas. */
  onChartCrash(cb: (err: unknown) => void): void;
  /** ── Pine Script user indicators ── */
  /** Creates (or replaces) one series for a plot channel. paneIndex 0 =
   *  overlay on price; higher = own sub-pane. */
  addPineSeries(id: string | number, opts: { paneIndex: number; style: "line" | "histogram" | "area" | "stepline"; color: string; lineWidth: number }): void;
  /** Full commit of a plot channel's points (per-point colors for histograms). */
  setPineData(id: string | number, data: Array<{ time: number; value?: number; color?: string }>): void;
  /** Tail update for live ticks — cheap; falls back internally when the
   *  tail contract breaks (caller then does a full setPineData). */
  updatePineLast(id: string | number, point: { time: number; value?: number; color?: string }): void;
  setPineColor(id: string | number, color: string): void;
  /** Eye toggle for a pine plot channel. */
  setPineVisible(id: string | number, on: boolean): void;
  removePine(id: string | number): void;
  /** Removes trailing empty panes beyond `keepPanes` (RSI + pine lifecycle). */
  trimPanes(keepPanes: number): void;
  /** True when the pane at `index` exists. */
  hasPane(index: number): boolean;
}

function toLW(c: Candle): CandlestickData<Time> {
  return {
    time: c.time as Time,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
  };
}

/**
 * Display-continuity: open := prevClose with high/low clamped so the body
 * still contains it (high/low/close keep their real values). Mirrors the
 * server's chainContinuity so LIVE candles and refreshed history render
 * identically — a transient open/close mismatch between consecutive streamed
 * candles (reconcile pacing, flat-guard divergences) never shows as a gap
 * between bodies, and a corrected candle re-chains its neighbour instantly
 * instead of after 2-3 more candles.
 */
function chainTo(prevClose: number, candle: Candle): Candle {
  const open = prevClose;
  return {
    ...candle,
    open,
    high: Math.max(candle.high, open),
    low: Math.min(candle.low, open),
  };
}

/** Empty bars of right margin so the future candle has space. */
const RIGHT_MARGIN_BARS = 15;

/** Thrown by updatePineLast when the tail contract breaks — the caller
 *  responds with a full setPineData commit. */
export class PineTailError extends Error {
  constructor() {
    super("pine tail contract broken");
    this.name = "PineTailError";
  }
}

/** css color with a new alpha multiplier (hex or rgba input). */
function withAlpha(css: string, alpha: number): string {
  const m = css.match(/rgba?\(([^)]+)\)/);
  if (m) {
    const parts = m[1]!.split(",").map((s) => Number.parseFloat(s.trim()));
    return `rgba(${parts[0] ?? 0},${parts[1] ?? 0},${parts[2] ?? 0},${alpha})`;
  }
  const hex = css.replace("#", "");
  if (hex.length === 6) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }
  return css;
}

function themeColors(isDark: boolean) {
  if (isDark) {
    // Colorful dark gradient: deep indigo → midnight blue with violet tint
    return {
      bg: "#0f172a",
      bgTop: "#1e1b4b",
      bgBottom: "#0f172a",
      text: "#d1d4dc",
      grid: "rgba(255,255,255,0.03)",
      border: "#2a2e6a",
    };
  }
  // Colorful light gradient: soft lavender → peach, not plain white
  return {
    bg: "#f8fafc",
    bgTop: "#e0e7ff",
    bgBottom: "#fef3f8",
    text: "#1e1b4b",
    grid: "rgba(99,102,241,0.04)",
    border: "#c7d2fe",
  };
}

export function createChartAdapter(container: HTMLElement): ChartAdapter {
  const isDarkInitial = document.documentElement.getAttribute("data-theme") !== "light";
  const colors = themeColors(isDarkInitial);
  let isDarkNow = isDarkInitial;
  /** True once destroyed — every call afterwards is a no-op (LWC answers
   *  calls on a destroyed chart with "Value is null"). */
  let dead = false;
  let crashCb: ((err: unknown) => void) | null = null;
  /** Price range pinned across a panel/rail slide. A width change must not
   *  re-fit the right price scale: autoscale is derived from the visible bars,
   *  so a narrower pane re-fits it (chunky vertical jumps) even though the
   *  user only resized a sidebar. While this is set the range is frozen — it
   *  still grows to cover new extremes (nothing may ever be clipped) and hands
   *  back to autoscale as soon as the TIME view changes (pan, zoom, a new
   *  dataset), never because the pane got wider or narrower. */
  let priceHold: { from: number; to: number } | null = null;
  /** `to` (right edge of the time view) when the hold was taken. A width
   *  change keeps it fixed; a different value means the view moved. */
  let priceHoldTo: number | null = null;
  /** Bar spacing (px per bar) when the hold was taken: a width change keeps
   *  it (fewer bars fit), a zoom changes it. */
  let priceHoldSpacing = 0;
  let holdEndQueued = false;
  /** Microtask of a pending replay price refit (see refitPriceToVisible). */
  let replayRefitQueued = false;
  /** Price range the frozen replay scale is expected to show — written by
   *  setPriceAutoScale / refitPriceToVisible. A different range means the
   *  USER dragged the price axis; their range must then win, or the per-tick
   *  refit snapped the scale back under their finger (the replay "shaking"). */
  let replayScaleAnchored: { from: number; to: number } | null = null;
  /** Range the user chose by dragging the price axis while replay is frozen.
   *  It outranks every automatic refit — including after a pan or zoom, which
   *  used to hand the scale back to autoscale and threw the user's Y position
   *  away. Released only when replay ends or the visible candles no longer
   *  intersect it (so panning into another price regime can't blank the pane). */
  let replayUserPriceRange: { from: number; to: number } | null = null;

  function samePriceRange(
    a: { from: number; to: number },
    b: { from: number; to: number }
  ): boolean {
    const span = Math.max(Math.abs(a.to - a.from), Math.abs(b.to - b.from), 1e-9);
    return Math.abs(a.from - b.from) <= span * 1e-6 && Math.abs(a.to - b.to) <= span * 1e-6;
  }

  function resetPriceHoldState(): void {
    priceHold = null;
    priceHoldTo = null;
    priceHoldSpacing = 0;
  }

  /** End the hold and hand the scale back to autoscale. Only meaningful when
   *  WE froze it — a replay/dragged scale never sets a hold, so it is left
   *  alone (and a replay freeze survives a setData). */
  function clearPriceHold(): void {
    const wasHolding = priceHold !== null;
    resetPriceHoldState();
    if (wasHolding && !dead) chart.priceScale("right").setAutoScale(true);
  }

  /** True when the on-screen price range was moved away from the pinned one
   *  without us doing it — i.e. the user scaled the price axis (or the app
   *  set a range) after a slide pinned it. Such a range belongs to the user:
   *  the hold must be dropped WITHOUT re-enabling autoscale. */
  function priceRangeMovedManually(): boolean {
    if (!priceHold || dead) return false;
    const r = chart.priceScale("right").getVisibleRange();
    if (!r) return false;
    const span = Math.max(Math.abs(priceHold.to - priceHold.from), 1e-9);
    return (
      Math.abs(r.from - priceHold.from) > span * 1e-6 ||
      Math.abs(r.to - priceHold.to) > span * 1e-6
    );
  }

  /** Deferred: the visible-range subscription fires inside LWC's own render. */
  function scheduleEndPriceHold(): void {
    if (holdEndQueued) return;
    holdEndQueued = true;
    queueMicrotask(() => {
      holdEndQueued = false;
      clearPriceHold();
    });
  }

  /** The price range LWC would fit at the current width: the low/high span of
   *  the strictly visible bars. scaleMargins are applied at paint, not to the
   *  range, so this matches getVisibleRange() exactly. */
  function restingPriceRange(): { from: number; to: number } | null {
    if (!lastData.length) return null;
    const lr = chart.timeScale().getVisibleLogicalRange();
    if (!lr) return null;
    const left = Math.max(0, Math.floor(lr.from));
    const right = Math.min(lastData.length - 1, Math.ceil(lr.to));
    if (right < left) return null;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = left; i <= right; i++) {
      const c = lastData[i];
      if (!c) continue;
      if (c.low < lo) lo = c.low;
      if (c.high > hi) hi = c.high;
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return null;
    return { from: lo, to: hi };
  }

  /** True when the frozen scale is showing a range the user dragged, and that
   *  range must therefore not be refitted. A fresh axis drag (the range left
   *  the one we set) is adopted here. A completely disjoint visible range is
   *  the one exception: refitting then keeps the pane from staying blank. */
  function manualPriceRangeActive(): boolean {
    if (dead) return false;
    const ps = chart.priceScale("right");
    if (ps.options().autoScale) return false;
    const cur = ps.getVisibleRange();
    if (!cur) return false;
    if (replayScaleAnchored && !samePriceRange(cur, replayScaleAnchored)) {
      // The range moved without us: the user scaled the price axis.
      replayUserPriceRange = { from: cur.from, to: cur.to };
    }
    replayScaleAnchored = { from: cur.from, to: cur.to };
    if (!replayUserPriceRange) return false;
    const rest = restingPriceRange();
    if (rest && (rest.to < cur.from || rest.from > cur.to)) {
      replayUserPriceRange = null; // nothing visible inside it → refit once
      return false;
    }
    return true;
  }

  /** While pinned, keep the LIVE candle's extremes visible — grow only, so a
   *  tick can never move the scale, but the newest extreme is never clipped.
   *  Only the live (last) bar is considered: after a panel close a pinned
   *  range may not include some OLDER bars revealed at the left edge, and
   *  growing for them would move the scale exactly like the slide used to.
   *  A pan/zoom releases the pin and autoscale fits everything again. */
  function growPriceHoldToVisibleData(): void {
    if (!priceHold || dead) return;
    if (priceRangeMovedManually()) {
      resetPriceHoldState();
      return;
    }
    const live = lastData[lastData.length - 1];
    if (!live) return;
    // Scrolled away from the live edge: its range is not on screen, so it
    // must not touch the visible scale.
    const lr = chart.timeScale().getVisibleLogicalRange();
    const liveIndex = lastData.length - 1;
    if (lr && (liveIndex < Math.floor(lr.from) - 1 || liveIndex > Math.ceil(lr.to) + 1)) return;
    if (live.low >= priceHold.from && live.high <= priceHold.to) return;
    priceHold = {
      from: Math.min(priceHold.from, live.low),
      to: Math.max(priceHold.to, live.high),
    };
    chart.priceScale("right").setVisibleRange(priceHold);
  }

  // ── Pine Script user indicator series ──
  interface PineSeriesEntry {
    series: ISeriesApi<"Line" | "Area" | "Histogram">;
    paneIndex: number;
    style: "line" | "histogram" | "area" | "stepline";
    color: string;
    lineWidth: number;
  }
  const pineSeries = new Map<string | number, PineSeriesEntry>();

  function applyPineOptions(e: PineSeriesEntry, color: string, lineWidth: number): void {
    e.color = color;
    e.lineWidth = lineWidth;
    if (e.style === "histogram") {
      e.series.applyOptions({ color, topColor: color, bottomColor: color } as never);
    } else if (e.style === "area") {
      e.series.applyOptions({ color, topColor: withAlpha(color, 0.28), bottomColor: withAlpha(color, 0.04), lineWidth } as never);
    } else {
      e.series.applyOptions({ color, lineWidth } as never);
    }
  }

  /** Main pane dominates; every sub-pane (RSI, pine) gets a compact share. */
  function rebalancePaneStretch(): void {
    const panes = chart.panes();
    panes.forEach((p, i) => p.setStretchFactor(i === 0 ? 4 : 1));
  }


  /* ── Visitor-local time formatting for the time scale + crosshair ────
   *  Lightweight-Charts renders raw timestamps in UTC by default; these
   *  formatters show every time in the VISITOR'S own clock/timezone. */
  const p2 = (n: number) => String(n).padStart(2, "0");
  const localTime = (t: number, withSeconds: boolean): string => {
    const d = new Date(t * 1000);
    const base = `${p2(d.getHours())}:${p2(d.getMinutes())}${withSeconds ? ":" + p2(d.getSeconds()) : ""}`;
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return base;
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${base}`;
  };
  const tickMarkFormatter = (time: Time, tickMarkType: TickMarkType): string => {
    const d = new Date(Number(time) * 1000);
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    switch (tickMarkType) {
      case TickMarkType.Year:
        return String(d.getFullYear());
      case TickMarkType.Month:
        return MONTHS[d.getMonth()]!;
      case TickMarkType.DayOfMonth:
        return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
      case TickMarkType.TimeWithSeconds:
        return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
      default:
        return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
    }
  };

  const chart: IChartApi = createChart(container, {
    localization: {
      timeFormatter: (time: Time) => localTime(Number(time), true),
    },
    layout: {
      // The pane gradient is painted in CSS (behind the canvas) so the
      // drawing layer can render between the background and the candles.
      background: { type: ColorType.Solid, color: "transparent" },
      textColor: colors.text,
      attributionLogo: false, // TradingView badge replaced by the TK badge below
    },
    grid: {
      vertLines: { visible: false },
      horzLines: { visible: false },
    },
    crosshair: {
      // Hidden: the app draws its own overlay crosshair (with the gap at the
      // cursor) — the native one is fully disabled, lines and axis labels
      // alike, so no second time tag can appear on the scales.
      mode: CrosshairMode.Hidden,
      vertLine: { color: "rgba(117, 134, 150, 0.75)", width: 2, style: LineStyle.Dashed, labelBackgroundColor: "#2962ff" },
      horzLine: { color: "rgba(117, 134, 150, 0.75)", width: 2, style: LineStyle.Dashed, labelBackgroundColor: "#2962ff" },
    },
    trackingMode: {
      // LWC's native long-press (240ms) starts crosshair "tracking mode",
      // which by default (OnNextTap) survives the release and STEALS the
      // next drag — the chart won't pan until a tap dismisses it. Since
      // the native crosshair is hidden anyway, tracking delivers nothing,
      // so exit it on every touch end; the touch-hold crosshair UX lives
      // in ChartPane (touchXhairHold gate on the overlay crosshair).
      exitMode: TrackingModeExitMode.OnTouchEnd,
    },
    rightPriceScale: {
      visible: true,
      borderColor: colors.border,
      scaleMargins: { top: 0.12, bottom: 0.12 },
      entireTextOnly: false,
      ticksVisible: true,
      borderVisible: true,
    },
    timeScale: {
      borderColor: colors.border,
      timeVisible: true,
      secondsVisible: true,
      tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) => tickMarkFormatter(time, tickMarkType),
      rightOffset: 15,
      barSpacing: 5,
      minBarSpacing: 0.1, // deep zoom-out — all 20000 bars fit on screen
      fixLeftEdge: false,
      fixRightEdge: false,
      // Never yank the viewport to the live edge on a new bar — the user's
      // scrolled position must survive candle closes.
      shiftVisibleRangeOnNewBar: false,
      // CRITICAL for smooth panel/rail slides: a width change must NOT
      // rescale the bars. With this off the library keeps the bar spacing and
      // anchors the right edge, so every candle stays on the same pixel while
      // the pane reveals/covers more bars at its left. That makes a resize a
      // pure "more or less of the same picture" operation: no candle drift,
      // no slice of the raster to smear, and a dropped frame is invisible.
      // (Locking the visible range instead would re-scale every bar on every
      // frame of the animation — the vibration this option used to cause.)
      lockVisibleTimeRangeOnResize: false,
    },
    handleScroll: {
      mouseWheel: true,
      pressedMouseMove: true,
      horzTouchDrag: true,
      // touch users scale the price by dragging inside the pane
      vertTouchDrag: true,
    },
    handleScale: {
      axisPressedMouseMove: true, // applies to mouse AND touch drags on the axes
      mouseWheel: true,
      pinch: true,
    },
  });

  /* ── TK brand badge (replaces the TradingView attribution logo) ────────
   *  Same artwork as the site favicon: white TK strokes on the brand
   *  blue→purple gradient — no white/black box. Pure decoration: it must
   *  never intercept clicks, drags or crosshair moves on the chart. */
  const gradId = `tk-badge-grad-${Math.random().toString(36).slice(2, 8)}`;
  const badge = document.createElement("div");
  badge.setAttribute("aria-hidden", "true");
  badge.style.cssText = [
    "position:absolute",
    "left:10px",
    `bottom:${(chart.timeScale().height() || 26) + 8}px`,
    "width:39px", /* 1.5x larger than the previous 26px badge */
    "height:39px",
    "border-radius:7px",
    "box-shadow:0 1px 4px rgba(0,0,0,0.35)",
    "pointer-events:none",
    "user-select:none",
    "z-index:10",
  ].join(";");
  badge.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="39" height="39">` +
    `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0" stop-color="#2962ff"/><stop offset="0.5" stop-color="#6a5cff"/><stop offset="1" stop-color="#8b5cf6"/>` +
    `</linearGradient></defs>` +
    `<rect width="64" height="64" rx="14" fill="url(#${gradId})"/>` +
    `<ellipse cx="32" cy="9" rx="30" ry="13" fill="#ffffff" opacity="0.1"/>` +
    `<g stroke="#ffffff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" fill="none">` +
    `<path d="M13 19h20"/><path d="M23 19v27"/>` +
    `<path d="M37 18v28"/><path d="M37 32l13-14"/><path d="M37 32l13 14"/>` +
    `</g></svg>`;
  // The badge anchors to the chart container — make sure it's a positioning
  // context (the host element may rely on the default `static`).
  if (getComputedStyle(container).position === "static") container.style.position = "relative";
  container.appendChild(badge);

  const series: ISeriesApi<"Candlestick"> = chart.addSeries(CandlestickSeries, {
    upColor: "#26a69a",
    downColor: "#ef5350",
    wickUpColor: "#26a69a",
    wickDownColor: "#ef5350",
    borderVisible: false,
    wickVisible: true,
    priceFormat: { type: "price", precision: 5, minMove: 0.00001 },
    priceLineVisible: true,
    lastValueVisible: true, // LWC's native blue price label at normal size
    priceLineWidth: 1,
    priceLineColor: "#2962ff",
  });

  /* ── Chart-owned background overlay ───────────────────────────────────
   *  Sessions, the volume profile and pine drawing objects are painted by
   *  the library itself: a series primitive at the "bottom" z-order (above
   *  the pane background, below the candles). The projection stays in
   *  ChartPane — it hands over already-projected CSS pixels — so these
   *  layers land in the chart's own render pass instead of a DOM layer that
   *  restyled hundreds of nodes on every frame. */
  let overlayPaint: OverlayPaintFn | null = null;
  let overlayRequest: (() => void) | null = null;
  const overlayRenderer = {
    draw: (target: unknown): void => {
      const paint = overlayPaint;
      if (!paint) return;
      const t = target as {
        useMediaCoordinateSpace: (
          cb: (scope: { context: CanvasRenderingContext2D; mediaSize: { width: number; height: number } }) => void,
        ) => void;
      };
      t.useMediaCoordinateSpace(({ context, mediaSize }) => {
        context.save();
        try {
          paint(context, mediaSize.width, mediaSize.height);
        } finally {
          context.restore();
        }
      });
    },
  };
  const overlayView: IPrimitivePaneView = {
    zOrder: (): PrimitivePaneViewZOrder => "bottom",
    renderer: () => (overlayPaint ? overlayRenderer : null),
  };
  const overlayViews: readonly IPrimitivePaneView[] = [overlayView];
  const overlayPrimitive: ISeriesPrimitive<Time> = {
    attached: (param) => {
      overlayRequest = param.requestUpdate;
    },
    detached: () => {
      overlayRequest = null;
    },
    paneViews: () => overlayViews,
  };
  series.attachPrimitive(overlayPrimitive);

  /* ── Chart-owned selection chrome ────────────────────────────────────
   *  Handles and position badges belong ABOVE the candles, so they ride a
   *  second primitive at the "normal" z-order: LWC appends normal-order
   *  primitive views to the series' own pane views (Series._internal_paneViews
   *  pushes them after the candles), so they paint in the same render pass,
   *  on the same canvas, over the series marks. "bottom" would sit under the
   *  candles and "top" is only drawn for the hovered series (and only with
   *  layout.hoveredSeriesOnTop), so "normal" is the layer that works. */
  let chromePaint: OverlayPaintFn | null = null;
  let chromeRequest: (() => void) | null = null;
  const chromeRenderer = {
    draw: (target: unknown): void => {
      const paint = chromePaint;
      if (!paint) return;
      const t = target as {
        useMediaCoordinateSpace: (
          cb: (scope: { context: CanvasRenderingContext2D; mediaSize: { width: number; height: number } }) => void,
        ) => void;
      };
      t.useMediaCoordinateSpace(({ context, mediaSize }) => {
        context.save();
        try {
          paint(context, mediaSize.width, mediaSize.height);
        } finally {
          context.restore();
        }
      });
    },
  };
  const chromeView: IPrimitivePaneView = {
    zOrder: (): PrimitivePaneViewZOrder => "normal",
    renderer: () => (chromePaint ? chromeRenderer : null),
  };
  const chromeViews: readonly IPrimitivePaneView[] = [chromeView];

  /* ── Price-axis badges (the candle countdown) ─────────────────────────
   *  The axis strip is a SEPARATE canvas from the pane: axis-attached pane
   *  views at the "top" z-order are painted on the axis widget's own top
   *  canvas, after its tick marks and labels — the one surface inside LWC
   *  where a badge can sit in the axis strip above everything the axis
   *  draws. Same primitive, same painter switch, so one requestUpdate
   *  refreshes both layers. Coordinates here are CSS pixels with the
   *  origin at the axis's top-left corner. */
  let axisPaint: OverlayPaintFn | null = null;
  let timeAxisPaint: OverlayPaintFn | null = null;
  /** One renderer shape for every painter: media-space canvas, CSS pixels. */
  const axisRendererFor = (getPaint: () => OverlayPaintFn | null) => ({
    draw: (target: unknown): void => {
      const paint = getPaint();
      if (!paint) return;
      const t = target as {
        useMediaCoordinateSpace: (
          cb: (scope: { context: CanvasRenderingContext2D; mediaSize: { width: number; height: number } }) => void,
        ) => void;
      };
      t.useMediaCoordinateSpace(({ context, mediaSize }) => {
        context.save();
        try {
          paint(context, mediaSize.width, mediaSize.height);
        } finally {
          context.restore();
        }
      });
    },
  });
  const axisRenderer = axisRendererFor(() => axisPaint);
  const axisView: IPrimitivePaneView = {
    zOrder: (): PrimitivePaneViewZOrder => "top",
    renderer: () => (axisPaint ? axisRenderer : null),
  };
  const axisViews: readonly IPrimitivePaneView[] = [axisView];

  /* The time axis is the third canvas: its own top canvas is painted after
   * the time labels, and its media width is the pane width. */
  const timeAxisRenderer = axisRendererFor(() => timeAxisPaint);
  const timeAxisView: IPrimitivePaneView = {
    zOrder: (): PrimitivePaneViewZOrder => "top",
    renderer: () => (timeAxisPaint ? timeAxisRenderer : null),
  };
  const timeAxisViews: readonly IPrimitivePaneView[] = [timeAxisView];

  const chromePrimitive: ISeriesPrimitive<Time> = {
    attached: (param) => {
      chromeRequest = param.requestUpdate;
    },
    detached: () => {
      chromeRequest = null;
    },
    paneViews: () => chromeViews,
    priceAxisPaneViews: () => axisViews,
    timeAxisPaneViews: () => timeAxisViews,
  };
  series.attachPrimitive(chromePrimitive);

  let lastData: Candle[] = [];
  /** Full known bar times for the active series (see setBarTimes). */
  let barTimes: readonly number[] = [];

  /* ── Moving-average overlays (pane 0 — glued to the price chart) ──────
   * Multiple instances: the registry is keyed by instance id ("ma-<n>"),
   * so a chart can carry several SMA/EMA lines at once. */
  const maSeries = new Map<string, ISeriesApi<"Line">>();

  function ensureMa(id: string, color: string): ISeriesApi<"Line"> {
    let series = maSeries.get(id);
    if (!series) {
      series = chart.addSeries(
        LineSeries,
        {
          color,
          lineWidth: 2,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          // The overlay must NEVER feed the price scale: the scale is
          // computed from the candles alone, so adding/removing/dragging
          // an MA can't shift the view (the "price scale jumps down" bug).
          autoscaleInfoProvider: () => null,
        },
        0 // overlay on the main chart — pans/zoom with the candles
      );
      maSeries.set(id, series);
    }
    return series;
  }

  /** Removes every MA series NOT in `keep` (symbol switch / instance delete). */
  function pruneMas(keep: string[]): void {
    const keepSet = new Set(keep);
    for (const [id, series] of [...maSeries]) {
      if (!keepSet.has(id)) {
        chart.removeSeries(series);
        maSeries.delete(id);
      }
    }
  }

  function setMaData(id: string, points: { time: number; value: number }[]): void {
    const series = maSeries.get(id);
    if (!series) return;
    // setData on a fresh series refits the price scale and resets the
    // visible range — the chart visibly "jumps down". Snapshot the user's
    // viewport and put it back exactly as it was.
    const range = chart.timeScale().getVisibleLogicalRange();
    series.setData(points as never);
    if (range) chart.timeScale().setVisibleLogicalRange(range);
  }

  function updateMaLast(id: string, point: { time: number; value: number }): void {
    const series = maSeries.get(id);
    if (series) series.update(point as never);
  }

  function setMaStyle(id: string, color: string): void {
    ensureMa(id, color).applyOptions({ color });
  }

  function setMaVisible(id: string, visible: boolean): void {
    const series = maSeries.get(id);
    if (series) series.applyOptions({ visible });
  }

  function removeMa(id: string): void {
    const series = maSeries.get(id);
    if (series) {
      chart.removeSeries(series);
      maSeries.delete(id);
    }
  }

  /* ── RSI sub-pane (pane index 1) ────────────────────────────────────── */
  let rsiSeries: ISeriesApi<"Line"> | null = null;
  let rsiLevelLines: IPriceLine[] = [];

  function ensureRsi(): ISeriesApi<"Line"> {
    if (!rsiSeries) {
      rsiSeries = chart.addSeries(
        LineSeries,
        {
          color: "#a78bfa",
          lineWidth: 2,
          priceLineVisible: false,
          lastValueVisible: true,
          priceFormat: { type: "price", precision: 2, minMove: 0.01 },
        },
        1 // second pane, under the main chart
      );
      // Main chart stays dominant; the RSI pane is the compact one.
      const panes = chart.panes();
      panes[0]?.setStretchFactor(4);
      panes[1]?.setStretchFactor(1);
    }
    return rsiSeries;
  }

  function setRsiData(points: { time: number; value: number }[]): void {
    ensureRsi().setData(points as never);
  }

  function updateRsiLast(point: { time: number; value: number }): void {
    ensureRsi().update(point as never);
  }

  function setRsiStyle(color: string): void {
    ensureRsi().applyOptions({ color });
  }

  function setRsiLevels(upper: number, lower: number, color: string): void {
    const series = ensureRsi();
    for (const line of rsiLevelLines) series.removePriceLine(line);
    rsiLevelLines = [
      series.createPriceLine({ price: upper, color, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: "" }),
      series.createPriceLine({ price: lower, color, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: "" }),
    ];
  }

  function removeRsi(): void {
    if (rsiSeries) {
      chart.removeSeries(rsiSeries);
      rsiSeries = null;
      rsiLevelLines = [];
    }
  }

  /** Height of the RSI pane (0 when it doesn't exist) — overlays anchor above it. */
  function rsiPaneHeight(): number {
    const panes = chart.panes();
    return panes.length > 1 ? panes[1]!.getHeight() : 0;
  }
  function paneHeights(): number[] {
    return chart.panes().map((p) => p.getHeight());
  }
  /** Flips true after the first non-empty dataset — enables view preservation. */
  let hadDataOnce = false;
  const rangeCbs = new Set<(range: { from: number; to: number } | null) => void>();
  const dataCbs = new Set<() => void>();
  const notifyDataChanged = () => {
    for (const cb of dataCbs) cb();
  };
  chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    const r = range as { from: number; to: number } | null;
    if (priceHold && r) {
      // A manual price-axis scale (the user dragged it) must be respected:
      // forget the hold, but leave autoscale OFF — the user chose that range.
      if (priceRangeMovedManually()) {
        resetPriceHoldState();
      } else if (priceHoldTo !== null) {
        // A width-only change keeps the right edge AND the bar spacing: the
        // pane just reveals/covers bars on the left. A moved right edge (pan /
        // programmatic) or a new bar spacing (zoom, even one anchored on the
        // right edge) means the view changed — the scale must autoscale again.
        const bs = chart.timeScale().options().barSpacing;
        const viewMoved =
          Math.abs(r.to - priceHoldTo) > 1e-6 ||
          (priceHoldSpacing > 0 && Math.abs(bs - priceHoldSpacing) > priceHoldSpacing * 1e-6);
        if (viewMoved) scheduleEndPriceHold();
      }
    }
    for (const cb of rangeCbs) cb(r);
  });

  /** Seconds per bar, inferred from the data grid (time-grid charts). */
  function barSeconds(): number {
    if (lastData.length >= 2) {
      const d = lastData[lastData.length - 1]!.time - lastData[lastData.length - 2]!.time;
      if (d > 0) return d;
    }
    return 5;
  }

  /**
   * Linear x↔bar-index grid, calibrated on two integer bars inside the
   * visible range where LWC's `logicalToCoordinate` is exact (and uniform).
   *
   * Conversions MUST happen in index space rather than raw time: the data has
   * weekend/session gaps, so time is not linear in x across the dataset.
   * LWC's own reverse conversion (`coordinateToLogical`/`coordinateToTime`) is
   * only reliable ON data bars — in the right margin / over the price axis it
   * returns indices hundreds of bars off, which used to corrupt drawings
   * resized past the last candle. Everything off the data range therefore
   * extrapolates along this grid instead.
   */
  function barGrid(): { xRef: number; iRef: number; pxPerBar: number; barSec: number } | null {
    const n = lastData.length;
    if (n < 2) return null;
    let range: { from: number; to: number } | null = null;
    try {
      range = chart.timeScale().getVisibleLogicalRange() as { from: number; to: number } | null;
    } catch {
      return null;
    }
    if (!range) return null;
    const iFrom = Math.ceil(range.from);
    const iTo = Math.floor(range.to);
    if (iTo - iFrom < 1) return null; // degenerate viewport
    let xFrom: number | null = null;
    let xTo: number | null = null;
    try {
      xFrom = chart.timeScale().logicalToCoordinate(iFrom as never);
      xTo = chart.timeScale().logicalToCoordinate(iTo as never);
    } catch {
      return null;
    }
    if (xFrom === null || xTo === null || xTo === xFrom) return null;
    const barSec = barSeconds();
    if (barSec <= 0) return null;
    return { xRef: xFrom, iRef: iFrom, pxPerBar: (xTo - xFrom) / (iTo - iFrom), barSec };
  }

  /** True when barTimes is a superset whose first n entries ARE the displayed
   *  bars: replay truncates the series at the cut, so the displayed data is a
   *  prefix of the full list and an index into one is an index into the other. */
  function barTimesAligned(): boolean {
    const n = lastData.length;
    if (n < 2 || barTimes.length < n) return false;
    return barTimes[0] === lastData[0]!.time && barTimes[n - 1] === lastData[n - 1]!.time;
  }

  /** Time → logical index over the FULL known bars (session gaps included).
   *  Only used for times outside the displayed data; null when the full list
   *  is missing or not a superset of what is on screen. */
  function fullTimeToLogical(time: number): number | null {
    if (!barTimesAligned()) return null;
    const n = barTimes.length;
    const barSec = barSeconds();
    const lastT = barTimes[n - 1]!;
    if (time >= lastT) return n - 1 + (time - lastT) / barSec;
    let lo = 0;
    let hi = n - 1;
    let i = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (barTimes[mid]! <= time) {
        i = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const t0 = barTimes[i]!;
    const t1 = i + 1 < n ? barTimes[i + 1]! : t0 + barSec;
    const frac = t1 > t0 ? (time - t0) / (t1 - t0) : 0;
    return i + frac;
  }

  /** Logical index → time over the FULL known bars (session gaps included),
   *  the inverse of fullTimeToLogical. */
  function fullIndexToTime(i: number): number | null {
    if (!barTimesAligned()) return null;
    const n = barTimes.length;
    const barSec = barSeconds();
    if (i >= n - 1) return barTimes[n - 1]! + (i - (n - 1)) * barSec;
    const lo = Math.floor(i);
    const hi = lo + 1;
    const frac = i - lo;
    const t0 = barTimes[lo]!;
    const t1 = barTimes[hi]!;
    const gap = t1 - t0;
    return gap > 0 ? t0 + frac * gap : t0 + frac * barSec;
  }

  /** Bar index → time: exact bar times inside the data, uniform seconds-per-bar
   *  extrapolation beyond either end (margins / over the axis / off-pane).
   *  FRACTIONAL indices interpolate between bars (not round): rounding
   *  quantized every drag delta to whole bars, so a slow left-drag jittered
   *  between two frozen positions until a full bar-width accumulated. */
  function indexToTime(i: number): number | null {
    const n = lastData.length;
    if (n === 0) return null;
    if (!Number.isFinite(i)) return null;
    const barSec = barSeconds();
    if (i >= n - 1) {
      // Past the displayed data (replay hides the future): follow the real
      // bars when the caller supplied them, so an index dragged into the
      // hidden region lands on a real bar time instead of drifting by every
      // session gap it crosses.
      const full = fullIndexToTime(i);
      return full !== null ? full : lastData[n - 1]!.time + (i - (n - 1)) * barSec;
    }
    if (i <= 0) return lastData[0]!.time + i * barSec;
    const lo = Math.floor(i);
    const hi = lo + 1;
    const frac = i - lo;
    const t0 = lastData[lo]!.time;
    const t1 = lastData[hi]!.time;
    // Interpolate by the REAL bar spacing so this is the exact inverse of
    // timeToX (which spreads an in-gap time across its full cell). The old
    // uniform barSec extrapolation DISAGREED with timeToX at session gaps
    // (weekends/overnight closes): crossing such a boundary made xToTime jump
    // by a whole gap, so a drag's dt = t - startT teleported the rectangle and
    // then snapped back — the "glitch, then it crosses" stutter. Matching both
    // directions keeps x<->time continuous and monotonic, so a dragged edge
    // tracks the cursor through the gap (the round-trip fidelity xToTime
    // promises). timeToX is unchanged, so saved drawings render as before.
    const gap = t1 - t0;
    if (gap <= 0) return t0 + frac * barSec; // guard non-increasing data
    return t0 + frac * gap;
  }

  /** Pixel → logical (fractional) index — the inverse of logicalToX on the
   *  same calibrated grid. Pixels are linear in logical index, NOT in time, so
   *  body-drags translate here (see the four on*DragStart handlers) to keep a
   *  drawing's pixel size constant as it crosses a session gap: a weekend or
   *  overnight close is ~1px wide in LWC but ~48h in time, so an equal *time*
   *  shift moved the two edges by unequal *pixels* and the shape visibly
   *  collapsed then sprang back. */
  function xToLogicalFn(x: number): number | null {
    const grid = barGrid();
    if (!grid) return null;
    const logical = grid.iRef + (x - grid.xRef) / grid.pxPerBar;
    return Number.isFinite(logical) ? logical : null;
  }

  /** Time → logical (fractional) index, the exact inverse of indexToTime:
   *  inside the data locate the surrounding bars and interpolate by their real
   *  spacing; beyond either end extrapolate with barSeconds. */
  function timeToLogicalFn(time: number): number | null {
    const n = lastData.length;
    if (n === 0) return null;
    if (!Number.isFinite(time)) return null;
    const barSec = barSeconds();
    const lastT = lastData[n - 1]!.time;
    const firstT = lastData[0]!.time;
    if (time >= lastT) return n - 1 + (time - lastT) / barSec;
    if (time <= firstT) return (time - firstT) / barSec;
    let lo = 0;
    let hi = n - 1;
    let i = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lastData[mid]!.time <= time) {
        i = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const t0 = lastData[i]!.time;
    const t1 = i + 1 < n ? lastData[i + 1]!.time : t0 + barSec;
    const frac = t1 > t0 ? (time - t0) / (t1 - t0) : 0;
    return i + frac;
  }

  const impl: ChartAdapter = {
    setBarTimes(times: readonly number[]): void {
      barTimes = times;
    },

    setData(candles: Candle[]): void {
      // A full dataset replacement (symbol / timeframe / resync / replay) is a
      // view change, not a resize: drop the pinned range so the scale can
      // refit. `clear` (not `end`) keeps replay's own freeze in place.
      clearPriceHold();
      // Capture the user's viewport BEFORE replacing data so it survives
      // candle closes, snapshots and lazy-loads.
      const prevRange = chart.timeScale().getVisibleLogicalRange() as
        | { from: number; to: number }
        | null;
      const prevLen = lastData.length;
      const prevFirstTime = lastData.length ? lastData[0]!.time : null;

      lastData = [...candles].sort((a, b) => a.time - b.time);
      // Display-continuity pass (see chainTo)
      for (let i = 1; i < lastData.length; i++) {
        lastData[i] = chainTo(lastData[i - 1]!.close, lastData[i]!);
      }
      if (lastData.length === 0) {
        series.setData([]);
        notifyDataChanged();
        return;
      }
      series.setData(lastData.map(toLW));

      if (hadDataOnce && prevRange && prevLen > 0) {
        // Logical indices only shift when bars were added/removed at the
        // FRONT (lazy-load preloads). Appends at the END (candle closes,
        // snapshot catch-up) do NOT move existing indices — correcting by
        // the length delta there dragged the viewport toward the live edge
        // on every snapshot that landed at a candle close.
        const newFirstTime = lastData[0]!.time;
        let indexShift = 0;
        if (prevFirstTime !== null && newFirstTime !== prevFirstTime) {
          const barSec =
            lastData.length >= 2
              ? lastData[lastData.length - 1]!.time - lastData[lastData.length - 2]!.time
              : 60;
          if (barSec > 0) {
            indexShift = Math.round((prevFirstTime - newFirstTime) / barSec);
          }
        }
        if (indexShift !== 0) {
          chart.timeScale().setVisibleLogicalRange({
            from: prevRange.from + indexShift,
            to: prevRange.to + indexShift,
          });
        }
      } else {
        // Fresh mount / symbol / timeframe switch: reset price auto-scale
        // (vertical drags disable it and would freeze the OLD symbol's
        // price range) and open at the SAME default zoom on every timeframe:
        // the last ~150 bars plus the standard right margin. A freshly
        // (re)populating 1s buffer simply grows into the window.
        chart.priceScale("right").applyOptions({ autoScale: true });
        replayScaleAnchored = null;
        replayUserPriceRange = null;
        chart.timeScale().setVisibleLogicalRange({
          from: lastData.length - 150,
          to: lastData.length + RIGHT_MARGIN_BARS,
        });
      }
      hadDataOnce = true;
      notifyDataChanged();
    },

    updateCandle(candle: Candle): boolean {
      const idx = lastData.findIndex((c) => c.time === candle.time);
      if (idx >= 0) {
        if (idx !== lastData.length - 1) {
          // A correction to a NON-last bar can't go through series.update()
          // (it would need a second update on an OLDER bar — LWC throws
          // "Cannot update oldest data"); full commit instead.
          return false;
        }
        // Update in place, re-chained to the predecessor (the server's
        // reconcile may correct the live candle after the fact).
        lastData[idx] = chainTo(idx > 0 ? lastData[idx - 1]!.close : candle.open, candle);
        series.update(toLW(lastData[idx]));
      } else {
        const last = lastData[lastData.length - 1];
        if (last && candle.time <= last.time) {
          // Out-of-order bucket — inserting it mid-grid would re-index
          // timescale rows under the render loop; full commit instead.
          return false;
        }
        // New bucket — append at the tail WITHOUT touching the viewport.
        // The chart must never move on its own: if the user is at the live
        // edge they can pan right to reveal new bars; if scrolled away,
        // nothing shifts.
        const chained = chainTo(last ? last.close : candle.open, candle);
        lastData.push(chained);
        series.update(toLW(chained));
      }
      // Cap in sync with the market store's HISTORY_COUNT (20000) — a stale
      // smaller cap made focusLast teleport the viewport to old bars.
      if (lastData.length > 20000) lastData = lastData.slice(-20000);
      // A pinned (post-slide) price scale must still show the live extremes —
      // grow it only as far as needed, never shrink it, so a tick can never
      // move the scale but nothing is ever clipped at the pane edge.
      growPriceHoldToVisibleData();
      notifyDataChanged();
      return true;
    },

    fitContent(): void {
      chart.timeScale().fitContent();
    },

    focusLast(back = 150): void {
      if (!lastData.length) return;
      const last = lastData.length - 1;
      chart.timeScale().setVisibleLogicalRange({
        from: last - (back - 1),
        to: last + RIGHT_MARGIN_BARS,
      });
    },

    setPriceAutoScale(on: boolean): void {
      // An explicit freeze/unfreeze supersedes a slide hold (replay toggles,
      // symbol changes) — the hold must never outlive it.
      clearPriceHold();
      const ps = chart.priceScale("right");
      ps.applyOptions({ autoScale: on });
      // Freezing adopts the range that is on screen as the baseline; any
      // later deviation is a manual axis drag. Unfreezing hands the scale
      // back to autoscale, so neither a baseline nor a user range applies.
      // A fresh freeze (replay start, timeframe switch) also drops any range
      // the user had chosen: the series under it is a different one now.
      replayScaleAnchored = on ? null : (ps.getVisibleRange() ?? null);
      replayUserPriceRange = null;
    },

    hasManualPriceScale(): boolean {
      return replayUserPriceRange !== null;
    },

    panPriceByPixels(dy: number, paneHeight: number): void {
      if (dead || !Number.isFinite(dy) || dy === 0 || !(paneHeight > 0)) return;
      const ps = chart.priceScale("right");
      const cur = ps.getVisibleRange();
      if (!cur) return;
      // Dragging the chart DOWN reveals HIGHER prices (the content follows
      // the pointer), so the range moves up by that many pixels' worth.
      const shift = (dy / paneHeight) * (cur.to - cur.from);
      const next = { from: cur.from + shift, to: cur.to + shift };
      if (ps.options().autoScale) ps.applyOptions({ autoScale: false });
      ps.setVisibleRange(next);
      replayScaleAnchored = next;
      replayUserPriceRange = next;
    },

    holdPriceScale(): void {
      if (dead) return;
      const ps = chart.priceScale("right");
      if (priceHold) {
        // The user scaled the price axis since the last slide — that range is
        // theirs; don't overwrite it with the stale pinned one.
        if (priceRangeMovedManually()) resetPriceHoldState();
        return;
      }
      // Respect a scale that is already frozen (replay, the user dragging it,
      // a symbol switch): nothing to hold.
      if (!ps.options().autoScale) return;
      const r = ps.getVisibleRange();
      if (!r) return; // no data yet
      const lr = chart.timeScale().getVisibleLogicalRange();
      clearPriceHold();
      priceHold = { from: r.from, to: r.to };
      priceHoldTo = lr ? lr.to : null;
      priceHoldSpacing = chart.timeScale().options().barSpacing;
      // Disabling autoscale keeps the current range, but pin it explicitly so
      // the very next width change cannot re-fit it by a single tick.
      ps.setAutoScale(false);
      ps.setVisibleRange(priceHold);
    },

    settlePriceScale(): void {
      if (dead || !priceHold) return;
      // The user scaled the axis mid-slide: keep their range, drop our pin.
      if (priceRangeMovedManually()) {
        resetPriceHoldState();
        return;
      }
      // The pinned range stays EXACTLY as it was. A panel/rail slide only
      // changes how much of the chart is visible, never the price scale: the
      // first close used to grow the range once (and glide to it) so the newly
      // revealed older bars fit, which read as the chart "rescaling" after the
      // panel had already finished sliding. Keep the scale frozen instead —
      // older bars at the far-left edge may sit outside it until the next
      // pan/zoom, which hands the scale back to autoscale and refits normally.
      // Refresh the hold anchors so the width-only change is not mistaken for
      // a user zoom (bar spacing is constant across a slide).
      const lr = chart.timeScale().getVisibleLogicalRange();
      priceHoldTo = lr ? lr.to : priceHoldTo;
      priceHoldSpacing = chart.timeScale().options().barSpacing;
    },

    refitPriceToVisible(): void {
      if (dead || replayRefitQueued) return;
      const ps = chart.priceScale("right");
      // The user dragged the price axis after we froze it: that range is
      // theirs. It survives ticks, pans AND zooms — snapping Y back to the
      // auto-fit range on the next gesture made the chart feel locked
      // vertically in replay. Only a view with no candle inside it refits.
      if (manualPriceRangeActive()) return;
      // The visible-range subscription fires inside LWC's own render pass, so
      // a scale change must land after it (same reason scheduleEndPriceHold
      // defers). Coalesces the many pan/zoom/data notifications per frame.
      replayRefitQueued = true;
      queueMicrotask(() => {
        replayRefitQueued = false;
        if (dead) return;
        // Re-check inside the microtask: a drag may have started meanwhile.
        if (manualPriceRangeActive()) return;
        const cur = ps.getVisibleRange();
        const rest = restingPriceRange();
        if (!rest) return;
        if (cur) {
          const pad = Math.max(Math.abs(cur.to - cur.from), 1e-9) * 0.02;
          if (rest.from >= cur.from - pad && rest.to <= cur.to + pad) return;
        }
        ps.setVisibleRange(rest);
        replayScaleAnchored = rest;
        replayUserPriceRange = null;
      });
    },

    setInvertScale(on: boolean): void {
      chart.priceScale("right").applyOptions({ invertScale: on });
    },

    setCandleColors(o: { up: string; down: string; borderUp: string; borderDown: string; wickUp: string; wickDown: string }): void {
      series.applyOptions({
        upColor: o.up,
        downColor: o.down,
        borderUpColor: o.borderUp,
        borderDownColor: o.borderDown,
        wickUpColor: o.wickUp,
        wickDownColor: o.wickDown,
      });
    },

    setMaData,
    updateMaLast,
    setMaStyle,
    setMaVisible,
    removeMa,
    pruneMas,
    setRsiData,
    updateRsiLast,
    setRsiStyle,
    setRsiLevels,
    removeRsi,
    rsiPaneHeight,

    setLastValueVisible(on: boolean): void {
      series.applyOptions({ lastValueVisible: on });
    },

    setDrawingMode(on: boolean): void {
      chart.applyOptions({
        handleScroll: {
          pressedMouseMove: !on,
          horzTouchDrag: !on,
          vertTouchDrag: !on,
          mouseWheel: !on,
        },
        handleScale: {
          axisPressedMouseMove: !on,
          mouseWheel: true, // unchanged for desktop — wheel zoom worked in drawing mode
          pinch: !on,
        },
      });
    },

    setCrosshairVisible(on: boolean): void {
      chart.applyOptions({
        crosshair: {
          vertLine: { visible: on },
          horzLine: { visible: on },
        },
      });
    },

    setOverlayPainter(fn: OverlayPaintFn | null): void {
      if (dead) return;
      overlayPaint = fn;
      overlayRequest?.();
    },

    requestOverlayPaint(): void {
      if (dead) return;
      overlayRequest?.();
    },

    setChromePainter(fn: OverlayPaintFn | null): void {
      if (dead) return;
      chromePaint = fn;
      chromeRequest?.();
    },

    setAxisPainter(fn: OverlayPaintFn | null): void {
      if (dead) return;
      axisPaint = fn;
      chromeRequest?.();
    },

    setTimeAxisPainter(fn: OverlayPaintFn | null): void {
      if (dead) return;
      timeAxisPaint = fn;
      chromeRequest?.();
    },

    requestChromePaint(): void {
      if (dead) return;
      chromeRequest?.();
    },

    resize(width: number, height: number): void {
      // forceRepaint is the whole trick: without it the canvases get their new
      // CSS box synchronously but their bitmaps are only re-painted on the
      // library's NEXT animation frame — so the browser would stretch the
      // previous bitmap into the new box for one frame. During a panel/rail
      // slide that one-frame stretch is exactly the "vibrating / cloned
      // candles" artefact. `true` finishes the resize (and its paint) in this
      // very frame, so the chart's edge lands together with the panel's.
      chart.resize(width, height, true);
    },

    setTheme(isDark: boolean): void {
      isDarkNow = isDark;
      const c = themeColors(isDark);
      chart.applyOptions({
        layout: {
          background: { type: ColorType.Solid, color: "transparent" },
          textColor: c.text,
          panes: {
            enableResize: true,
            separatorColor: c.border,
            separatorHoverColor: "rgba(120, 144, 156, 0.35)",
          },
        },
        grid: { vertLines: { visible: false }, horzLines: { visible: false } },
        rightPriceScale: { borderColor: c.border },
        timeScale: { borderColor: c.border },
        crosshair: {
          vertLine: { color: "#758696", labelBackgroundColor: "#2962ff" },
          horzLine: { color: "#758696", labelBackgroundColor: "#2962ff" },
        },
      });
    },

    setAxisColors(o: { text: string | null; border: string | null }): void {
      const c = themeColors(isDarkNow);
      chart.applyOptions({
        layout: { textColor: o.text ?? c.text },
        rightPriceScale: { borderColor: o.border ?? c.border },
        timeScale: { borderColor: o.border ?? c.border },
      });
    },

    setCrosshairColors(o: { vert: string | null; horz: string | null }): void {
      chart.applyOptions({
        crosshair: {
          vertLine: { color: o.vert ?? "rgba(117, 134, 150, 0.75)" },
          horzLine: { color: o.horz ?? "rgba(117, 134, 150, 0.75)" },
        },
      });
    },
    priceScaleWidth(): number {
      return chart.priceScale("right").width();
    },

    timeScaleHeight(): number {
      return chart.timeScale().height();
    },

    barSpacing(): number {
      return chart.timeScale().options().barSpacing;
    },

    setInstrument(instrument: string): void {
      const prec = instrumentPrecision(instrument);
      // Smallest displayable increment always matches the precision
      const minMove = Math.pow(10, -prec);
      series.applyOptions({
        priceFormat: { type: "price", precision: prec, minMove },
      });
      // New symbol → always re-fit the price axis to ITS range
      chart.priceScale("right").applyOptions({ autoScale: true });
    },
    getLogicalRange(): { from: number; to: number } | null {
      return chart.timeScale().getVisibleLogicalRange() as { from: number; to: number } | null;
    },
    setLogicalRange(range: { from: number; to: number } | null): void {
      if (!range) return;
      // The rightOffset OPTION would otherwise re-assert itself and snap the
      // viewport back (visible as a 1-bar drift on replay backward steps) —
      // keep it in sync with the requested range.
      chart.timeScale().applyOptions({
        rightOffset: Math.max(0, range.to - (lastData.length - 1)),
      });
      chart.timeScale().setVisibleLogicalRange(range);
    },
    getPriceY(price: number): number | null {
      try {
        const y = series.priceToCoordinate(price as never);
        return typeof y === "number" && Number.isFinite(y) ? y : null;
      } catch {
        return null;
      }
    },
    getPriceLabelHeight(): number {
      // Lightweight Charts sizes axis labels from layout.fontSize
      // (~1.55× tall incl. padding). Read it instead of hardcoding.
      const opts = chart.options() as { layout?: { fontSize?: number } };
      const fs = opts.layout?.fontSize ?? 12;
      return Math.max(16, Math.round(fs * 1.55));
    },
    /** Width of a price-axis label for the given text, measured with the
     *  chart's own font — used to size the countdown tag so it centers
     *  under the native live-price label. */
    getPriceLabelWidth(text: string): number {
      const opts = chart.options() as { layout?: { fontSize?: number; fontFamily?: string } };
      const fs = opts.layout?.fontSize ?? 12;
      const fam = opts.layout?.fontFamily ?? "Trebuchet MS";
      const ctx = document.createElement("canvas").getContext("2d");
      if (!ctx) return 0;
      ctx.font = `${fs}px ${fam}, sans-serif`;
      return Math.ceil(ctx.measureText(text).width);
    },
    timeToX(time: number): number | null {
      // In-gap / sub-bar fractional times are the exact inverse of what the
      // drag path (xToTime → indexToTime) produces, so they MUST render back
      // through the SAME continuous bar-grid math. LWC's native
      // timeToCoordinate instead CLAMPS an in-gap time to the nearest bar
      // edge — discontinuous with the drag — which froze a dragged drawing's
      // edge at a session boundary (weekend / overnight open like Sydney
      // 01:30) while the cursor kept moving, then snapped once clear (the
      // "wall, then jump"). Detect those first (cheap binary search, no grid
      // needed) and project them continuously; times exactly ON a bar keep
      // LWC's native result so existing drawings render byte-identically.
      const nIn = lastData.length;
      if (nIn >= 2) {
        const firstT = lastData[0]!.time;
        const lastT = lastData[nIn - 1]!.time;
        if (time > firstT && time < lastT) {
          let lo = 0;
          let hi = nIn - 1;
          let i = 0;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (lastData[mid]!.time <= time) {
              i = mid;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          // Project EVERY in-range time (on-bar AND in-gap) through the SAME
          // continuous bar-grid math the drag path (xToLogical / timeToLogical)
          // uses, so render is the EXACT inverse of the drag. The old code kept
          // LWC's native result for times exactly ON a bar and used the grid
          // only for in-gap times — but native and the grid disagree by a
          // sub-pixel offset at some bars, so when a dragged edge crossed from
          // in-gap (grid) onto a bar (native) its rendered x jumped by that
          // offset. With one edge on-bar (native) and the other in-gap (grid)
          // straddling a session gap, the rectangle's width momentarily shrank
          // then sprang back as it cleared the gap ("smaller, then normal").
          // Routing on-bar times through the grid too (frac=0 → exact bar
          // logical → same pixel within <1px) removes that discontinuity; saved
          // drawings stay put (sub-pixel, imperceptible).
          const gridIn = barGrid();
          if (gridIn) {
            const t0 = lastData[i]!.time;
            const t1 = i + 1 < nIn ? lastData[i + 1]!.time : t0 + gridIn.barSec;
            const frac = t1 > t0 ? (time - t0) / (t1 - t0) : 0;
            const logical = i + frac;
            return gridIn.xRef + (logical - gridIn.iRef) * gridIn.pxPerBar;
          }
        }
      }
      // Out-of-range times (a drawing dragged past the first/last loaded
      // candle — e.g. across the previous day's open where the data begins)
      // MUST NOT go through LWC's native timeToCoordinate: it CLAMPS them to
      // the boundary bar's coordinate, so the dragged edge froze there while
      // the other edge kept moving (the rectangle narrowed from one side),
      // then jumped once older candles lazily widened the range. Extrapolate
      // along the calibrated bar grid instead — the exact inverse of the
      // drag's index-space math — so the edge keeps tracking the cursor past
      // the data edge. The in-range branch above already returned for times
      // inside the data, so reaching here means out-of-range (or nIn<2).
      const grid = barGrid();
      if (grid) {
        const n = lastData.length;
        const lastT = lastData[n - 1]!.time;
        const firstT = lastData[0]!.time;
        // A time past the displayed data is the hidden future in replay mode.
        // Map it over the FULL bar times (real spacing, gaps included) when the
        // caller supplied them: uniform barSeconds extrapolation counted a
        // weekend as ~200 extra bars, so a drawing edge anchored across one
        // rendered hundreds of pixels off and snapped back once playback
        // revealed the gap (the "drawings move and shrink, then normal" bug).
        const logicalFull = time > lastT ? fullTimeToLogical(time) : null;
        let logical: number;
        if (logicalFull !== null) {
          logical = logicalFull;
        } else if (time >= lastT) {
          logical = n - 1 + (time - lastT) / grid.barSec;
        } else if (time <= firstT) {
          logical = (time - firstT) / grid.barSec;
        } else {
          let lo = 0;
          let hi = n - 1;
          let i = 0;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (lastData[mid]!.time <= time) {
              i = mid;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          const t0 = lastData[i]!.time;
          const t1 = i + 1 < n ? lastData[i + 1]!.time : t0 + grid.barSec;
          const frac = t1 > t0 ? (time - t0) / (t1 - t0) : 0;
          logical = i + frac;
        }
        return grid.xRef + (logical - grid.iRef) * grid.pxPerBar;
      }
      // No calibrated grid (fewer than 2 bars / degenerate viewport): best-effort
      // native, then give up. Never reached while real data is loaded.
      try {
        const x = chart.timeScale().timeToCoordinate(time as never);
        if (typeof x === "number" && Number.isFinite(x)) return x;
      } catch {
        /* ignore */
      }
      return null;
    },
    logicalToX(logical: number): number | null {
      try {
        const x = chart.timeScale().logicalToCoordinate(logical as never);
        return typeof x === "number" && Number.isFinite(x) ? x : null;
      } catch {
        return null;
      }
    },
    xToTime(x: number): number | null {
      // Pure bar-grid conversion: in the margins / over the price axis LWC's
      // coordinateToTime returns null (or worse, off-by-hundreds-of-bars
      // indices), so always convert via the calibrated index grid. The result
      // is always an exact bar time (grid-aligned), so timeToX renders it
      // exactly — full round-trip fidelity for drawing handles.
      const grid = barGrid();
      if (!grid) return null;
      const logical = grid.iRef + (x - grid.xRef) / grid.pxPerBar;
      if (!Number.isFinite(logical)) return null;
      return indexToTime(logical);
    },
    xToLogical: xToLogicalFn,
    timeToLogical: timeToLogicalFn,
    logicalToTime: indexToTime,
    yToPrice(y: number): number | null {
      try {
        const p = series.coordinateToPrice(y as never);
        return typeof p === "number" && Number.isFinite(p) ? p : null;
      } catch {
        return null;
      }
    },
    subscribeVisibleRange(cb: (range: { from: number; to: number } | null) => void): void {
      rangeCbs.add(cb);
    },
    unsubscribeVisibleRange(cb: (range: { from: number; to: number } | null) => void): void {
      rangeCbs.delete(cb);
    },

    subscribeDataChanged(cb: () => void): void {
      dataCbs.add(cb);
    },
    unsubscribeDataChanged(cb: () => void): void {
      dataCbs.delete(cb);
    },

    destroy(): void {
      dead = true;
      clearPriceHold();
      try {
        badge.remove(); // detach the TK badge — chart.remove() wipes its own DOM only
      } catch {
        // never let badge cleanup break chart teardown
      }
      try {
        chart.remove();
      } catch (err) {
        // A corrupted chart's teardown can itself throw — report and move on
        try {
          crashCb?.(err);
        } catch {
          // never let the reporter break the call site
        }
      }
    },

    onChartCrash(cb: (err: unknown) => void): void {
      crashCb = cb;
    },

    // ── Pine Script user indicators ──────────────────────────────────────

    addPineSeries(
      id: string | number,
      opts: { paneIndex: number; style: "line" | "histogram" | "area" | "stepline"; color: string; lineWidth: number }
    ): void {
      const existing = pineSeries.get(id);
      if (existing) {
        // Same pane + style → restyle in place; otherwise recreate.
        if (existing.paneIndex === opts.paneIndex && existing.style === opts.style) {
          applyPineOptions(existing, opts.color, opts.lineWidth);
          return;
        }
        this.removePine(id);
      }
      while (chart.panes().length <= opts.paneIndex) chart.addPane();
      const common = {
        priceLineVisible: false,
        lastValueVisible: true,
        crosshairMarkerVisible: opts.style !== "histogram",
      };
      let s: ISeriesApi<"Line" | "Area" | "Histogram">;
      if (opts.style === "histogram") {
        s = chart.addSeries(
          HistogramSeries,
          {
            ...common,
            color: opts.color,
            topColor: opts.color,
            bottomColor: opts.color,
            priceLineVisible: false,
          } as never,
          opts.paneIndex
        );
      } else if (opts.style === "area") {
        s = chart.addSeries(
          AreaSeries,
          { ...common, color: opts.color, topColor: withAlpha(opts.color, 0.28), bottomColor: withAlpha(opts.color, 0.04), lineWidth: opts.lineWidth } as never,
          opts.paneIndex
        );
      } else {
        s = chart.addSeries(
          LineSeries,
          {
            ...common,
            color: opts.color,
            lineWidth: opts.lineWidth,
            lineType: opts.style === "stepline" ? LineType.WithSteps : LineType.Simple,
          } as never,
          opts.paneIndex
        );
      }
      pineSeries.set(id, { series: s, paneIndex: opts.paneIndex, style: opts.style, color: opts.color, lineWidth: opts.lineWidth });
      rebalancePaneStretch();
    },

    setPineData(id: string | number, data: Array<{ time: number; value?: number; color?: string }>): void {
      const e = pineSeries.get(id);
      if (!e) return;
      // { time } without value = whitespace data → breaks the drawn line
      e.series.setData(
        data.map((d) =>
          d.value === undefined || !Number.isFinite(d.value)
            ? { time: d.time as Time }
            : { time: d.time as Time, value: d.value, ...(d.color ? { color: d.color } : {}) }
        ) as never
      );
    },

    updatePineLast(id: string | number, point: { time: number; value?: number; color?: string }): void {
      const e = pineSeries.get(id);
      if (!e) return;
      try {
        e.series.update(
          (point.value === undefined || !Number.isFinite(point.value)
            ? { time: point.time as Time }
            : { time: point.time as Time, value: point.value, ...(point.color ? { color: point.color } : {}) }) as never
        );
      } catch {
        // Tail contract broke (out-of-order / older correction) — the caller
        // follows up with a full setPineData commit.
        throw new PineTailError();
      }
    },

    setPineColor(id: string | number, color: string): void {
      const e = pineSeries.get(id);
      if (!e) return;
      applyPineOptions(e, color, e.lineWidth);
    },

    setPineVisible(id: string | number, on: boolean): void {
      const e = pineSeries.get(id);
      if (!e) return;
      e.series.applyOptions({ visible: on } as never);
    },

    removePine(id: string | number): void {
      const e = pineSeries.get(id);
      if (!e) return;
      chart.removeSeries(e.series);
      pineSeries.delete(id);
    },

    trimPanes(keepPanes: number): void {
      while (chart.panes().length > Math.max(1, keepPanes)) {
        const idx = chart.panes().length - 1;
        try {
          chart.removePane(idx);
        } catch {
          break; // pane still owns a series — never fight the library
        }
      }
      rebalancePaneStretch();
    },

    hasPane(index: number): boolean {
      return chart.panes().length > index;
    },

    paneHeights(): number[] {
      return paneHeights();
    },
  };

  // Post-destroy calls (deferred commits / rAF flushes racing unmount) hit a
  // chart whose internal state is gone — LWC answers with "Value is null"
  // and its render loop stays dead. No-op every call once destroyed, and
  // report LIVE-chart internal throws to the host so it can rebuild.
  const wrapped = {} as Record<string, unknown>;
  for (const [key, value] of Object.entries(impl)) {
    if (typeof value !== "function") {
      wrapped[key] = value;
      continue;
    }
    const fn = value as (...args: unknown[]) => unknown;
    wrapped[key] = (...args: unknown[]) => {
      if (dead) return undefined;
      try {
        return fn(...args);
      } catch (err) {
        if (dead) return undefined;
        try {
          crashCb?.(err);
        } catch {
          // never let the reporter break the call site
        }
        throw err;
      }
    };
  }
  return wrapped as unknown as ChartAdapter;
}
