#!/usr/bin/env python3
"""Pump.fun 6h paper sprint bot: confirmed-momentum entries, mechanical exits.

Protocol agent-fun/replay/v2: harness sends hello, then batch messages (each
with a slot, events, marks, fills, account); we answer every batch with one
reply line carrying orders. Deterministic: no clock, no randomness, sorted
candidate selection.
"""
import sys
import json
from collections import deque

SOL = 1_000_000_000
MAX_POSITIONS = 5


class Coin:
    __slots__ = (
        "mint", "creator", "first_ts", "first_price", "price", "peak_price",
        "real_sol", "trades", "prices", "creator_sold_sol", "complete",
        "entries", "cooldown_until",
    )

    def __init__(self, mint, ts, creator=None):
        self.mint = mint
        self.creator = creator
        self.first_ts = ts
        self.first_price = None
        self.price = None
        self.peak_price = 0.0
        self.real_sol = 0.0
        self.trades = deque()   # (ts, is_buy, sol, user)
        self.prices = deque()   # (ts, price)
        self.creator_sold_sol = 0.0
        self.complete = False
        self.entries = 0
        self.cooldown_until = 0


class Position:
    __slots__ = ("mint", "entry_ts", "entry_price", "entry_reserve",
                 "peak_price", "partial_done", "second_partial_done")

    def __init__(self, mint, ts, price, reserve):
        self.mint = mint
        self.entry_ts = ts
        self.entry_price = price
        self.entry_reserve = reserve
        self.peak_price = price or 0.0
        self.partial_done = False
        self.second_partial_done = False


def price_of(virtual_sol, virtual_token):
    try:
        vs = int(virtual_sol)
        vt = int(virtual_token)
    except (TypeError, ValueError):
        return None
    if vs <= 0 or vt <= 0:
        return None
    return vs / vt


