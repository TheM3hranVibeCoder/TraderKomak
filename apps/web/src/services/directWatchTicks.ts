/**
 * Watchlist live prices with NO market server.
 *
 * The market-server /ws hub is metered bandwidth on Render: the moment that
 * quota runs out, every watchlist row freezes while the chart (which is
 * browser-direct) keeps working. This client removes that dependency for the
 * two providers that can stream straight to the browser:
 *
 *   OANDA   → ONE direct pricing stream per tab for every OANDA row
 *             (https://stream-fxpractice.oanda.com/v3/accounts/<acct>/pricing/stream,
 *             the same practice pool the chart's OandaDirectStream uses), with
 *             the oanda-proxy Worker as the fallback for blocked ISPs — and
 *             only while its daily relay budget is not parked.
 *   Binance → ONE combined miniTicker stream on the public market-data host
 *             (data-stream.binance.vision, already allowed by the CSP). A
 *             geo-blocked visitor simply keeps the seeded last price; the
 *             chart's candle mirrors are unaffected.
 *
 * cTrader rows are deliberately not handled here — WatchlistPanel feeds those
 * from ctraderDirect (one connection shared with the chart).
 *
 * No polling, no per-symbol sockets: one OANDA stream + one Binance stream per
 * tab, paused while the tab is hidden, torn down on unmount.
 */
import type { MarketTick } from "@traderkomak/shared";
import { providerOf } from "@traderkomak/shared";
import { priceEventToTick } from "./oandaDirect";
import {
  cooldownOandaAccount,
  currentOandaAccount,
  rotateOandaAccount,
} from "./oandaAccounts";
import {
  classifyRelayFailure,
  noteRelayFailure,
  noteRelaySuccess,
  proxyRelayParked,
} from "./proxyBudget";

const OANDA_DIRECT_STREAM = "https://stream-fxpractice.oanda.com/v3";
const BINANCE_MINI_TICKER = "wss://data-stream.binance.vision/stream";
/** OANDA emits HEARTBEAT lines every ~5s; longer silence means a dead socket. */
const SILENCE_WATCHDOG_MS = 90_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 15_000;

interface StreamTarget {
  url: string;
  headers: Record<string, string>;
  direct: boolean;
}

