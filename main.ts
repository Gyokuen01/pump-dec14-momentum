// Pump.fun 6h paper sprint bot: confirmed-momentum entries, mechanical exits.
// Protocol agent-fun/replay/v2: harness sends hello, then batch messages (each
// with a slot, events, marks, fills, account); we answer every batch with one
// reply line carrying orders. Deterministic: no clock, no randomness, sorted
// candidate selection.
import * as readline from "node:readline";

const SOL = 1_000_000_000;
const MAX_POSITIONS = 5;

type Trade = { ts: number; buy: boolean; sol: number; user: string };
type PricePoint = { ts: number; p: number };

interface Coin {
  mint: string;
  creator: string | null;
  firstTs: number;
  firstPrice: number | null;
  price: number | null;
  peakPrice: number;
  realSol: number;
  trades: Trade[];
  prices: PricePoint[];
  creatorSoldSol: number;
  creatorBuySol: number;
  complete: boolean;
  entries: number;
  cooldownUntil: number;
}

interface Position {
  mint: string;
  entryTs: number;
  entryPrice: number | null;
  entryReserve: number;
  peakPrice: number;
  partialDone: boolean;
  secondPartialDone: boolean;
}

function priceOf(virtualSol: unknown, virtualToken: unknown): number | null {
  const vs = Number(virtualSol);
  const vt = Number(virtualToken);
  if (!isFinite(vs) || !isFinite(vt) || vs <= 0 || vt <= 0) return null;
  return vs / vt;
}

class Bot {
  coins = new Map<string, Coin>();
  positions = new Map<string, Position>();
  pending = new Map<string, { side: string; mint: string }>();
  pendingMints = new Set<string>();
  counter = 0;
  startTs: number | null = null;
  now = 0;
  tradedMints = new Set<string>();

