// Synthetic agent-fun/replay/v2 check: a coin with broad persistent
// buying must attract a buy; a sharp dump after the fill must attract
// a sell; two identical runs must be byte-identical.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert";

const SOL = 1_000_000_000;
const MINT = "11111111111111111111111111111111";
const K = 30 * SOL * 1.073e15;

function reserves(realSol) {
  const vSol = (30 + realSol) * SOL;
  return {
    virtual_sol_reserves: String(Math.floor(vSol)),
    virtual_token_reserves: String(Math.floor(K / vSol)),
    real_sol_reserves: String(Math.floor(realSol * SOL)),
  };
}

async function runOnce() {
  const bot = spawn("node", ["main.ts"], { stdio: ["pipe", "pipe", "inherit"] });
  const rl = createInterface({ input: bot.stdout });
  const replies = [];
  const waiters = [];
  rl.on("line", (line) => {
    replies.push(line);
    const w = waiters.shift();
    if (w) w(line);
  });
  const nextReply = () =>
    replies.length > 0 && waiters.length === 0 && pending === 0
      ? Promise.resolve(replies[replies.length - 1])
      : new Promise((res) => waiters.push(res));
  let pending = 0;
  let seq = 0;
  const outputs = [];

  async function batch(slot, events, fills, account) {
    const msg = { type: "batch", seq: seq++, slot, events, marks: [], fills, account };
    const p = new Promise((res) => waiters.push(res));
    bot.stdin.write(JSON.stringify(msg) + "\n");
    const line = await p;
    outputs.push(line);
    return JSON.parse(line);
  }

  bot.stdin.write(
    JSON.stringify({
      type: "hello",
      protocol: "agent-fun/replay/v2",
      seed: "1",
      universe: { program: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", quote: "SOL", mayhem: "excluded", exclude_cashback: true, sample: { hash: "sha256", modulus: 16, residue: 15 } },
      capital: { lamports: "10000000000" },
      caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
      latency_slots: 2,
      fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: "5000", priority_fee_lamports: "100000", failed_tx_bps: 200 },
    }) + "\n",
  );

  const empty = { cash_lamports: "10000000000", positions: [] };
  await batch(1000, [{ event: "CreateEvent", mint: MINT, creator: "Creator1111111111111111111111111111", user: "Creator1111111111111111111111111111", ...reserves(0) }], [], empty);

  let real = 0;
  let buyOrder = null;
  let user = 0;
  for (let slot = 1001; slot <= 1040 && !buyOrder; slot++) {
    const events = [];
    for (let i = 0; i < 2; i++) {
      real += 0.4;
      events.push({
        event: "TradeEvent", mint: MINT, is_buy: true,
        sol_amount: String(0.4 * SOL), token_amount: "1000000000",
        user: `Buyer${user++}xxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 32),
        creator: "Creator1111111111111111111111111111", ...reserves(real),
      });
    }
    const reply = await batch(slot, events, [], empty);
    buyOrder = reply.orders.find((o) => o.side === "buy") ?? null;
    if (buyOrder) var buySlot = slot;
  }
  assert(buyOrder, "expected a buy order on broad persistent buying");
  assert(Number(buyOrder.quote_lamports) >= 10_000_000, "buy must clear 0.01 SOL");
  assert(Number(buyOrder.quote_lamports) <= real * SOL * 0.01, "buy must respect 1% reserve cap");

  // Fill the buy, then dump the curve hard; expect a sell.
  const price = ((30 + real) * SOL) / (K / ((30 + real) * SOL));
  const tokens = Math.floor(Number(buyOrder.quote_lamports) / price);
  const held = {
    cash_lamports: String(10 * SOL - Number(buyOrder.quote_lamports)),
    positions: [{ mint: MINT, token_amount: String(tokens), cost_lamports: buyOrder.quote_lamports }],
  };
  const fill = [{
    client_id: buyOrder.client_id, mint: MINT, side: "buy", status: "filled",
    reason: null, decided_slot: buySlot, slot: buySlot + 2,
    quote_lamports: buyOrder.quote_lamports, token_amount: String(tokens),
    fee_lamports: "0", tx_fee_lamports: "105000", fee_fallback: false,
  }];
  let sellOrder = null;
  for (let slot = buySlot + 3; slot <= buySlot + 30 && !sellOrder; slot++) {
    real = Math.max(0.5, real - 1.2);
    const events = [{
      event: "TradeEvent", mint: MINT, is_buy: false,
      sol_amount: String(1.2 * SOL), token_amount: "1000000000",
      user: `Seller${slot}xxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 32),
      creator: "Creator1111111111111111111111111111", ...reserves(real),
    }];
    const reply = await batch(slot, events, slot === buySlot + 3 ? fill : [], held);
    sellOrder = reply.orders.find((o) => o.side === "sell") ?? null;
  }
  assert(sellOrder, "expected a sell order after the dump");
  assert.equal(sellOrder.token_amount, String(tokens), "sell must close the full position");

  bot.stdin.write(JSON.stringify({ type: "done", seq: seq++, reason: "end_of_data", account: held }) + "\n");
  bot.stdin.end();
  await new Promise((res) => bot.on("close", res));
  return outputs.join("\n");
}

const a = await runOnce();
const b = await runOnce();
assert.equal(a, b, "identical input must give byte-identical output");
console.log("synthetic ok: buy on confirmed flow, sell on dump, deterministic");