function workerBase(): string | null {
  if (proxyRelayParked()) return null;
  const raw = (import.meta.env.VITE_OANDA_PROXY_URL as string | undefined)?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

export class DirectWatchTicks {
  private oanda: string[] = [];
  private binance: string[] = [];
  private abort: AbortController | null = null;
  private oandaAttempt = 0;
  private oandaTimer: ReturnType<typeof setTimeout> | null = null;
  private oandaWatchdog: ReturnType<typeof setInterval> | null = null;
  private oandaLastMessageAt = 0;
  private preferWorker = false;
  private binanceWs: WebSocket | null = null;
  private binanceAttempt = 0;
  private binanceBlockedOnce = false;
  private binanceTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = true;
  private paused = false;
  private visibilityCb: () => void;

  constructor(
    private onPrice: (tick: MarketTick) => void,
    /** Called ONCE when the Binance socket cannot be opened at all (geo-block
     *  or ISP reset): the panel then hands crypto rows to the market-server
     *  WS, so only crypto spends server bandwidth while FX/metals stay direct. */
    private onBinanceBlocked?: (instruments: string[]) => void
  ) {
    this.visibilityCb = () => {
      const hidden = document.visibilityState === "hidden";
      if (hidden === this.paused) return;
      this.paused = hidden;
      if (hidden) this.stopStreams();
      else if (!this.closedByUser) this.startStreams();
    };
    document.addEventListener("visibilitychange", this.visibilityCb);
  }

  destroy(): void {
    document.removeEventListener("visibilitychange", this.visibilityCb);
    this.disconnect();
  }

  /** Hand over the watchlist: OANDA symbols ride the pricing stream, Binance
   *  symbols the combined miniTicker stream. Only the newly-added/removed
   *  symbols restart a stream. */
  setInstruments(instruments: string[]): void {
    const oanda: string[] = [];
    const binance: string[] = [];
    for (const inst of instruments) {
      const provider = providerOf(inst);
      if (provider === "oanda") oanda.push(inst);
      else if (provider === "binance") binance.push(inst);
    }
    const oandaChanged = oanda.join(",") !== this.oanda.join(",");
    const binanceChanged = binance.join(",") !== this.binance.join(",");
    this.oanda = oanda;
    this.binance = binance;
    if (this.paused || this.closedByUser) return;
    if (oandaChanged) this.restartOanda();
    if (binanceChanged) this.restartBinance();
  }

  connect(): void {
    this.closedByUser = false;
    this.paused = document.visibilityState === "hidden";
    if (this.paused) return;
    this.startStreams();
  }

  disconnect(): void {
    this.closedByUser = true;
    this.stopStreams();
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  private startStreams(): void {
    this.oandaAttempt = 0;
    this.binanceAttempt = 0;
    if (this.oanda.length > 0) this.dialOanda();
    if (this.binance.length > 0) this.dialBinance();
  }

  private stopStreams(): void {
    this.clearOandaTimers();
    if (this.oandaTimer) {
      clearTimeout(this.oandaTimer);
      this.oandaTimer = null;
    }
    if (this.abort) {
      try {
        this.abort.abort();
      } catch {
        // ignore
      }
      this.abort = null;
    }
    if (this.binanceTimer) {
      clearTimeout(this.binanceTimer);
      this.binanceTimer = null;
    }
    this.closeBinance();
  }

  private restartOanda(): void {
    this.stopOanda();
    if (this.oanda.length > 0) this.dialOanda();
  }

  private restartBinance(): void {
    if (this.binanceTimer) {
      clearTimeout(this.binanceTimer);
      this.binanceTimer = null;
    }
    this.closeBinance();
    if (this.binance.length > 0) this.dialBinance();
  }

  private stopOanda(): void {
    this.clearOandaTimers();
    if (this.oandaTimer) {
      clearTimeout(this.oandaTimer);
      this.oandaTimer = null;
    }
    if (this.abort) {
      try {
        this.abort.abort();
      } catch {
        // ignore
      }
      this.abort = null;
    }
  }

  private clearOandaTimers(): void {
    if (this.oandaWatchdog) {
      clearInterval(this.oandaWatchdog);
      this.oandaWatchdog = null;
    }
  }

  // ── OANDA pricing stream ─────────────────────────────────────────────────

  private oandaTargets(): StreamTarget[] {
    const list: StreamTarget[] = [];
    const query = encodeURIComponent(this.oanda.join(","));
    const account = currentOandaAccount();
    // A parked relay also un-sticks the "worker only" preference: the direct
    // path is free, the relay may be out of daily quota.
    if (account && (!this.preferWorker || proxyRelayParked())) {
      list.push({
        url: `${OANDA_DIRECT_STREAM}/accounts/${encodeURIComponent(account.id)}/pricing/stream?instruments=${query}`,
        headers: {
          Authorization: `Bearer ${account.token}`,
          "Accept-Datetime-Format": "RFC3339",
          Accept: "application/json",
        },
        direct: true,
      });
    }
    const base = workerBase();
    if (base) {
      list.push({
        url: `${base}/stream?instruments=${query}`,
        headers: { Accept: "application/json" },
        direct: false,
      });
    }
    return list;
  }

  private dialOanda(): void {
    if (this.closedByUser || this.paused || this.oanda.length === 0) return;
    if (this.abort) return;
    const targets = this.oandaTargets();
    if (targets.length === 0) return; // no source configured — seeded prices stay
    const controller = new AbortController();
    this.abort = controller;
    void this.readOanda(targets, controller);
  }

  private async readOanda(targets: StreamTarget[], controller: AbortController): Promise<void> {
    let opened = false;
    for (const target of targets) {
      if (controller.signal.aborted) return;
      try {
        await this.consumeOanda(target, controller);
        opened = true;
        break;
      } catch {
        if (controller.signal.aborted) return;
        if (target.direct) {
          // Direct path refused (ISP reset / token rejected): remember it and
          // let the worker take the next dials.
          if (target.headers.Authorization) {
            const account = currentOandaAccount();
            if (account) {
              const next = rotateOandaAccount(account) ?? cooldownOandaAccount(account, 60_000);
              if (!next) this.preferWorker = true;
            }
          }
        }
      }
    }
    this.clearOandaTimers();
    if (this.abort === controller) this.abort = null;
    if (this.closedByUser || this.paused) return;
    if (opened) this.oandaAttempt = 0;
    this.scheduleOandaReconnect();
  }

  /** Opens one source and pumps its NDJSON lines until it ends. Throws only
   *  when the connection could not be opened. */
  private async consumeOanda(target: StreamTarget, controller: AbortController): Promise<void> {
    let res: Response;
    try {
      res = await fetch(target.url, { headers: target.headers, signal: controller.signal });
    } catch (err) {
      if (!target.direct) noteRelayFailure("network");
      throw err;
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      if (!target.direct) noteRelayFailure(classifyRelayFailure(res.status, text));
      throw new Error(`OANDA stream error (HTTP ${res.status})`);
    }
    if (!target.direct) noteRelaySuccess();

    this.oandaLastMessageAt = Date.now();
    this.oandaWatchdog = setInterval(() => {
      if (Date.now() - this.oandaLastMessageAt > SILENCE_WATCHDOG_MS) {
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }
    }, 15_000);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      this.oandaLastMessageAt = Date.now();
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(line) as unknown;
        } catch {
          continue; // malformed line — ignore without crashing
        }
        const tick = priceEventToTick(msg);
        if (tick) this.onPrice(tick);
      }
    }
  }

  private scheduleOandaReconnect(): void {
    if (this.closedByUser || this.paused || this.oandaTimer) return;
    if (this.oanda.length === 0) return;
    this.oandaAttempt++;
    const exp = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** (this.oandaAttempt - 1));
    const jitter = (Math.random() * 2 - 1) * 0.2 * exp;
    const delay = Math.max(RECONNECT_BASE_MS, Math.min(RECONNECT_CAP_MS, Math.floor(exp + jitter)));
    this.oandaTimer = setTimeout(() => {
      this.oandaTimer = null;
      this.dialOanda();
    }, delay);
  }

  // ── Binance combined miniTicker ──────────────────────────────────────────

  private dialBinance(): void {
    if (this.closedByUser || this.paused || this.binance.length === 0) return;
    if (this.binanceWs) return;
    const streams = this.binance.map((i) => `${i.toLowerCase()}@miniTicker`).join("/");
    let ws: WebSocket;
    try {
      ws = new WebSocket(
        `${BINANCE_MINI_TICKER}?streams=${streams}`
      );
    } catch {
      this.scheduleBinanceReconnect();
      return;
    }
    this.binanceWs = ws;
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
      this.binanceAttempt = 0;
    });
    ws.addEventListener("message", (ev) => {
      try {
        const frame = JSON.parse(
          typeof ev.data === "string" ? ev.data : ev.data.toString()
        ) as { data?: Record<string, unknown> };
        const d = frame.data;
        if (!d || typeof d.s !== "string") return;
        const mid = Number(d.c);
        if (!Number.isFinite(mid) || mid <= 0) return;
        this.onPrice({
          instrument: d.s.toUpperCase(),
          timestamp: typeof d.E === "number" ? d.E : Date.now(),
          bid: null,
          ask: null,
          mid,
        });
      } catch {
        // malformed frame — ignore
      }
    });
    ws.addEventListener("close", () => {
      if (this.binanceWs === ws) this.binanceWs = null;
      if (!opened) this.reportBinanceBlocked();
      if (this.closedByUser || this.paused) return;
      this.scheduleBinanceReconnect();
    });
    ws.addEventListener("error", () => {});
  }

  private reportBinanceBlocked(): void {
    if (this.binanceBlockedOnce) return;
    this.binanceBlockedOnce = true;
    this.onBinanceBlocked?.([...this.binance]);
  }

  private scheduleBinanceReconnect(): void {
    if (this.closedByUser || this.paused || this.binanceTimer) return;
    if (this.binance.length === 0) return;
    this.binanceAttempt++;
    const exp = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** (this.binanceAttempt - 1));
    const jitter = (Math.random() * 2 - 1) * 0.2 * exp;
    const delay = Math.max(RECONNECT_BASE_MS, Math.min(RECONNECT_CAP_MS, Math.floor(exp + jitter)));
    this.binanceTimer = setTimeout(() => {
      this.binanceTimer = null;
      this.dialBinance();
    }, delay);
  }

  private closeBinance(): void {
    if (!this.binanceWs) return;
    const ws = this.binanceWs;
    this.binanceWs = null;
    try {
      ws.close(1000, "client disconnect");
    } catch {
      // ignore
    }
  }
}
