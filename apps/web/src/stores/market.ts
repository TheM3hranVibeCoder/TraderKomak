/**
 * TraderKomak market store (Pinia).
 *
 * Holds the current symbol/timeframe, historical candles, live candle state,
 * connection status and error. The chart adapter reads from this store.
 * Orchestrates the data flow:
 *   fetch history → set chart data → subscribe WS → handle live updates
 */
import { defineStore } from "pinia";
import { ref, computed, watch } from "vue";
import type { Candle, Timeframe } from "@traderkomak/shared";
import {
  DEFAULT_INSTRUMENT,
  DEFAULT_TIMEFRAME,
  isInstrument,
  isTimeframe,
  normalizeInstrument,
  TIMEFRAME_SECONDS,
  providerOf,
} from "@traderkomak/shared";
import { fetchCandles } from "@/services/api";
import { useReplayStore } from "@/stores/replay";
import { MarketWsClient, type WsHandlers, type WsStatus } from "@/services/wsClient";
import {
  BinanceDirectStream,
} from "@/services/binanceDirect";
import { OandaDirectStream, oandaProxyConfigured } from "@/services/oandaDirect";
import { proxyRelayParked } from "@/services/proxyBudget";
import { oandaPoolState } from "@/services/oandaAccounts";
import { CtraderDirectStream, ctraderDirectConfigured } from "@/services/ctraderDirect";

// Progressive history: paint a screenful fast (~1 fetch to OANDA), then
// lazy-load older candles in batches as the user scrolls back. Loading the
// full 20k-bar history up front was the slow part of every TF/symbol switch.
const HISTORY_COUNT = 1500;
const LAZY_BATCH = 1000;
/** Hard cap for the in-memory series (initial window + lazy-loaded history). */
const MAX_SERIES = 20000;

/** Local cache of lazy-loaded history, per symbol+timeframe, so scrolling
 *  back through old candles doesn't re-download them on every visit. */
const cacheKey = (inst: string, tf: string) => `tk-candles:${inst}:${tf}`;
const CANDLE_CACHE_MAX = 4000;

/** OHLC sanity: finite numbers, high ≥ max(o,c), low ≤ min(o,c). */
export function isSaneCandle(c: unknown): c is Candle {
  if (!c || typeof c !== "object") return false;
  const k = c as Record<string, unknown>;
  const time = k.time;
  const open = k.open;
  const high = k.high;
  const low = k.low;
  const close = k.close;
  if (typeof time !== "number" || typeof open !== "number" || typeof high !== "number" || typeof low !== "number" || typeof close !== "number") return false;
  if (!Number.isFinite(time) || !Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) return false;
  return high >= Math.max(open, close) && low <= Math.min(open, close) && high >= low;
}

function loadCache(inst: string, tf: string): Candle[] {
  try {
    const raw = localStorage.getItem(cacheKey(inst, tf));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Candle[];
    if (!Array.isArray(parsed)) return [];
    // Dedupe by time (keep the last occurrence) and drop malformed rows —
    // duplicated or corrupt entries glue bars together on restore.
    const map = new Map<number, Candle>();
    for (const c of parsed) {
      if (isSaneCandle(c)) map.set(c.time, c);
    }
    return [...map.values()].sort((a, b) => a.time - b.time);
  } catch {
    return [];
  }
}

function saveCache(inst: string, tf: string, all: Candle[]): void {
  try {
    const map = new Map<number, Candle>();
    for (const c of all) {
      if (isSaneCandle(c)) map.set(c.time, c);
    }
    const sorted = [...map.values()].sort((a, b) => a.time - b.time);
    localStorage.setItem(cacheKey(inst, tf), JSON.stringify(sorted.slice(-CANDLE_CACHE_MAX)));
  } catch {}
}

function loadPersistedInstrument(): string {
  // Refresh restores the symbol the visitor was last viewing; a brand-new
  // visitor (nothing saved yet) gets the default (XAU/USD).
  try {
    const v = localStorage.getItem("tk-instrument");
    if (v && isInstrument(v)) return normalizeInstrument(v);
  } catch {}
  return DEFAULT_INSTRUMENT;
}
function loadPersistedTimeframe(): typeof DEFAULT_TIMEFRAME {
  try {
    const v = localStorage.getItem("tk-timeframe");
    if (v && isTimeframe(v)) return v as typeof DEFAULT_TIMEFRAME;
  } catch {}
  return DEFAULT_TIMEFRAME;
}

/** Filter a candle list down to chart-safe rows (last-line defense before
 *  anything reaches Lightweight Charts — a null/NaN row crashes its render
 *  loop and blanks the whole chart). Also ENFORCES the engine's data
 *  contract: strictly ascending times, no duplicates — unordered rows make
 *  the library's internal binary searches fail ("Value is null"). */