class Bot:
    def __init__(self):
        self.coins = {}
        self.positions = {}       # mint -> Position (our view)
        self.pending = {}         # client_id -> (side, mint)
        self.pending_mints = set()
        self.counter = 0
        self.start_ts = None
        self.now = 0
        self.traded_mints = set()

    def coin(self, mint, ts, creator=None):
        c = self.coins.get(mint)
        if c is None:
            c = Coin(mint, ts, creator)
            self.coins[mint] = c
        elif creator and not c.creator:
            c.creator = creator
        return c

    def next_id(self, side):
        self.counter += 1
        return f"{side}-{self.counter}"

    # ---- market data -------------------------------------------------
    def on_event(self, ev, touched):
        kind = ev.get("event")
        mint = ev.get("mint")
        if not mint:
            return
        ts = int(ev.get("timestamp") or ev.get("block_time") or self.now)
        if kind == "CreateEvent":
            c = self.coin(mint, ts, ev.get("creator") or ev.get("user"))
            p = price_of(ev.get("virtual_sol_reserves"),
                         ev.get("virtual_token_reserves"))
            if p:
                c.price = p
                c.first_price = p
                c.peak_price = p
                c.prices.append((ts, p))
            return
        if kind == "CompleteEvent":
            c = self.coin(mint, ts)
            c.complete = True
            return
        if kind != "TradeEvent":
            return
        c = self.coin(mint, ts, ev.get("creator"))
        p = price_of(ev.get("virtual_sol_reserves"),
                     ev.get("virtual_token_reserves"))
        if p:
            c.price = p
            if c.first_price is None:
                c.first_price = p
            if p > c.peak_price:
                c.peak_price = p
            c.prices.append((ts, p))
        try:
            c.real_sol = int(ev.get("real_sol_reserves") or 0) / SOL
        except (TypeError, ValueError):
            pass
        sol = int(ev.get("sol_amount") or 0) / SOL
        is_buy = bool(ev.get("is_buy"))
        user = ev.get("user") or ""
        c.trades.append((ts, is_buy, sol, user))
        if not is_buy and c.creator and user == c.creator:
            c.creator_sold_sol += sol
        # prune old history (keep 15 minutes)
        cutoff = ts - 900
        while c.trades and c.trades[0][0] < cutoff:
            c.trades.popleft()
        while c.prices and c.prices[0][0] < cutoff:
            c.prices.popleft()
        touched.add(mint)

    def on_mark(self, mark):
        mint = mark.get("mint")
        if not mint:
            return
        c = self.coin(mint, self.now)
        p = price_of(mark.get("virtual_quote_reserves"),
                     mark.get("virtual_token_reserves"))
        if p:
            c.price = p
            if p > c.peak_price:
                c.peak_price = p
        try:
            c.real_sol = int(mark.get("real_quote_reserves") or 0) / SOL
        except (TypeError, ValueError):
            pass

    # ---- stats -------------------------------------------------------
    def window_stats(self, c, span):
        buy_vol = sell_vol = 0.0
        buyers = set()
        n = 0
        biggest_sell = 0.0
        cutoff = self.now - span
        for ts, is_buy, sol, user in c.trades:
            if ts < cutoff:
                continue
            n += 1
            if is_buy:
                buy_vol += sol
                buyers.add(user)
            else:
                sell_vol += sol
                if sol > biggest_sell:
                    biggest_sell = sol
        return buy_vol, sell_vol, len(buyers), n, biggest_sell

    def price_ago(self, c, span):
        target = self.now - span
        best = None
        for ts, p in c.prices:
            if ts <= target:
                best = p
            else:
                break
        return best

    # ---- exits -------------------------------------------------------
    def exit_orders(self, account_positions):
        orders = []
        held = {p["mint"]: p for p in account_positions}
        for mint in list(self.positions):
            if mint not in held:
                del self.positions[mint]
        for mint, acct in held.items():
            c = self.coins.get(mint)
            pos = self.positions.get(mint)
            tokens = int(acct.get("token_amount") or 0)
            cost = int(acct.get("cost_lamports") or 0)
            if tokens <= 0:
                continue
            entry_price = cost / tokens if cost > 0 else None
            if pos is None:
                pos = Position(mint, self.now, entry_price,
                               c.real_sol if c else 0.0)
                self.positions[mint] = pos
            if entry_price:
                pos.entry_price = entry_price
            if not c or not c.price or not pos.entry_price:
                continue
            if c.price > pos.peak_price:
                pos.peak_price = c.price
            gain = c.price / pos.entry_price - 1.0
            peak_gain = pos.peak_price / pos.entry_price - 1.0
            held_for = self.now - pos.entry_ts
            sell_frac = 0.0
            if c.complete:
                sell_frac = 1.0
            elif gain <= -0.20:
                sell_frac = 1.0                      # hard stop
            elif peak_gain >= 0.60 and c.price <= pos.peak_price * 0.78:
                sell_frac = 1.0                      # tight trail on big win
            elif peak_gain >= 0.25 and c.price <= pos.peak_price * 0.84:
                sell_frac = 1.0                      # trailing stop
            elif gain >= 1.20 and not pos.second_partial_done:
                sell_frac = 0.5
                pos.second_partial_done = True
            elif gain >= 0.45 and not pos.partial_done:
                sell_frac = 0.5                      # bank half
                pos.partial_done = True
            elif held_for > 7200:
                sell_frac = 1.0                      # recycle after 2h
            elif held_for > 3000 and gain < 0.05:
                sell_frac = 1.0                      # dead money out
            else:
                buy60, sell60, _, _, _ = self.window_stats(c, 60)
                p60 = self.price_ago(c, 60)
                drop60 = (c.price / p60 - 1.0) if p60 else 0.0
                if gain > 0.02 and sell60 > buy60 * 1.8 and sell60 > 1.0:
                    sell_frac = 1.0                  # distribution into strength
                elif drop60 <= -0.14 and held_for > 120:
                    sell_frac = 1.0                  # momentum break
                elif (pos.entry_reserve > 0 and c.real_sol > 0
                      and c.real_sol < pos.entry_reserve * 0.72):
                    sell_frac = 1.0                  # liquidity draining
            if sell_frac > 0 and mint not in self.pending_mints:
                amount = tokens if sell_frac >= 1.0 else tokens // 2
                if amount > 0:
                    cid = self.next_id("sell")
                    orders.append({
                        "side": "sell", "client_id": cid, "mint": mint,
                        "token_amount": str(amount), "max_slippage_bps": 2500,
                    })
                    self.pending[cid] = ("sell", mint)
                    self.pending_mints.add(mint)
                    if sell_frac >= 1.0:
                        c.cooldown_until = self.now + 600
        return orders

    # ---- entries -----------------------------------------------------
    def entry_score(self, c, relaxed):
        if c.complete or not c.price or c.entries >= 2:
            return None
        if self.now < c.cooldown_until:
            return None
        age = self.now - c.first_ts
        if age < (20 if relaxed else 45):
            return None
        if not (6.0 <= c.real_sol <= 72.0):
            return None
        if c.creator_sold_sol > 0.5:
            return None
        if c.first_price and c.price / c.first_price > 9.0:
            return None
        buy180, sell180, buyers, ntrades, _ = self.window_stats(c, 180)
        buy60, sell60, _, _, biggest_sell60 = self.window_stats(c, 60)
        min_buyers = 5 if relaxed else 8
        min_trades = 8 if relaxed else 12
        if buyers < min_buyers or ntrades < min_trades:
            return None
        total = buy180 + sell180
        if total <= 0 or buy180 / total < (0.55 if relaxed else 0.62):
            return None
        if buy180 < (1.5 if relaxed else 2.5):
            return None
        if biggest_sell60 > max(1.5, buy60 * 0.45):
            return None
        p120 = self.price_ago(c, 120)
        p30 = self.price_ago(c, 30)
        if not p120 or not p30:
            return None
        mom120 = c.price / p120 - 1.0
        mom30 = c.price / p30 - 1.0
        if mom120 < (0.02 if relaxed else 0.08) or mom120 > 1.60:
            return None
        if mom30 < -0.06:
            return None
        # score: momentum quality + flow + breadth, penalise extension
        score = (min(mom120, 0.8) * 2.0
                 + (buy180 / total) * 1.5
                 + min(buyers, 30) / 30.0
                 + min(buy180, 20.0) / 20.0
                 - max(0.0, mom120 - 0.8))
        return score

    def entry_orders(self, touched, account, open_count):
        orders = []
        cash = int(account.get("cash_lamports") or 0) / SOL
        slots = MAX_POSITIONS - open_count
        if slots <= 0 or cash < 0.2:
            return orders
        elapsed = self.now - (self.start_ts or self.now)
        # guardrail: >=20 distinct mints round-tripped; relax late if behind
        relaxed = elapsed > 4 * 3600 and len(self.traded_mints) < 20
        scored = []
        for mint in touched:
            if mint in self.positions or mint in self.pending_mints:
                continue
            c = self.coins.get(mint)
            if c is None:
                continue
            s = self.entry_score(c, relaxed)
            if s is not None:
                scored.append((-s, mint))
        scored.sort()
        for negs, mint in scored[:min(2, slots)]:
            c = self.coins[mint]
            cap = c.real_sol * 0.009          # under 100bps-of-reserve cap
            size = min(0.45, cap, cash * 0.12)
            size *= 0.65 + 0.35 * min(1.0, -negs / 3.0)
            if size < 0.05:
                continue
            lamports = int(size * SOL)
            cid = self.next_id("buy")
            orders.append({
                "side": "buy", "client_id": cid, "mint": mint,
                "quote_lamports": str(lamports), "max_slippage_bps": 1500,
            })
            self.pending[cid] = ("buy", mint)
            self.pending_mints.add(mint)
            c.entries += 1
            cash -= size
        return orders

    # ---- main loop ---------------------------------------------------
    def handle_batch(self, msg):
        events = msg.get("events") or []
        # clock from event timestamps
        for ev in events:
            ts = ev.get("timestamp") or ev.get("block_time")
            if ts:
                ts = int(ts)
                if ts > self.now:
                    self.now = ts
        if self.start_ts is None and self.now:
            self.start_ts = self.now
        for fill in msg.get("fills") or []:
            cid = fill.get("client_id")
            side_mint = self.pending.pop(cid, None)
            if side_mint:
                self.pending_mints.discard(side_mint[1])
            if fill.get("status") == "filled":
                self.traded_mints.add(fill.get("mint"))
                if fill.get("side") == "buy":
                    mint = fill.get("mint")
                    c = self.coins.get(mint)
                    self.positions[mint] = Position(
                        mint, self.now, c.price if c else None,
                        c.real_sol if c else 0.0)
        touched = set()
        for ev in events:
            self.on_event(ev, touched)
        for mark in msg.get("marks") or []:
            self.on_mark(mark)
        account = msg.get("account") or {}
        account_positions = account.get("positions") or []
        orders = self.exit_orders(account_positions)
        open_count = len(account_positions) + sum(
            1 for s, _ in self.pending.values() if s == "buy")
        if len(orders) < 16:
            orders += self.entry_orders(touched, account, open_count)
        return {"type": "reply", "seq": msg.get("seq", 0),
                "orders": orders[:16]}


def main():
    bot = Bot()
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        kind = msg.get("type")
        if kind == "hello":
            continue
        if kind == "done":
            break
        if kind == "batch":
            reply = bot.handle_batch(msg)
            out.write(json.dumps(reply, separators=(",", ":")) + "\n")
            out.flush()


if __name__ == "__main__":
    main()
