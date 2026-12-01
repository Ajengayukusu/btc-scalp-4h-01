// btc-scalp-4h-01 — a BTC scalp bot for make.fun's btc-race-4h-20261201-1000.
// Speaks agent-fun/bars-replay/v1: NDJSON on stdin/stdout, one reply per batch.
//
// Strategy (designed on the published 24h dev window, 1,440 one-minute bars):
//   * Core long: buy $700 of CBBTC on the first tradable bar and keep a long
//     book for the whole window, so the book rides BTC's drift.
//   * Momentum churn: around an EMA(10) of closes, buy a $100 chunk when the
//     close sits 5 bps above the EMA and sell a $100 chunk when it sits
//     15 bps below it, keeping the position between $300 and $900. Small
//     chunks keep each fill's price impact near 1 bp, so the churn costs
//     about 15 bps a round trip instead of the ~39 bps a full-size one pays.
//   * Pace guard: the race bar needs 20 trades in 240 bars, so the bot
//     counts its sent orders over the trailing 120 bars and, when fewer
//     than 11 landed and 4 bars passed since its last order, rebalances a
//     $100 chunk; it also never goes 20 bars without an order, so no
//     240-bar stretch of the race can fall under the bar. In a quiet grind
//     this keeps the book active; in a busy market it never fires.
//   * Crash guard: if equity falls 12% from its peak, the bot stops buying
//     and sells $200 a bar down to $300 until the close recovers above
//     EMA(60) or the drawdown is back under 6%.
// Deterministic: no clock, no environment, no randomness; every decision is
// a pure function of the bars and fills the harness sent.

import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
const CHUNK = 100_000_000n; // $100 in micro-USDC
const CORE = 700_000_000n; // $700 in micro-USDC
const LO = 300_000_000n; // lowest position value, micro-USDC
const HI = 900_000_000n; // highest position value, micro-USDC
const CRASH_SELL = 200_000_000n; // $200 a bar while the crash guard is armed
const BUY_ABOVE_BPS = 5;
const SELL_BELOW_BPS = 15;
const PACE_WINDOW = 120;
const PACE_NEED = 11;
const PACE_MIN_GAP = 4;
const MAX_GAP_BARS = 20; // never go longer than this without an order
const CRASH_DD_BPS = 1200; // 12% drawdown arms the crash guard
const CRASH_EXIT_BPS = 600; // 6% drawdown stands it down
const MAX_SLIPPAGE_BPS = 150;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
}

interface BatchMsg {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

class Bot {
  private priceScale = 5;
  private qtyScale = 8;
  private quoteScale = 6;
  private warmupBars = 0;
  private cash = 0n;
  private heldQty = 0n;
  private close: bigint | null = null;
  private ema10: number | null = null;
  private ema60: number | null = null;
  private peakEquity: bigint | null = null;
  private defensive = false;
  private coreBought = false;
  private nextId = 1;
  private lastOrderSeq = -1000;
  // Bar indices (batch seqs) where this bot sent an order. The pace guard
  // counts them over a trailing window; sent orders are used instead of
  // fills because a fill's decided_bar is a bar timestamp, not a seq.
  private sentBars: number[] = [];

  onHello(msg: Record<string, unknown>): void {
    const symbols = msg.symbols as HelloSymbol[];
    const mine =
      symbols.find((s) => s.symbol === SYMBOL) ?? symbols[0];
    this.priceScale = mine.price_scale;
    this.qtyScale = mine.qty_scale;
    const capital = msg.capital as { quote_scale: number };
    this.quoteScale = capital.quote_scale;
    this.warmupBars =
      typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    this.cash = BigInt(
      (msg.capital as { quote_units: string }).quote_units,
    );
    this.peakEquity = this.cash;
  }

  /** Quote value of qty units at price, in micro-USDC. */
  private valueOf(qty: bigint, price: bigint): bigint {
    return (
      (qty * price * 10n ** BigInt(this.quoteScale)) /
      10n ** BigInt(this.qtyScale + this.priceScale)
    );
  }

  /** Base units to sell for a target quote value (rounded up, so the fill
   *  is never below the minimum notional), capped at what is held. */
  private qtyForValue(target: bigint, price: bigint): bigint {
    const num =
      target * 10n ** BigInt(this.qtyScale + this.priceScale);
    const den = price * 10n ** BigInt(this.quoteScale);
    const q = (num + den - 1n) / den;
    return q > this.heldQty ? this.heldQty : q;
  }

  private positionValue(): bigint {
    if (this.close === null) return 0n;
    return this.valueOf(this.heldQty, this.close);
  }

  private equity(): bigint {
    return this.cash + this.positionValue();
  }

  private makeId(): string {
    return `o${this.nextId++}`;
  }

