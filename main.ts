// Paper-trading bot for the pump.fun replay: momentum with a volume gate,
// hard take-profit / stop-loss / trailing exit, and small size so one bad
// coin cannot sink the run. Deterministic: no clock, no randomness.
// Variant C: tiny size (0.03 SOL) and the fastest exits, spreading
// risk over many coins so fees and one rug cannot dominate.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const P = { spendSol: 0.03, minRealSol: 3, maxRealSol: 90,
  momentum: 0.02, minBuys: 3, buyRatio: 1.1,
  takeProfit: 0.18, stopLoss: 0.08, trail: 0.12, maxHoldSlots: 250 };

interface MintState { prices: number[]; buys: number; sells: number; buySol: number; sellSol: number; lastSlot: number; realSol: number; }
interface Held { entryPrice: number; peak: number; sinceSlot: number; }
const mints = new Map<string, MintState>();
const held = new Map<string, Held>();
const traded = new Set<string>();
let firstSlot = -1;

function priceOf(vq: string, vt: string): number {
  const q = Number(BigInt(vq)) / 1e9; const t = Number(BigInt(vt));
  return t > 0 ? q / t : 0;
}

const bot = {
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const marks = new Map(batch.marks.map((m) => [m.mint, m]));
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      let s = mints.get(ev.mint);
      if (!s) { s = { prices: [], buys: 0, sells: 0, buySol: 0, sellSol: 0, lastSlot: batch.slot, realSol: 0 }; mints.set(ev.mint, s); }
      const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      if (p > 0) { s.prices.push(p); if (s.prices.length > 40) s.prices.shift(); }
      const sol = Number(BigInt(ev.quote_amount)) / 1e9;
      if (ev.is_buy) { s.buys++; s.buySol += sol; } else { s.sells++; s.sellSol += sol; }
      s.lastSlot = batch.slot; s.realSol = Number(BigInt(ev.real_quote_reserves)) / 1e9;
    }
    // exits first
    for (const pos of state.account.positions) {
      const h = held.get(pos.mint); const mark = marks.get(pos.mint);
      if (!h || !mark) continue;
      const p = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
      if (p <= 0) continue;
      h.peak = Math.max(h.peak, p);
      const ret = p / h.entryPrice - 1;
      const aged = batch.slot - h.sinceSlot > P.maxHoldSlots;
      if (ret >= P.takeProfit || ret <= -P.stopLoss || aged ||
          (ret > 0.15 && p < h.peak * (1 - P.trail))) {
        orders.push({ side: 'sell', mint: pos.mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        held.delete(pos.mint);
      }
    }
    // entries: strongest momentum first, deterministic order
    const open = state.account.positions.length - orders.filter((o) => o.side === 'sell').length;
    const cash = Number(BigInt(state.account.cash_lamports)) / 1e9;
    const explore = batch.slot - firstSlot > 18000 && traded.size < 24;
    const cands: { mint: string; score: number; price: number; realSol: number }[] = [];
    for (const [mint, s] of mints) {
      if (held.has(mint) || s.prices.length < 6 || batch.slot - s.lastSlot > 120) continue;
      const now = s.prices[s.prices.length - 1];
      const then = s.prices[Math.max(0, s.prices.length - 12)];
      const mom = then > 0 ? now / then - 1 : 0;
      const ratio = s.buySol / Math.max(0.001, s.sellSol);
      const strong = mom >= P.momentum && s.buys >= P.minBuys && ratio >= P.buyRatio;
      if (strong || (explore && s.buys >= 8 && ratio >= 1.2 && mom > -0.05))
        cands.push({ mint, score: mom * Math.min(3, ratio), price: now, realSol: s.realSol });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let slots = Math.max(0, 5 - open);
    for (const c of cands) {
      if (slots <= 0 || orders.length >= 12) break;
      const mark = marks.get(c.mint);
      // real reserve estimate from latest event is in marks only when held;
      // size conservatively so the 1%-of-reserve cap rarely binds.
      // cap by 0.8% of real reserve: the harness rejects buys above
      // 1% of it, and rejected orders still cost time in the replay
      const spend = Math.min(P.spendSol, cash * 0.08, c.realSol * 0.008);
      if (spend < 0.03) continue;
      orders.push({ side: 'buy', mint: c.mint,
        quote_lamports: BigInt(Math.floor(spend * 1e9)).toString(), max_slippage_bps: 1200 });
      held.set(c.mint, { entryPrice: c.price, peak: c.price, sinceSlot: batch.slot });
      traded.add(c.mint); slots--;
    }
    return orders;
  },
};
await runBot(bot);