export function sanitizeCandles(list: Candle[]): Candle[] {
  // Map keyed by time: duplicates collapse with the LAST entry winning
  // (later rows are newer corrections), then sorted ascending.
  const byTime = new Map<number, Candle>();
  for (const c of list) {
    if (!isSaneCandle(c)) continue;
    byTime.set(c.time, c);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/** Provider-agnostic live-stream surface shared by the market-server client
 *  and the direct (browser → provider / CF-worker) clients. */
interface MarketStream {
  connect(): void;
  disconnect(): void;
  subscribe(instrument: string, timeframe: Timeframe): void;
  unsubscribe(): void;
  setPaused(paused: boolean): void;
  /** Optional: prime a client-side aggregator with the last history candle
   *  so the live candle starts from the real partial OHLC. */
  seed?(candle: Candle): void;
}

type StreamKind = "server" | "binance" | "oanda-proxy" | "ctrader-direct" | "off";

/** Which live-stream implementation should serve a pair: Binance symbols
 *  ALWAYS stream straight from Binance/mirrors over the visitor's own
 *  internet — never the market server (Render's metered bandwidth must not
 *  absorb Binance traffic; a blocked visitor sees the pair as unavailable
 *  instead). OANDA pairs go through the oanda-proxy worker when configured;
 *  cTrader pairs (US30) stream DIRECTLY from cTrader's JSON WebSocket
 *  gateway when browser-direct is configured (deployment opt-in via the
 *  VITE_CTRADER_* vars) — the server relay is only the fallback when it is
 *  not; every Dukascopy pair (no browser source, disabled) is unavailable
 *  ("off"), never the market server. */
function desiredStreamKind(instrument: string): StreamKind {
  const provider = providerOf(instrument);
  if (provider === "binance") return "binance";
  if (provider === "ctrader") return ctraderDirectConfigured() ? "ctrader-direct" : "server";
  if (provider === "oanda" && oandaProxyConfigured()) return "oanda-proxy";
  return "off";
}

/** A flat candle (o=h=l=c) is a synthesized carry-forward (zero-tick bucket
 *  or lull filler), not real streamed market data. */
function isFlatCandle(c: Candle): boolean {
  return c.high === c.low && c.open === c.close && c.high === c.close;
}

/** Merge two views of the SAME still-forming bucket. While a bucket is open
 *  its true high can only rise and its true low can only fall, so the wider
 *  extremes always win; the close follows the newest observation and the
 *  open the earliest real one. This matters after a hidden tab: the resumed
 *  live aggregator only saw the ticks since the pause, so letting it replace
 *  the history candle wholesale shrank/erased a wick the REST snapshot had
 *  already restored (the "wick disappears a second later" bug). */
export function mergeInProgressCandle(prev: Candle, next: Candle): Candle {
  return {
    time: next.time,
    open: isFlatCandle(prev) ? next.open : prev.open,
    high: Math.max(prev.high, next.high),
    low: Math.min(prev.low, next.low),
    close: next.close,
  };
}

export const useMarketStore = defineStore("market", () => {  const instrument = ref<string>(loadPersistedInstrument());
  const timeframe = ref<Timeframe>(loadPersistedTimeframe());
  const candles = ref<Candle[]>([]);
  const status = ref<WsStatus>("connecting");
  const error = ref<string | null>(null);
  const isLoading = ref(false);
  const isLoadingMore = ref(false);
  const hasMore = ref(true);

  /** >0 while a REST tail/reconnect sync is in flight. Live frames that would
   *  jump more than one bucket from the stored tail are held back (see
   *  onCandle): after a pause the resumed aggregator's first tick is far
   *  ahead of the last stored candle, and painting it immediately drew one
   *  giant candle spanning the whole outage until the sync landed. */
  let liveSyncDepth = 0;
  /** First time a far-ahead live tick was seen after the tail went stale.
   *  Used to bound the anti-bridge hold so a broken REST source can never
   *  freeze the chart. */
  let farHoldStartedAt = 0;
  let lastFarRetryAt = 0;
  const FAR_HOLD_MS = 6000;

  /** While true, live frames are ignored. Set when a hidden/offline tab comes
   *  back, cleared when the fresh REST window lands. The resumed aggregator's
   *  first frame re-closes the pre-pause bucket with a post-pause price, which
   *  painted one giant candle spanning the whole move until the resync
   *  overwrote it — the exact flash users see on returning to the tab. The
   *  timer is only a safety valve so a broken REST source can't freeze live
   *  updates forever. */
  let resumeHold = false;
  let resumeHoldTimer: ReturnType<typeof setTimeout> | null = null;
  const RESUME_HOLD_MAX_MS = 10_000;

  function holdLiveUntilResync(): void {
    resumeHold = true;
    if (resumeHoldTimer) clearTimeout(resumeHoldTimer);
    resumeHoldTimer = setTimeout(() => {
      resumeHoldTimer = null;
      resumeHold = false;
    }, RESUME_HOLD_MAX_MS);
  }

  function releaseLiveHold(): void {
    resumeHold = false;
    if (resumeHoldTimer) {
      clearTimeout(resumeHoldTimer);
      resumeHoldTimer = null;
    }
  }

  /**
   * Lagging-provider guard (OANDA's practice pricing stream under a news
   * burst — FOMC, CPI, NFP).
   *
   * The stream does not die in that case: it backs up and then serves its
   * queue in order, minutes behind the wall clock. Frames keep arriving, so
   * no silence watchdog trips and `status` stays "connected" — but every
   * frame carries an OLD bucket time, so the aggregator rewrote a candle in
   * the middle of the series while the visible tail sat frozen. That is the
   * "streaming stopped working during the news" chart.
   *
   * Two guards, both provider-agnostic:
   *  - a frame whose bucket already closed more than STALE_FRAME_MS ago is
   *    not a live frame → drop it instead of rewriting history;
   *  - while frames flow but none is current, refresh the tail from REST
   *    (which stayed current the whole time) so the forming candle keeps
   *    moving until the provider catches up.
   */
  const STALE_FRAME_MS = 120_000;
  /** Frames seen this recently ⇒ the stream is alive, not silent. */
  const FRAME_FLOW_MS = 30_000;
  /** A stream whose newest frame is still in a bucket that already closed is
   *  backlogged (OANDA replays its queue in order after a news burst). A few
   *  seconds of slack absorbs normal delivery latency. */
  const FRAME_LAG_SLACK_S = 5;
  /** Gap between REST tail refreshes while the feed is delayed. Under one
   *  second on average: during a provider backlog this poll IS the live feed,
   *  so the forming candle has to move the way ticks would. It backs off
   *  exponentially (up to 5 min) the moment REST also has nothing newer — a
   *  closed market, not a delay — so a healthy day costs nothing. */
  const TAIL_POLL_MS = 900;
  let lastFrameAt = 0;
  /** Newest bucket time the stream has delivered (even if that frame was
   *  dropped as stale) — tells us the feed is behind, not just quiet. */
  let lastFrameBucketAt = 0;
  let pollNotBefore = 0;
  let pollMisses = 0;
  let feedDelayedUntil = 0;
  let tailPolling = false;
  let tailWatchTimer: ReturnType<typeof setInterval> | null = null;

  // Map time → index for O(1) update-or-append. Maintained INCREMENTALLY
  // by the writers below (replace/prepend/append/truncate) instead of a
  // computed that rebuilt a 20k-entry Map on every live tick.
  const timeIndexMap = new Map<number, number>();
  const timeIndex = computed(() => timeIndexMap);

  function rebuildTimeIndex(): void {
    timeIndexMap.clear();
    candles.value.forEach((c, i) => timeIndexMap.set(c.time, i));
  }

  let ws: MarketStream | null = null;
  let wsKind: StreamKind = "server";
  let loadSeq = 0;
  /** While true, WS snapshots are ignored so a slow history fetch can never
   *  be overwritten by the (short) server buffer of the previous view. */
  const awaitingHistory = ref(true);

  // Persist symbol/timeframe
  watch(
    () => instrument.value,
    (v) => {
      try {
        localStorage.setItem("tk-instrument", v);
      } catch {}
    }
  );
  watch(
    () => timeframe.value,
    (v) => {
      try {
        localStorage.setItem("tk-timeframe", v);
      } catch {}
    }
  );

  let lastWsStatus: WsStatus = "offline";
  /** A drop was seen. Some streams emit "reconnecting" then an intermediate
   *  "connecting" before finally "connected" (OANDA/cTrader do this), which
   *  hid the reconnecting→connected edge and skipped the missed-candle
   *  backfill. Latch the drop and clear it on the next successful connect. */
  let resyncPending = false;
  /** No-op stream for pairs with no browser-direct source (see
   *  desiredStreamKind): instantly "offline" with a clear error, zero
   *  sockets — the market server must never be dialed for these. */
  function offlineStream(message: string): MarketStream {
    status.value = "offline";
    error.value = message;
    return {
      connect() {},
      disconnect() {},
      subscribe() {},
      unsubscribe() {},
      setPaused() {},
    };
  }
  function ensureWs(): MarketStream {
    // The direct clients are provider-specific, so the stream instance is
    // recreated whenever the desired kind changes (e.g. XAU_USD → BTCUSDT).
    const kind = desiredStreamKind(instrument.value);
    if (ws && wsKind === kind) return ws;
    if (ws) {
      ws.disconnect();
      ws = null;
    }
    wsKind = kind;
    if (kind === "off") {
      const message = providerOf(instrument.value) === "oanda"
        ? oandaPoolState() === "cooldown"
          ? "OANDA rate-limited — retrying shortly"
          : proxyRelayParked()
            ? "OANDA relay out of daily quota — retrying after 00:00 UTC"
            : "OANDA data unavailable — proxy not configured"
        : "Dukascopy data is not served by this deployment";
      return (ws = offlineStream(message));
    }
    const handlers: WsHandlers = {
      onStatus: (s) => {
        status.value = s;
        if (s === "connected" || s === "reconnecting") error.value = null;
        // Connection restored after a drop (internet blip, timeout, mobile
        // sleep): the stream resumes from NOW, so the candles missed while
        // offline must be re-fetched from the provider and merged — otherwise
        // the chart keeps a gap at the junction and the live candle restarts
        // from a partial OHLC. Latch the drop because some streams insert a
        // "connecting" status between "reconnecting" and "connected".
        if (s === "reconnecting") resyncPending = true;
        if (s === "connected" && (resyncPending || lastWsStatus === "reconnecting")) {
          resyncPending = false;
          holdLiveUntilResync();
          void resyncVisible();
        }
        lastWsStatus = s;
      },
      onSnapshot: (inst, tf, snapshotCandles) => {
        if (inst !== instrument.value || tf !== timeframe.value) return;
        // Until the fresh history for THIS pair has landed, ignore snapshots —
        // they may carry stale buffered candles that look like old prices.
        if (awaitingHistory.value) return;
        if (snapshotCandles.length === 0) return;

        const merged = mergeCandles(candles.value, snapshotCandles);
        candles.value = merged;
      },
      onCandle: (inst, tf, candle, closed) => {
        if (inst !== instrument.value || tf !== timeframe.value) return;
        // Live ticks before history lands would create a lonely candle at the
        // wrong price context; drop them too.
        if (awaitingHistory.value) return;
        // Provider backlog (see STALE_FRAME_MS above): frames are flowing but
        // minutes old. Applying one would rewrite an old bucket and leave the
        // tail frozen, so drop it — pollTail() keeps the chart moving.
        lastFrameAt = performance.now();
        lastFrameBucketAt = Math.max(lastFrameBucketAt, candle.time);
        if (isStaleFrame(candle)) return;
        pollMisses = 0;
        feedDelayedUntil = 0;
        // Replay owns a closed historical window: the stream's "now" candles
        // are days past `dataEnd` (stepping never reveals them), and appending
        // them leaves the series with a gap the chart draws as two adjacent
        // regions. Forward data comes from extendReplayForward instead.
        const replay = useReplayStore();
        if (replay.active && replay.dataEnd !== null && candle.time > replay.dataEnd) return;
        // Returning from a background tab / reconnect: drop live frames until
        // the REST window has replaced the pre-pause tail. Otherwise the first
        // resumed frame rewrites the old bucket's close and draws a giant bar.
        if (resumeHold) return;
        // A live tick more than one bucket past the stored tail means buckets
        // are missing (tab pause / outage / a REST snapshot that lagged the
        // live edge). Appending it would leave a hole in the series, and an
        // update for the stale bucket would rewrite the pre-pause close to the
        // post-pause price (one giant bar). Fetch the missing buckets and hold
        // the tick; give up after FAR_HOLD_MS so a persistent REST failure
        // cannot freeze the chart forever.
        const farNow = isFarFromTail(candle);
        if (farNow) {
          if (farHoldStartedAt === 0) farHoldStartedAt = performance.now();
          if (liveSyncDepth > 0 || performance.now() - farHoldStartedAt < FAR_HOLD_MS) {
            if (liveSyncDepth === 0 && performance.now() - lastFarRetryAt > 1500) {
              lastFarRetryAt = performance.now();
              void resyncVisible();
            }
            return;
          }
          farHoldStartedAt = 0; // fallback: show the live tick, don't freeze
        } else {
          farHoldStartedAt = 0;
        }
        applyCandle(candle, closed);
      },
      onError: (msg) => {
        error.value = msg;
      },
    };
    ws =
      kind === "binance"
        ? new BinanceDirectStream(handlers)
        : kind === "oanda-proxy"
          ? new OandaDirectStream(handlers)
          : kind === "ctrader-direct"
            ? new CtraderDirectStream(handlers)
            : new MarketWsClient(handlers);
    ws.connect();
    return ws;
  }

  function mergeCandles(base: Candle[], incoming: Candle[]): Candle[] {
    const map = new Map<number, Candle>();
    for (const c of base) if (isSaneCandle(c)) map.set(c.time, { ...c });
    for (const c of incoming) {
      if (!isSaneCandle(c)) continue;
      const existing = map.get(c.time);
      // Never let a synthesized flat candle degrade a locally streamed candle
      // that carries real price movement (WS reconnect snapshots from a
      // freshly recreated server session are often full of these).
      if (existing && isFlatCandle(c) && !isFlatCandle(existing)) continue;
      map.set(c.time, { ...c });
    }
    return [...map.values()].sort((a, b) => a.time - b.time);
  }

  /** Weekend FX close (UTC): Fri 21:00 → Sun 22:00. OANDA keeps emitting
   *  near-flat filler candles right after the close — drawn as tiny "dots"
   *  on the chart. New flat buckets during the weekend close are skipped
   *  (updates to the EXISTING last bucket still pass, keeping the close). */
  function isWeekendFxClose(): boolean {
    const d = new Date();
    const day = d.getUTCDay();
    const h = d.getUTCHours();
    if (day === 6) return true;
    if (day === 5 && h >= 21) return true;
    if (day === 0 && h < 22) return true;
    return false;
  }

  /** True when a live candle would jump more than one bucket past the stored
   *  tail — i.e. it belongs to a resumed feed far ahead of the visible series,
   *  not to normal streaming. */
  function isFarFromTail(candle: Candle): boolean {
    const last = candles.value[candles.value.length - 1];
    if (!last) return false;
    const tfSec = TIMEFRAME_SECONDS[timeframe.value] ?? 60;
    return candle.time - last.time > tfSec;
  }

  /** Opposite of isFarFromTail: the candle's bucket ended long ago, so the
   *  provider is replaying a backlog, not streaming the live edge. Buckets
   *  that are still open (or in the future on 1d/1w/1M) are never stale. */
  function isStaleFrame(candle: Candle): boolean {
    const tfSec = TIMEFRAME_SECONDS[timeframe.value] ?? 60;
    return Date.now() - (candle.time + tfSec) * 1000 > STALE_FRAME_MS;
  }

  function applyCandle(candle: Candle, closed: boolean): void {
    // A malformed frame (packet loss / upstream hiccup) must never reach
    // the chart — it would draw a giant or inverted bar.
    if (!isSaneCandle(candle)) return;
    // FX closed + filler candle (flat or float-noise range) → don't paint
    // another dot on the chart. Crypto streams real ticks 24/7.
    if (isWeekendFxClose() && providerOf(instrument.value) !== "binance") {
      const range = candle.high - candle.low;
      const noise = Math.max(1e-8, Math.abs(candle.close) * 1e-7);
      const isNewBucket = !timeIndex.value.has(candle.time);
      if (isNewBucket && range <= noise) return;
    }
    // `closed` flag indicates a candle that just finalized.
    // We still handle via time-index logic: insert or replace, never duplicate.
    const idx = timeIndex.value.get(candle.time);
    if (idx !== undefined) {
      // Same guard as mergeCandles: a flat synthetic must not overwrite a
      // candle that was built from real streamed ticks.
      const existing = candles.value[idx]!;
      if (isFlatCandle(candle) && !isFlatCandle(existing)) {
        void closed;
        return;
      }
      // Update active candle in place. A live aggregator that was seeded
      // before a tab pause only knows the ticks it received since resuming,
      // so its OHLC can be NARROWER than the authoritative bucket already in
      // the store — never let that shrink a wick or collapse the body.
      candles.value[idx] = mergeInProgressCandle(existing, candle);
      // Force reactivity when updating same index.
      candles.value = [...candles.value];
    } else {
      // New bucket — append (may arrive slightly out of order only when
      // history + live race; keep sorted).
      if (candles.value.length > 0 && candle.time < candles.value[candles.value.length - 1]!.time) {
        candles.value = [...candles.value, { ...candle }].sort((a, b) => a.time - b.time);
        rebuildTimeIndex();
      } else {
        timeIndexMap.set(candle.time, candles.value.length);
        candles.value = [...candles.value, { ...candle }];
      }
      // Cap the in-memory series (initial window + lazy-loaded history)
      if (candles.value.length > MAX_SERIES) {
        candles.value = candles.value.slice(-MAX_SERIES);
        rebuildTimeIndex();
      }
    }
    void closed; // reserved for future use (e.g. close animation)
  }

  async function loadHistory(forceLive = false): Promise<void> {
    const mySeq = ++loadSeq;
    const wantInstrument = instrument.value;
    const wantTimeframe = timeframe.value;
    isLoading.value = true;
    error.value = null;
    hasMore.value = true;

    // Replay mode: load a window AROUND the replay boundary — ~85% before
    // the cut and ~15% after it, so lower timeframes show the chart around
    // the cut AND forward stepping has candles to reveal. The server caps
    // the fetch at "now". forceLive bypasses this for the replay EXIT —
    // the live window must be fetched while the replay view is still
    // frozen, so exiting never reveals the gapped intermediate array.
    const replay = useReplayStore();
    let replayTo: number | undefined;
    if (!forceLive && replay.active && replay.cutoff !== null) {
      const barSec = TIMEFRAME_SECONDS[wantTimeframe as keyof typeof TIMEFRAME_SECONDS] ?? 60;
      replayTo = Math.min(replay.cutoff + HISTORY_COUNT * barSec * 0.15, Math.floor(Date.now() / 1000));
    }

    // Up to 3 attempts — the very first request after server start can hit a
    // cold upstream connection; retrying transparently avoids a false error.
    let data: Candle[] | null = null;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        data = await fetchCandles(wantInstrument, wantTimeframe, HISTORY_COUNT, replayTo);
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 700 * attempt));
          // Stop retrying if the user switched away while we waited. `break`
          // (not `return`) so the outer try/finally still runs — a bare
          // return skipped it and left the loading spinner up forever.
          if (mySeq !== loadSeq) break;
        }
      }
    }

    try {
      if (mySeq !== loadSeq) return;
      if (wantInstrument !== instrument.value || wantTimeframe !== timeframe.value) return;
      if (data) {
        // Replay mode: remember where the replay-loaded history ends so
        // forward stepping never reveals candles beyond it (the live stream
        // continues after the fetch window and would draw one huge candle).
        if (replayTo !== undefined && data.length > 0) {
          useReplayStore().setDataEnd(data[data.length - 1]!.time);
        }
        // Merge locally cached lazy-loaded history (older than the fetch
        // window) so revisiting a symbol/timeframe shows the full cached
        // history immediately instead of re-fetching it via lazy loading.
        // Lightweight Charts renders a time gap as two ADJACENT bars (no
        // whitespace), so cached candles from a previous visit glued to the
        // fresh fetch drew one giant candle across the gap. Keep only the
        // cached suffix that is time-CONNECTED to the fresh window —
        // anything separated by a longer-than-tolerance gap is dropped
        // (lazy loading re-fetches that range from the provider instead).
        const tfSec = TIMEFRAME_SECONDS[wantTimeframe as keyof typeof TIMEFRAME_SECONDS] ?? 60;
        const maxGapSec = Math.max(120 * tfSec, 1800); // lulls + short breaks pass; overnights cut
        const cachedAll = data.length > 0 ? loadCache(wantInstrument, wantTimeframe) : [];
        const cachedRaw = cachedAll.filter((c) => c.time < data[0]!.time);
        let keepFrom = cachedRaw.length;
        while (keepFrom > 0) {
          const nextTime = keepFrom < cachedRaw.length ? cachedRaw[keepFrom]!.time : data[0]!.time;
          if (nextTime - cachedRaw[keepFrom - 1]!.time <= maxGapSec) keepFrom--;
          else break;
        }
        const cached = cachedRaw.slice(keepFrom);
        // NEWER side: cached candles beyond the fetched tail are the
        // LIVE-ACCURATE tail. Right after a server restart the freshly
        // rebuilt history can lag the live tail by a few buckets — dropping
        // these erased the last candles on every refresh (they only
        // rebuilt tick-by-tick afterwards).
        const newerLocal =
          data.length > 0 ? cachedAll.filter((c) => c.time > data[data.length - 1]!.time) : [];
        let merged = cached.length > 0 ? mergeCandles(data, cached) : data;
        if (newerLocal.length > 0) merged = mergeCandles(merged, newerLocal);
        candles.value = merged;
        rebuildTimeIndex();
        hasMore.value = data.length >= HISTORY_COUNT;
        awaitingHistory.value = false; // history landed → accept live frames
        if (data.length === 0) {
          console.warn(`No candles for ${wantInstrument} ${wantTimeframe} — market may be closed or instrument has no data`);
        }
      } else {
        error.value = lastError instanceof Error ? lastError.message : "Failed to load candles";
      }
    } finally {
      if (mySeq === loadSeq) isLoading.value = false;
    }
  }

  async function loadMore(): Promise<boolean> {
    if (isLoadingMore.value || !hasMore.value || candles.value.length === 0) return false;
    const earliest = candles.value[0];
    if (!earliest) return false;
    const mySeq = loadSeq;
    const wantInstrument = instrument.value;
    const wantTimeframe = timeframe.value;
    isLoadingMore.value = true;
    try {
      const more = await fetchCandles(wantInstrument, wantTimeframe, LAZY_BATCH, earliest.time);
      // The user may have switched symbol/timeframe while the fetch was in
      // flight (slow connections make this common). Applying the stale
      // batch would glue OLD-timeframe candles into the NEW chart and
      // poison the localStorage cache — the exact bug that vanished only
      // after clearing site data. Same guard as loadHistory.
      if (mySeq !== loadSeq || instrument.value !== wantInstrument || timeframe.value !== wantTimeframe) {
        return false;
      }
      if (more.length === 0) {
        hasMore.value = false;
        return false;
      }
      // Filter to only older candles and avoid duplicates
      const existing = new Set(candles.value.map((c) => c.time));
      const older = more.filter((c) => c.time < earliest.time && !existing.has(c.time));
      if (older.length === 0) {
        hasMore.value = false;
        return false;
      }
      candles.value = [...older.sort((a, b) => a.time - b.time), ...candles.value];
      rebuildTimeIndex();
      // Persist the lazy-loaded history so future visits skip re-fetching it
      saveCache(wantInstrument, wantTimeframe, [...loadCache(wantInstrument, wantTimeframe), ...older]);
      if (more.length < LAZY_BATCH) hasMore.value = false;
      return true;
    } catch {
      return false;
    } finally {
      isLoadingMore.value = false;
    }
  }

  /** Replay forward refill: a TF/symbol switch in replay loads only the
   *  window around the cut, so forward stepping used to stop at that window's
   *  end instead of reaching the live market. Fetch the next chunk of history
   *  that follows the replay-loaded window (capped at "now") and append it;
   *  the replay boundary then advances through it. Returns true when the
   *  replay window grew (or was opened up at the live edge). */
  async function extendReplayForward(): Promise<boolean> {
    const replay = useReplayStore();
    if (!replay.active || replay.dataEnd === null) return false;
    const end = replay.dataEnd;
    const wantInstrument = instrument.value;
    const wantTimeframe = timeframe.value;
    const barSec = TIMEFRAME_SECONDS[wantTimeframe as keyof typeof TIMEFRAME_SECONDS] ?? 60;
    const now = Math.floor(Date.now() / 1000);
    // Already at the live edge: drop the forward limit so the streamed
    // candles continue the replay without another fetch.
    if (end >= now - barSec) {
      replay.setDataEnd(null);
      return true;
    }
    const to = Math.min(end + HISTORY_COUNT * barSec, now);
    let data: Candle[] | null = null;
    try {
      data = await fetchCandles(wantInstrument, wantTimeframe, HISTORY_COUNT, to);
    } catch {
      return false;
    }
    if (!replay.active || replay.dataEnd === null) return false;
    if (wantInstrument !== instrument.value || wantTimeframe !== timeframe.value) return false;
    const fresh = data.filter((c) => c.time > end);
    if (fresh.length === 0) return false;
    candles.value = mergeCandles(candles.value, fresh);
    rebuildTimeIndex();
    const last = fresh[fresh.length - 1]!;
    // Reached "now": leave the window open so live-stream candles continue
    // the replay seamlessly.
    replay.setDataEnd(last.time >= now - 2 * barSec ? null : last.time);
    return true;
  }

  async function setInstrument(next: string): Promise<void> {
    if (next === instrument.value) return;
    // Replay is anchored to ONE series: its cut time, frozen price scale and
    // loaded window mean nothing on another symbol, and leaving the session on
    // made the replay panel/buttons appear over the new, live chart. A manual
    // symbol switch therefore ends replay (switching TABS goes through
    // setView, which restores that tab's own replay state instead).
    const replay = useReplayStore();
    if (replay.active) replay.exit();
    loadSeq++; // invalidate any in-flight history for the old symbol
    awaitingHistory.value = true; // block stale WS frames for old/new mix
    ensureWs().unsubscribe(); // stop old stream immediately
    instrument.value = next;
    candles.value = [];
    rebuildTimeIndex();
    error.value = null;
    await loadHistory();
    subscribeCurrent();
  }

  /** Subscribes the active stream to the current pair, seeding client-side
   *  aggregators (direct feeds) with the freshest history candle so the
   *  live candle continues the real partial OHLC instead of rebuilding
   *  from zero (which would visibly shrink the current bucket until the
   *  incoming ticks catch up). */
  function subscribeCurrent(): void {
    const client = ensureWs();
    const last = candles.value[candles.value.length - 1];
    if (last && client.seed) client.seed(last);
    client.subscribe(instrument.value, timeframe.value);
    // New subscription: forget the previous pair's frame cadence so the
    // backlog watch starts from a clean slate instead of carrying the old
    // view's staleness into the new one.
    lastFrameAt = performance.now();
    lastFrameBucketAt = last ? last.time : 0;
    pollNotBefore = 0;
    pollMisses = 0;
    feedDelayedUntil = 0;
  }

  async function setTimeframe(next: Timeframe): Promise<void> {
    if (next === timeframe.value) return;
    loadSeq++;
    awaitingHistory.value = true;
    ensureWs().unsubscribe();
    timeframe.value = next;
    candles.value = [];
    rebuildTimeIndex();
    error.value = null;
    await loadHistory();
    subscribeCurrent();
  }

  /** Switch symbol AND timeframe in one history fetch (chart tabs). Doing it
   *  through setInstrument + setTimeframe would fetch the old timeframe first
   *  and clear it a moment later. */
  async function setView(next: string, nextTf: Timeframe): Promise<void> {
    const sameInstrument = next === instrument.value;
    const sameTimeframe = nextTf === timeframe.value;
    if (sameInstrument && sameTimeframe) {
      if (candles.value.length === 0) {
        await loadHistory();
        subscribeCurrent();
      }
      return;
    }
    loadSeq++;
    awaitingHistory.value = true;
    ensureWs().unsubscribe();
    instrument.value = next;
    timeframe.value = nextTf;
    candles.value = [];
    rebuildTimeIndex();
    error.value = null;
    await loadHistory();
    subscribeCurrent();
  }

  /** Restore a chart tab: put its saved series back instantly (no network
   *  wait, viewport untouched), resubscribe the live stream, then freshen the
   *  tail in the background. The tail merge only appends/replaces newer
   *  candles, so it never shifts the indices the tab's viewport refers to. */
  async function restoreView(
    next: string,
    nextTf: Timeframe,
    saved: Candle[],
    savedHasMore: boolean
  ): Promise<void> {
    loadSeq++;
    ensureWs().unsubscribe();
    instrument.value = next;
    timeframe.value = nextTf;
    candles.value = saved.length > 0 ? saved.slice() : [];
    rebuildTimeIndex();
    error.value = null;
    // A history fetch that was still in flight for the tab we just left is
    // abandoned above (loadSeq moved on), so its spinner would never clear —
    // it used to sit over the freshly restored, fully painted chart. This
    // view is already rendered from its saved series: nothing is loading.
    isLoading.value = false;
    hasMore.value = savedHasMore;
    awaitingHistory.value = false;
    subscribeCurrent();
    if (!useReplayStore().active) void refreshTail();
  }

  /** Light tail refresh after a tab restore: keep the saved older history,
   *  only bring the newest candles (and any gap while the tab was hidden)
   *  up to date. */
  async function refreshTail(): Promise<void> {
    const mySeq = loadSeq;
    const wantInstrument = instrument.value;
    const wantTimeframe = timeframe.value;
    liveSyncDepth++;
    try {
      const data = await fetchCandles(wantInstrument, wantTimeframe, 300);
      if (mySeq !== loadSeq) return;
      if (instrument.value !== wantInstrument || timeframe.value !== wantTimeframe) return;
      if (data.length === 0) return;
      candles.value = mergeCandles(candles.value, data);
      rebuildTimeIndex();
    } catch {
      // the live stream keeps running — the next tick/resync catches up
    } finally {
      liveSyncDepth--;
    }
  }

  /** True when the visible tail has fallen behind the clock: the newest
   *  candle's bucket already ended more than a few seconds ago, so no fresh
   *  data has reached the series since. A healthy live feed always has the
   *  still-open bucket (or a future one on 1d/1w/1M) at the tail. */
  function tailIsBehind(): boolean {
    const last = candles.value[candles.value.length - 1];
    if (!last) return false;
    const tfSec = TIMEFRAME_SECONDS[timeframe.value] ?? 60;
    return Date.now() / 1000 - (last.time + tfSec) > 15;
  }

  /** One small REST tail fetch while the live feed is not delivering the
   *  current bucket — a backlogged stream, or a connection that stays silent
   *  after the news burst. REST was current all along (only the pricing
   *  stream lags/hangs), so this is what keeps the forming candle moving
   *  until the provider recovers. If even that small window starts more than
   *  a couple of buckets past our stored tail, the series has a hole (the
   *  outage outlasted the window) — escalate to the full resync, which fills
   *  the gap and re-primes the aggregator, instead of gluing two regions
   *  together (the chart draws adjacent bars, so a gap paints as one giant
   *  candle). */
  async function pollTail(): Promise<void> {
    if (tailPolling || resyncing || awaitingHistory.value) return;
    const replay = useReplayStore();
    if (replay.active && replay.dataEnd !== null) return;
    const mySeq = loadSeq;
    const wantInstrument = instrument.value;
    const wantTimeframe = timeframe.value;
    const tfSec = TIMEFRAME_SECONDS[wantTimeframe as keyof typeof TIMEFRAME_SECONDS] ?? 60;
    const startedAt = performance.now();
    tailPolling = true;
    liveSyncDepth++;
    try {
      const data = await fetchCandles(wantInstrument, wantTimeframe, 5);
      if (mySeq !== loadSeq) return;
      if (instrument.value !== wantInstrument || timeframe.value !== wantTimeframe) return;
      if (data.length === 0) {
        pollMisses++;
        return;
      }
      const tail = candles.value[candles.value.length - 1];
      if (tail && data[0]!.time - tail.time > Math.max(tfSec * 2, 120)) {
        void resyncVisible();
        return;
      }
      const newest = data[data.length - 1]!;
      if (tail && newest.time < tail.time) {
        // The provider's own history has nothing newer either — the market is
        // closed, not delayed. Back off so a weekend never polls the relay.
        pollMisses++;
      } else {
        // History keeps up with (or leads) what the stream delivered ⇒ the
        // feed is behind; say so instead of letting the tail look like a
        // quiet market.
        pollMisses = 0;
        if (!tail || newest.time > tail.time) {
          feedDelayedUntil = performance.now() + 60_000;
        }
      }
      candles.value = mergeCandles(candles.value, data);
      rebuildTimeIndex();
    } catch {
      // provider still behind / rate-limited / offline — back off instead of
      // hammering it every second
      pollMisses++;
    } finally {
      tailPolling = false;
      liveSyncDepth--;
      const backoff = Math.min(TAIL_POLL_MS * 2 ** Math.min(pollMisses, 8), 300_000);
      // Spread concurrent visitors across the second so a news-time crowd
      // never hits the shared practice tokens in lockstep.
      pollNotBefore = startedAt + backoff + Math.random() * 120;
    }
  }

  /** Heartbeat that notices the tail has stopped tracking the clock — a
   *  backlogged stream (frames arriving, none current) or a connection that
   *  stays silent while still reporting "connected" — and drives the REST
   *  tail refresh until it recovers. Idle on a hidden tab, while history is
   *  loading, and once a poll proves the market really is closed. Ticks every
   *  quarter second so the sub-second poll cadence is actually met (a poll is
   *  awaited, so a slower tick would stretch the gap). */
  function startTailWatch(): void {
    if (tailWatchTimer) return;
    tailWatchTimer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      if (awaitingHistory.value || candles.value.length === 0) return;
      const nowMs = performance.now();
      const tfSec = TIMEFRAME_SECONDS[timeframe.value] ?? 60;
      // Backlog signature: frames still arrive, but the newest one is still in
      // a bucket that closed long ago — the provider is replaying old data,
      // not reporting a quiet market.
      const framesFlowing = lastFrameAt > 0 && nowMs - lastFrameAt < FRAME_FLOW_MS;
      const backlogged =
        framesFlowing &&
        lastFrameBucketAt > 0 &&
        Date.now() / 1000 - (lastFrameBucketAt + tfSec) > FRAME_LAG_SLACK_S;
      if (!backlogged && !tailIsBehind() && nowMs >= feedDelayedUntil) return;
      if (nowMs < pollNotBefore) return;
      void pollTail();
    }, 250);
  }

  function init(): void {
    // Kick off history load + subscription; the seeding in subscribeCurrent
    // uses the freshly loaded history (server feed also subscribes on open).
    void loadHistory().then(subscribeCurrent);
    // Background tabs: while hidden, streamed candles can arrive wrong
    // (dojis/flat fillers from upstream hiccups) and corrections can be
    // missed. When the tab becomes visible again, re-sync the recent window
    // from the authoritative REST endpoint — real candles overwrite the bad
    // ones in place.
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onVisibility);
    startTailWatch();
  }

  let resyncing = false;
  async function resyncVisible(): Promise<void> {
    if (resyncing || awaitingHistory.value) return;
    // Replay shows a FIXED historical window (e.g. 15m→1m around a cut days
    // ago). A live-window resync would replace it — the two regions are days
    // apart, so the "keep only time-connected candles" rule drops the whole
    // replay series — and then the replay cutoff filters every remaining live
    // candle out: a blank white chart after zoom/pan. The replay window only
    // grows through extendReplayForward; a live resync is relevant again once
    // forward stepping has reached the live edge (dataEnd === null).
    const replay = useReplayStore();
    if (replay.active && replay.dataEnd !== null) {
      releaseLiveHold(); // don't freeze live frames for a resync we skipped
      return;
    }
    const mySeq = loadSeq;
    const wantInstrument = instrument.value;
    const wantTimeframe = timeframe.value;
    resyncing = true;
    liveSyncDepth++;
    try {
      let data = await fetchCandles(wantInstrument, wantTimeframe, HISTORY_COUNT);
      if (!data.length || mySeq !== loadSeq) return;
      if (instrument.value !== wantInstrument || timeframe.value !== wantTimeframe) return;
      // A REST snapshot can LAG the live WS stream for the still-open
      // bucket, so keep OUR fresher close. But it is also the only source for
      // the ticks the hidden tab missed — adopt its wider high/low (and its
      // true open) instead of discarding the row outright, or a wick formed
      // while the tab was hidden never comes back.
      const lastExisting = candles.value[candles.value.length - 1];
      const lastIncoming = data[data.length - 1];
      let keepLive: Candle | null = null;
      if (lastExisting && lastIncoming && lastIncoming.time === lastExisting.time) {
        keepLive = {
          time: lastExisting.time,
          open: lastIncoming.open,
          high: Math.max(lastExisting.high, lastIncoming.high),
          low: Math.min(lastExisting.low, lastIncoming.low),
          close: lastExisting.close,
        };
        data = data.slice(0, -1);
      }
      const tfSec = TIMEFRAME_SECONDS[wantTimeframe as keyof typeof TIMEFRAME_SECONDS] ?? 60;
      const maxGapSec = Math.max(120 * tfSec, 1800);
      const incomingFirstTime = data.length > 0 ? data[0]!.time : Number.POSITIVE_INFINITY;
      const incomingLastTime = data.length > 0 ? data[data.length - 1]!.time : Number.NEGATIVE_INFINITY;
      // Keep the older local candles only while they stay time-connected to
      // the fetched window (same rule as the loadHistory cache merge) —
      // otherwise a long absence would glue two regions together.
      const baseRaw = candles.value.filter((c) => c.time < incomingFirstTime);
      let keepFrom = baseRaw.length;
      while (keepFrom > 0) {
        const nextTime = keepFrom < baseRaw.length ? baseRaw[keepFrom]!.time : incomingFirstTime;
        if (nextTime - baseRaw[keepFrom - 1]!.time <= maxGapSec) keepFrom--;
        else break;
      }
      const base = baseRaw.slice(keepFrom);
      let merged = mergeCandles(base, data);
      const newerLocal = candles.value.filter((c) => c.time > incomingLastTime);
      if (newerLocal.length > 0) merged = mergeCandles(merged, newerLocal);
      // Re-apply the unioned open bucket (it was stripped from `data`, so
      // newerLocal only carried the stale pre-pause copy).
      if (keepLive) merged = mergeCandles(merged, [keepLive]);
      candles.value = merged;
      rebuildTimeIndex();
      // Priming the live aggregator with the authoritative tail lets it
      // continue the real partial bucket after a long pause instead of
      // rebuilding the open candle from the first tick it happens to receive.
      const tail = candles.value[candles.value.length - 1];
      if (tail && ws?.seed) ws.seed(tail);
      // The gap is filled and the aggregator is primed — live frames can be
      // trusted again.
      releaseLiveHold();
    } catch {
      // offline / transient — the stream keeps running; try again next focus
    } finally {
      resyncing = false;
      liveSyncDepth--;
    }
  }

  function onVisibility(): void {
    // Hidden-tab bandwidth saver: stop the server streaming ticks into a
    // tab nobody is watching (the dominant traffic on the free tier).
    // Only an EXISTING connection — never dial one just to pause it.
    if (ws) ws.setPaused(document.visibilityState === "hidden");
    if (document.visibilityState !== "visible") return;
    const replay = useReplayStore();
    if (replay.active) return; // replay manages its own window
    holdLiveUntilResync();
    void resyncVisible();
  }

  function destroy(): void {
    releaseLiveHold();
    if (tailWatchTimer) {
      clearInterval(tailWatchTimer);
      tailWatchTimer = null;
    }
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("online", onVisibility);
    if (ws) {
      ws.disconnect();
      ws = null;
    }
  }

  return {
    instrument,
    timeframe,
    candles,
    status,
    error,
    isLoading,
    isLoadingMore,
    hasMore,
    init,
    destroy,
    setInstrument,
    setTimeframe,
    setView,
    restoreView,
    loadHistory,
    loadMore,
    extendReplayForward,
  };
});