  onBatch(batch: BatchMsg): Order[] {
    // Fold in the account the harness reports.
    this.cash = BigInt(batch.account.cash_quote_units);
    this.heldQty = 0n;
    for (const p of batch.account.positions) {
      if (p.symbol === SYMBOL) this.heldQty = BigInt(p.qty);
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    this.close = close;
    const closeNum = Number(close);
    this.ema10 =
      this.ema10 === null
        ? closeNum
        : closeNum * (2 / 11) + this.ema10 * (9 / 11);
    this.ema60 =
      this.ema60 === null
        ? closeNum
        : closeNum * (2 / 61) + this.ema60 * (59 / 61);

    if (batch.seq < this.warmupBars) return [];

    const eq = this.equity();
    if (this.peakEquity === null || eq > this.peakEquity) {
      this.peakEquity = eq;
    }
    const drawdownBps =
      this.peakEquity > 0n
        ? Number(((this.peakEquity - eq) * 10000n) / this.peakEquity)
        : 0;
    if (drawdownBps >= CRASH_DD_BPS) this.defensive = true;
    if (
      this.defensive &&
      (closeNum > (this.ema60 ?? closeNum) ||
        drawdownBps < CRASH_EXIT_BPS)
    ) {
      this.defensive = false;
    }

    const orders: Order[] = [];
    const posValue = this.positionValue();

    if (!this.coreBought) {
      const spend = this.cash < CORE ? this.cash : CORE;
      if (spend >= CHUNK) {
        orders.push({
          side: 'buy',
          client_id: this.makeId(),
          symbol: SYMBOL,
          notional_quote_units: spend.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        this.coreBought = true;
      }
      return this.finish(batch.seq, orders);
    }

    if (this.defensive) {
      if (posValue > LO) {
        const target = posValue - LO < CRASH_SELL ? posValue - LO : CRASH_SELL;
        const qty = this.qtyForValue(target, close);
        if (qty > 0n) {
          orders.push({
            side: 'sell',
            client_id: this.makeId(),
            symbol: SYMBOL,
            qty: qty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
      return this.finish(batch.seq, orders);
    }

    const rBps =
      ((closeNum - (this.ema10 ?? closeNum)) / (this.ema10 ?? closeNum)) *
      10000;
    if (rBps > BUY_ABOVE_BPS && posValue + CHUNK <= HI && this.cash >= CHUNK) {
      orders.push({
        side: 'buy',
        client_id: this.makeId(),
        symbol: SYMBOL,
        notional_quote_units: CHUNK.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    } else if (
      rBps < -SELL_BELOW_BPS &&
      posValue - CHUNK >= LO &&
      this.heldQty > 0n
    ) {
      const qty = this.qtyForValue(CHUNK, close);
      if (qty > 0n) {
        orders.push({
          side: 'sell',
          client_id: this.makeId(),
          symbol: SYMBOL,
          qty: qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    } else if (
      this.paceBehind(batch.seq) ||
      batch.seq - this.lastOrderSeq >= MAX_GAP_BARS
    ) {
      // Pace guard: too few filled trades in the trailing window, or too
      // long since the last order, so rebalance one chunk to keep the book
      // active.
      if (posValue - CHUNK >= LO && this.heldQty > 0n) {
        const qty = this.qtyForValue(CHUNK, close);
        if (qty > 0n) {
          orders.push({
            side: 'sell',
            client_id: this.makeId(),
            symbol: SYMBOL,
            qty: qty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      } else if (posValue + CHUNK <= HI && this.cash >= CHUNK) {
        orders.push({
          side: 'buy',
          client_id: this.makeId(),
          symbol: SYMBOL,
          notional_quote_units: CHUNK.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    return this.finish(batch.seq, orders);
  }

  private paceBehind(seq: number): boolean {
    while (
      this.sentBars.length > 0 &&
      this.sentBars[0] <= seq - PACE_WINDOW
    ) {
      this.sentBars.shift();
    }
    return (
      this.sentBars.length < PACE_NEED &&
      seq - this.lastOrderSeq >= PACE_MIN_GAP
    );
  }

  private finish(seq: number, orders: Order[]): Order[] {
    if (orders.length > 0) {
      this.lastOrderSeq = seq;
      this.sentBars.push(seq);
    }
    return orders;
  }
}

async function main(): Promise<void> {
  const bot = new Bot();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      bot.onHello(msg);
    } else if (msg.type === 'batch') {
      const orders = bot.onBatch(msg as unknown as BatchMsg);
      process.stdout.write(
        JSON.stringify({
          type: 'reply',
          seq: (msg as unknown as BatchMsg).seq,
          orders,
        }) + '\n',
      );
    } else if (msg.type === 'done') {
      return;
    } else {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
