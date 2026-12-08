import { describe, it, expect } from "vitest";
import { CandleAggregator, type Candle } from "@traderkomak/shared";
import { mergeInProgressCandle } from "@/stores/market";

const bucket = 1_700_000_040; // divisible by 60 → a real 1m grid boundary

describe("mergeInProgressCandle (hidden-tab live-candle recovery)", () => {
  it("keeps the authoritative wick when a resumed aggregator only saw part of the bucket", () => {
    // Before the pause: REST/history knows the bucket opened at 95 and traded
    // as high as 100 and as low as 90.
    const known: Candle = { time: bucket, open: 95, high: 100, low: 90, close: 97 };
    // After resume the fresh aggregator only saw prices 95..96 — a narrower bar.
    const resumed: Candle = { time: bucket, open: 95, high: 96, low: 94.5, close: 96 };

    const merged = mergeInProgressCandle(known, resumed);

    // The wick must never shrink; the close follows the newest observation.
    expect(merged).toEqual({ time: bucket, open: 95, high: 100, low: 90, close: 96 });
  });

  it("preserves the real open over a live single-tick (doji) body", () => {
    const known: Candle = { time: bucket, open: 95, high: 99, low: 92, close: 97 };
    const firstTick: Candle = { time: bucket, open: 96, high: 96, low: 96, close: 96 };

    expect(mergeInProgressCandle(known, firstTick)).toEqual({
      time: bucket,
      open: 95,
      high: 99,
      low: 92,
      close: 96,
    });
  });

  it("adopts a real candle's open over a flat synthetic carry-forward", () => {
    const flat: Candle = { time: bucket, open: 50, high: 50, low: 50, close: 50 };
    const real: Candle = { time: bucket, open: 48, high: 51, low: 47, close: 49 };

    expect(mergeInProgressCandle(flat, real)).toEqual(real);
  });

  it("grows (never shrinks) the range across successive resumed ticks", () => {
    // End-to-end: a seeded aggregator is paused, then a partial tick arrives.
    const agg = new CandleAggregator("1m");
    const seeded: Candle = { time: bucket, open: 95, high: 100, low: 90, close: 97 };
    agg.seed(seeded);

    const tick = agg.apply({
      instrument: "XAU_USD",
      timestamp: (bucket + 30) * 1000,
      bid: null,
      ask: null,
      mid: 96,
    });
    expect(tick).not.toBeNull();

    const merged = mergeInProgressCandle(seeded, tick!.candle);
    expect(merged.high).toBe(100);
    expect(merged.low).toBe(90);
    expect(merged.close).toBe(96);
  });
});