  coin(mint: string, ts: number, creator?: string | null): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint, creator: creator ?? null, firstTs: ts, firstPrice: null,
        price: null, peakPrice: 0, realSol: 0, trades: [], prices: [],
        creatorSoldSol: 0, creatorBuySol: 0, complete: false, entries: 0, cooldownUntil: 0,
      };
      this.coins.set(mint, c);
    } else if (creator && !c.creator) {
      c.creator = creator;
    }
    return c;
  }

  nextId(side: string): string {
    this.counter += 1;
    return `${side}-${this.counter}`;
  }

  onEvent(ev: any, touched: Set<string>): void {
    const mint = ev?.mint;
    if (!mint) return;
    const ts = Number(ev.timestamp ?? ev.block_time ?? this.now) || this.now;
    if (ev.event === "CreateEvent") {
      const c = this.coin(mint, ts, ev.creator ?? ev.user);
      const p = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (p) {
        c.price = p;
        c.firstPrice = p;
        c.peakPrice = p;
        c.prices.push({ ts, p });
      }
      return;
    }
    if (ev.event === "CompleteEvent") {
      this.coin(mint, ts).complete = true;
      return;
    }
    if (ev.event !== "TradeEvent") return;
    const c = this.coin(mint, ts, ev.creator);
    const p = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
    if (p) {
      c.price = p;
      if (c.firstPrice === null) c.firstPrice = p;
      if (p > c.peakPrice) c.peakPrice = p;
      c.prices.push({ ts, p });
    }
    c.realSol = Number(ev.real_sol_reserves ?? 0) / SOL;
    const sol = Number(ev.sol_amount ?? 0) / SOL;
    const isBuy = Boolean(ev.is_buy);
    const user = String(ev.user ?? "");
    c.trades.push({ ts, buy: isBuy, sol, user });
    if (c.creator && user === c.creator) { if (isBuy) c.creatorBuySol += sol; else c.creatorSoldSol += sol; }
    const cutoff = ts - 900;
    while (c.trades.length && c.trades[0].ts < cutoff) c.trades.shift();
    while (c.prices.length && c.prices[0].ts < cutoff) c.prices.shift();
    touched.add(mint);
  }

  onMark(mark: any): void {
    const mint = mark?.mint;
    if (!mint) return;
    const c = this.coin(mint, this.now);
    const p = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    if (p) {
      c.price = p;
      if (p > c.peakPrice) c.peakPrice = p;
    }
    c.realSol = Number(mark.real_quote_reserves ?? 0) / SOL;
  }

  windowStats(c: Coin, span: number) {
    let buyVol = 0, sellVol = 0, n = 0, biggestSell = 0;
    const buyers = new Set<string>();
    const cutoff = this.now - span;
    for (const t of c.trades) {
      if (t.ts < cutoff) continue;
      n += 1;
      if (t.buy) { buyVol += t.sol; buyers.add(t.user); }
      else { sellVol += t.sol; if (t.sol > biggestSell) biggestSell = t.sol; }
    }
    return { buyVol, sellVol, buyers: buyers.size, n, biggestSell };
  }

  priceAgo(c: Coin, span: number): number | null {
    const target = this.now - span;
    let best: number | null = null;
    for (const pt of c.prices) {
      if (pt.ts <= target) best = pt.p;
      else break;
    }
    return best;
  }

  exitOrders(accountPositions: any[]): any[] {
    const orders: any[] = [];
    const held = new Map<string, any>();
    for (const p of accountPositions) held.set(p.mint, p);
    for (const mint of [...this.positions.keys()]) {
      if (!held.has(mint)) this.positions.delete(mint);
    }
    for (const [mint, acct] of held) {
      const c = this.coins.get(mint);
      let pos = this.positions.get(mint);
      const tokens = BigInt(acct.token_amount ?? "0");
      const cost = Number(acct.cost_lamports ?? 0);
      if (tokens <= 0n) continue;
      const entryPrice = cost > 0 ? cost / Number(tokens) : null;
      if (!pos) {
        pos = {
          mint, entryTs: this.now, entryPrice,
          entryReserve: c ? c.realSol : 0, peakPrice: c?.price ?? 0,
          partialDone: false, secondPartialDone: false,
        };
        this.positions.set(mint, pos);
      }
      if (entryPrice) pos.entryPrice = entryPrice;
      if (!c || !c.price || !pos.entryPrice) continue;
      if (c.price > pos.peakPrice) pos.peakPrice = c.price;
      const gain = c.price / pos.entryPrice - 1;
      const peakGain = pos.peakPrice / pos.entryPrice - 1;
      const heldFor = this.now - pos.entryTs;
      let sellFrac = 0;
      if (c.complete) sellFrac = 1;
      else if (gain <= -0.08) sellFrac = 1;                    // hard stop
      else if (peakGain >= 0.50 && c.price <= pos.peakPrice * 0.82) sellFrac = 1;
      else if (peakGain >= 0.10 && c.price <= pos.peakPrice * 0.92) sellFrac = 1;
      else if (gain >= 1.20 && !pos.secondPartialDone) {
        sellFrac = 0.5; pos.secondPartialDone = true;
      } else if (gain >= 0.12 && !pos.partialDone) {
        sellFrac = 0.5; pos.partialDone = true;               // bank half
      } else if (heldFor > 7200) sellFrac = 1;                 // recycle 2h
      else if (heldFor > 600 && gain < 0.0) sellFrac = 1;    // dead money
      else {
        const s60 = this.windowStats(c, 60);
        const p60 = this.priceAgo(c, 60);
        const drop60 = p60 ? c.price / p60 - 1 : 0;
        if (gain > 0.02 && s60.sellVol > s60.buyVol * 1.8 && s60.sellVol > 1.0) {
          sellFrac = 1;                                        // distribution
        } else if (drop60 <= -0.14 && heldFor > 120) {
          sellFrac = 1;                                        // momentum break
        } else if (pos.entryReserve > 0 && c.realSol > 0 &&
                   c.realSol < pos.entryReserve * 0.72) {
          sellFrac = 1;                                        // liquidity drain
        }
      }
      if (sellFrac > 0 && !this.pendingMints.has(mint)) {
        const amount = sellFrac >= 1 ? tokens : tokens / 2n;
        if (amount > 0n) {
          const cid = this.nextId("sell");
          orders.push({
            side: "sell", client_id: cid, mint,
            token_amount: amount.toString(), max_slippage_bps: 2500,
          });
          this.pending.set(cid, { side: "sell", mint });
          this.pendingMints.add(mint);
          if (sellFrac >= 1) c.cooldownUntil = this.now + 300;
        }
      }
    }
    return orders;
  }

  entryScore(c: Coin, relaxed: boolean): number | null {
    if (c.complete || !c.price || c.entries >= 3) return null;
    if (this.now < c.cooldownUntil) return null;
    const age = this.now - c.firstTs;
    if (age < (relaxed ? 10 : 30) || age > 600) return null;
    if (!(c.realSol >= 4.0 && c.realSol <= 20.0)) return null;
    if (c.creatorSoldSol > 0.5) return null;
    if (!relaxed && c.creatorBuySol < 0.2) return null;
    if (c.firstPrice && c.price / c.firstPrice > 2.0) return null;
    const s180 = this.windowStats(c, 180);
    const s60 = this.windowStats(c, 60);
    if (s180.buyers < (relaxed ? 4 : 8)) return null;
    if (s180.n < (relaxed ? 6 : 14)) return null;
    const total = s180.buyVol + s180.sellVol;
    if (total <= 0 || s180.buyVol / total < (relaxed ? 0.55 : 0.65)) return null;
    if (s180.buyVol < (relaxed ? 1.0 : 3.0)) return null;
    if (s60.biggestSell > Math.max(1.5, s60.buyVol * 0.45)) return null;
    const p120 = this.priceAgo(c, 120);
    const p30 = this.priceAgo(c, 30);
    if (!p120 || !p30) return null;
    const mom120 = c.price / p120 - 1;
    const mom30 = c.price / p30 - 1;
    if (mom120 < (relaxed ? -0.05 : 0.0) || mom120 > 1.20) return null;
    if (mom30 < 0.04) return null;
    return Math.min(mom120, 0.8) * 2.0
      + (s180.buyVol / total) * 1.5
      + Math.min(s180.buyers, 30) / 30.0
      + Math.min(s180.buyVol, 20.0) / 20.0
      - Math.max(0, mom120 - 0.8);
  }

  entryOrders(touched: Set<string>, account: any, openCount: number): any[] {
    const orders: any[] = [];
    let cash = Number(account?.cash_lamports ?? 0) / SOL;
    const slots = MAX_POSITIONS - openCount;
    if (slots <= 0 || cash < 0.2) return orders;
    const elapsed = this.now - (this.startTs ?? this.now);
    const relaxed = elapsed > 4 * 3600 && this.tradedMints.size < 20;
    const scored: Array<{ neg: number; mint: string }> = [];
    for (const mint of touched) {
      if (this.positions.has(mint) || this.pendingMints.has(mint)) continue;
      const c = this.coins.get(mint);
      if (!c) continue;
      const s = this.entryScore(c, relaxed);
      if (s !== null) scored.push({ neg: -s, mint });
    }
    scored.sort((a, b) => a.neg - b.neg || (a.mint < b.mint ? -1 : 1));
    for (const { neg, mint } of scored.slice(0, Math.min(2, slots))) {
      const c = this.coins.get(mint)!;
      const cap = c.realSol * 0.0098;             // under 100bps-of-reserve cap
      let size = Math.min(0.20, cap, cash * 0.12);
      size *= 0.65 + 0.35 * Math.min(1, -neg / 3.0);
      if (size < 0.05) continue;
      const cid = this.nextId("buy");
      orders.push({
        side: "buy", client_id: cid, mint,
        quote_lamports: String(Math.floor(size * SOL)),
        max_slippage_bps: 1500,
      });
      this.pending.set(cid, { side: "buy", mint });
      this.pendingMints.add(mint);
      c.entries += 1;
      cash -= size;
    }
    return orders;
  }

  handleBatch(msg: any): any {
    const events: any[] = msg.events ?? [];
    for (const ev of events) {
      const ts = Number(ev.timestamp ?? ev.block_time ?? 0);
      if (ts > this.now) this.now = ts;
    }
    if (this.startTs === null && this.now) this.startTs = this.now;
    for (const fill of msg.fills ?? []) {
      const p = this.pending.get(fill.client_id);
      if (p) {
        this.pending.delete(fill.client_id);
        this.pendingMints.delete(p.mint);
      }
      if (fill.status === "filled") {
        this.tradedMints.add(fill.mint);
        if (fill.side === "buy") {
          const c = this.coins.get(fill.mint);
          this.positions.set(fill.mint, {
            mint: fill.mint, entryTs: this.now,
            entryPrice: c?.price ?? null,
            entryReserve: c ? c.realSol : 0,
            peakPrice: c?.price ?? 0,
            partialDone: false, secondPartialDone: false,
          });
        }
      }
    }
    const touched = new Set<string>();
    for (const ev of events) this.onEvent(ev, touched);
    for (const mark of msg.marks ?? []) this.onMark(mark);
    const account = msg.account ?? {};
    const accountPositions: any[] = account.positions ?? [];
    const orders = this.exitOrders(accountPositions);
    const openCount = accountPositions.length +
      [...this.pending.values()].filter((p) => p.side === "buy").length;
    if (orders.length < 16) {
      orders.push(...this.entryOrders(touched, account, openCount));
    }
    return { type: "reply", seq: msg.seq ?? 0, orders: orders.slice(0, 16) };
  }
}

const bot = new Bot();
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.type === "hello") return;
  if (msg.type === "done") { rl.close(); return; }
  if (msg.type === "batch") {
    process.stdout.write(JSON.stringify(bot.handleBatch(msg)) + "\n");
  }
});
