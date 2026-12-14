// Meteora DLMM liquidity-event detection. The fixtures in tests/fixtures/dlmm-real.json are REAL transactions returned by
// Helius Parsed Events (see the "about" field there); the expected classes and raw amounts below come from the audit of
// those transactions against the pool vault balances.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DLMM_PROGRAM_ID, analyseDlmmTransaction, dlmmCandidateDex, normalizeDlmmEvent, rawToDecimalString, summariseNonEvent } from "../lib/dlmm.js";

const FIX = JSON.parse(readFileSync(new URL("./fixtures/dlmm-real.json", import.meta.url), "utf8")).cases;
const byName = Object.fromEntries(FIX.map(f => [f.case, f]));
export const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
export const SOL = "So11111111111111111111111111111111111111112";
const JITO = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const POOL_JUP_SOL = "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg";
const clone = x => JSON.parse(JSON.stringify(x));
const run = name => analyseDlmmTransaction(byName[name].result, byName[name].pool);

// name -> [class, added, removed, fee_claimed]. Raw base units (JUP 6 decimals, SOL 9, JitoSOL 9, USDC 6).
const EXPECTED = {
  add_by_weight_via_kamino_vault: ["ADD", { [JUP]: "68013387", [SOL]: "216913092" }, {}, {}],
  add_by_strategy2_new_position: ["ADD", { [JUP]: "232055943", [SOL]: "1324872125" }, {}, {}],
  add_only_rebalance_liquidity: ["ADD", { [JUP]: "14744070", [SOL]: "78601761" }, {}, {}],
  add_jup_jitosol: ["ADD", { [JUP]: "188784747", [JITO]: "752232096" }, {}, {}],
  remove_range2_with_fee_claim: ["REMOVE", {}, { [JUP]: "178415980", [SOL]: "24375008604" }, { [JUP]: "1209031", [SOL]: "3403697" }],
  remove_jup_jitosol: ["REMOVE", {}, { [JUP]: "183107899", [JITO]: "560712388" }, {}],
  remove_chunk_1: ["REMOVE", {}, { [SOL]: "264241226" }, { [JUP]: "6620", [SOL]: "32999" }],
  remove_chunk_2: ["REMOVE", {}, { [SOL]: "488956535" }, {}],
  rebalance_remove_then_add2: ["REBALANCE", { [JUP]: "3125545194", [SOL]: "62411940296" }, { [JUP]: "3125545193", [SOL]: "62411940296" }, {}],
  fee_claim_only: ["FEE_CLAIM", {}, {}, { [JUP]: "14744061", [SOL]: "51146640" }],
  swap_only: ["SWAP", {}, {}, {}],
  add_one_side_new_position_a: ["ADD", { [USDC]: "2449968" }, {}, {}],
  add_one_side_new_position_b: ["ADD", { [JUP]: "123949794" }, {}, {}],
  add_liquidity2_plain: ["ADD", { [USDC]: "4999999" }, {}, {}],
  zero_amount_rebalance_call: ["ZERO_AMOUNT", {}, {}, {}],
  zero_amount_rebalance_with_bin_array: ["ZERO_AMOUNT", {}, {}, {}],
  remove_only_rebalance_liquidity: ["REMOVE", {}, { [JUP]: "351", [USDC]: "210033" }, {}],
  remove_liquidity_plain: ["REMOVE", {}, { [JUP]: "265055684", [SOL]: "845481492" }, {}],
  remove_liquidity2_with_fee_claim: ["REMOVE", {}, { [JUP]: "367097931", [SOL]: "419573330" }, { [JUP]: "1104961", [SOL]: "2148084" }],
  rebalance_remove_range2_then_add2: ["REBALANCE", { [JUP]: "2427792855" }, { [JUP]: "2427792889" }, {}]
};

/* ---------------------------------------------------------------- classification of real transactions */

test("fixtures: every audited signature is present and the real audit signatures are unchanged", () => {
  assert.equal(FIX.length, Object.keys(EXPECTED).length);
  assert.equal(byName.add_by_weight_via_kamino_vault.signature, "5JZR3WJXE676od8LymHeJxc7Up4G8WU5zwn4VTVphbDA41Dc98DQH7sVEXzb19ZBq5pa4UmhmFjkLg7P9Qzm5fz2");
  assert.equal(byName.add_by_strategy2_new_position.signature, "3NngbPBrcnXMb2fE7ZxQKm4xtx5pPizxXZa1XUkFU5d9CTdtenpwMpUGeoMSZ5zYf4EP6eodbmS42w8sEPYs7dt2");
  assert.equal(byName.add_only_rebalance_liquidity.signature, "2uDw1Uxfv7VQnAEPHKGZ9o7DukLQ89Ccxz9j5Ae9M71NDdcvyiaVHGdnYejpyajpKWLfv6f6YLzuVSkxE49ubNB8");
  assert.equal(byName.add_jup_jitosol.signature, "5S7VRZRhXrDPGfAJN26PAUhD6xp6kdHWN5V4NimPe25fa3jBHgq1McLLYHvf8xDSABuYMyaNJCL6DFFnctWnHVLR");
  assert.equal(byName.remove_range2_with_fee_claim.signature, "5ZnsQVUH3LqvFuEFRw6NdgbJCZYiPFmZuXCcnKN4EoH5BUvv3FZ6K4Hkcvcgq7cY6JBSuZAt6YdxHYe3Wf3qPAcm");
  assert.equal(byName.remove_jup_jitosol.signature, "5bKJgSYa519e663nwQCFcrnEGrD89ArpfaZ7vgpaGP6kirGhaHutKdb6p4YNQ4XHuihXiCKSAnFRpcea3XVzZabS");
  assert.equal(byName.remove_chunk_1.signature, "27MXATvtbVT2TVxY1uciBbtWTVbd6tQyf5DWRYzug6vktHd8rPG9pBSjnes2fJkJQUe1TTLmazbHXpRQTNicCwWP");
  assert.equal(byName.remove_chunk_2.signature, "35K2S1vCKDokar8oP6QCX2xUEnwFWJRoaJnb9gGzb8KwRjyQgSkZVy9uyGwyysxWnzhiAvuejMXZHgpbsabt4z9K");
  assert.equal(byName.rebalance_remove_then_add2.signature, "39DNeh5EAAL95njvo89GnhBxs25cr8Zo7ncf7Vsmsp3wT7AgyCtD1DrLTpMWt5WXvLjg1Dmn4ndqudv8uGeUemxH");
  assert.equal(byName.fee_claim_only.signature, "5Ds9iXz6wxdMo5tgXwzp39neSbcHec33AvpKuNj9p8qfzr9WY1EqNAaahecjbHoYpCSXVySvigdds5UonVpsn3Mk");
  assert.equal(byName.swap_only.signature, "3Lo4ZmoEcfGQKwbChsXK48ThNkx21o34g9tZEBubyixEf6y5GSedQhp16teFLtEpL7rP4xMqE5w9sbL1KThC9PVb");
  assert.equal(byName.add_by_weight_via_kamino_vault.pool, POOL_JUP_SOL);
});

for (const [name, [cls, added, removed, fee]] of Object.entries(EXPECTED)) {
  test(`real transaction ${name}: ${cls}, exact amounts, verified against the vault balances`, () => {
    const a = run(name);
    assert.equal(a.class, cls);
    assert.equal(a.verified, true, a.issues.join(","));
    assert.deepEqual(a.flows.added, added);
    assert.deepEqual(a.flows.removed, removed);
    assert.deepEqual(a.flows.fee_claimed, fee);
    assert.deepEqual(a.issues, []);
    assert.equal(a.signature, byName[name].signature);
    assert.ok(a.timestamp && Number.isFinite(Date.parse(a.timestamp)) && a.slot > 0);
    // Independent check: the vault balance change taken straight from the transaction metadata equals the instruction-side total.
    const raw = byName[name].result.rawTransaction, keys = raw.transaction.message.accountKeys.map(k => k.pubkey), pool = byName[name].pool;
    const amountOf = (rows, vault) => BigInt(rows.find(b => keys[b.accountIndex] === vault)?.uiTokenAmount.amount ?? 0);
    for (const v of a.vaults) {
      assert.equal(v.match, true);
      assert.equal(String(amountOf(raw.meta.postTokenBalances, v.vault) - amountOf(raw.meta.preTokenBalances, v.vault)), v.delta);
      assert.ok(raw.meta.preTokenBalances.concat(raw.meta.postTokenBalances).some(b => b.owner === pool && keys[b.accountIndex] === v.vault));
    }
  });
}

test("only verified ADD and REMOVE become liquidity events; REBALANCE, FEE_CLAIM, SWAP and zero-amount calls never do", () => {
  const kinds = {};
  for (const f of FIX) {
    const a = analyseDlmmTransaction(f.result, f.pool);
    const ev = normalizeDlmmEvent(a, { pool_address: f.pool, base_token_mint: JUP, quote_token_mint: SOL }, JUP, m => m);
    kinds[a.class] = (kinds[a.class] || 0) + 1;
    if (a.class === "ADD" || a.class === "REMOVE") assert.equal(ev?.category, a.class === "ADD" ? "LP_ADD" : "LP_REMOVE", f.case);
    else assert.equal(ev, null, f.case);
  }
  assert.deepEqual(kinds, { ADD: 7, REMOVE: 7, REBALANCE: 2, FEE_CLAIM: 1, SWAP: 1, ZERO_AMOUNT: 2 });
});

test("fee claims are not removals: a removal with a fee claim reports the fee separately", () => {
  const a = run("remove_range2_with_fee_claim");
  assert.equal(a.class, "REMOVE");
  assert.deepEqual(a.secondary, ["FEE_CLAIM"]);
  assert.equal(a.flows.removed[JUP], "178415980");          // the fee (1,209,031) is not part of it
  assert.equal(a.flows.fee_claimed[JUP], "1209031");
  assert.equal(a.flows.vault_net[JUP], String(-(178415980 + 1209031)));
  const claimAction = a.actions.find(x => x.kind === "claim_fee");
  assert.deepEqual(claimAction.out_of_vaults, { [JUP]: "1209031", [SOL]: "3403697" });
  // a transaction that only claims fees is a FEE_CLAIM and has no event
  const only = run("fee_claim_only");
  assert.equal(only.class, "FEE_CLAIM");
  assert.deepEqual(only.flows.removed, {});
});

test("a pure rebalance (remove then re-add) is not a removal and is not an addition; its net is recorded", () => {
  const a = run("rebalance_remove_then_add2");
  assert.equal(a.class, "REBALANCE");
  assert.deepEqual(a.flows.net_liquidity, { [JUP]: "1" });             // 3,125,545,194 added, 3,125,545,193 removed; SOL nets to zero
  assert.ok(a.actions.filter(x => x.name === "add_liquidity2").length >= 2);
  const ne = summariseNonEvent(a);
  assert.equal(ne.class, "REBALANCE");
  assert.equal(ne.signature, byName.rebalance_remove_then_add2.signature);
  assert.deepEqual(ne.removed, a.flows.removed);
  const b = run("rebalance_remove_range2_then_add2");                   // separate remove and add instructions in one transaction
  assert.equal(b.class, "REBALANCE");
  assert.deepEqual(b.flows.net_liquidity, { [JUP]: "-34" });
});

test("rebalance_liquidity is classified by what it moved, not by its name", () => {
  assert.equal(run("add_only_rebalance_liquidity").class, "ADD");
  assert.equal(run("remove_only_rebalance_liquidity").class, "REMOVE");
  assert.equal(run("rebalance_remove_then_add2").class, "REBALANCE");
  assert.equal(run("zero_amount_rebalance_call").class, "ZERO_AMOUNT");
});

test("zero-amount bot calls move nothing and are ignored", () => {
  for (const name of ["zero_amount_rebalance_call", "zero_amount_rebalance_with_bin_array"]) {
    const a = run(name);
    assert.equal(a.class, "ZERO_AMOUNT");
    assert.equal(a.verified, true);
    assert.deepEqual(a.flows.vault_net, {});
    assert.match(a.reason, /zero-amount/);
  }
});

test("one-sided liquidity instructions are handled (vault is named `reserve`, found by pool ownership)", () => {
  for (const name of ["add_one_side_new_position_a", "add_one_side_new_position_b"]) {
    const a = run(name);
    assert.equal(a.class, "ADD");
    assert.equal(a.verified, true);
    assert.equal(Object.keys(a.flows.added).length, 1);                   // exactly one token
    assert.ok(a.actions.some(x => x.name === "add_liquidity_one_side"));
    const ix = byName[name].result.parsed.instructions.find(i => i.instructionName === "add_liquidity_one_side");
    assert.ok(ix.decoded.accounts.some(x => x.name === "reserve"), "the decoded instruction names the vault `reserve`");
    assert.ok(!ix.decoded.accounts.some(x => x.name === "reserve_x"));
  }
  assert.deepEqual(run("add_one_side_new_position_a").flows.added, { [USDC]: "2449968" });
  assert.deepEqual(run("add_one_side_new_position_b").flows.added, { [JUP]: "123949794" });
});

test("multiple instructions in one transaction: a chunked removal gives two separate events with their own signatures", () => {
  const pool = { pool_address: POOL_JUP_SOL, base_token_mint: JUP, quote_token_mint: SOL };
  const e1 = normalizeDlmmEvent(run("remove_chunk_1"), pool, JUP, m => m), e2 = normalizeDlmmEvent(run("remove_chunk_2"), pool, JUP, m => m);
  assert.notEqual(e1.id, e2.id);
  assert.notEqual(e1.tx_hash, e2.tx_hash);
  assert.equal(e1.category, "LP_REMOVE");
  assert.equal(e2.category, "LP_REMOVE");
  // a transaction with removal + fee claim, and one with a rebalance containing several adds, are each analysed per instruction
  assert.equal(run("remove_liquidity2_with_fee_claim").actions.length >= 2, true);
  assert.equal(run("rebalance_remove_then_add2").actions.filter(x => x.kind === "add").length, 2);
});

test("a liquidity add routed through another program (Kamino vault) is still found and verified", () => {
  const a = run("add_by_weight_via_kamino_vault");
  assert.equal(a.class, "ADD");
  const outer = byName.add_by_weight_via_kamino_vault.result.parsed.instructions;
  assert.ok(outer.some(i => i.programId === DLMM_PROGRAM_ID && i.innerInstructionIndex !== null), "the DLMM instruction is an inner instruction of another program");
});

test("a swap is never counted as liquidity", () => {
  const a = run("swap_only");
  assert.equal(a.class, "SWAP");
  assert.deepEqual(a.flows.added, {});
  assert.deepEqual(a.flows.removed, {});
  assert.notDeepEqual(a.flows.swap_net, {});                              // reserves did move, through the swap
  assert.equal(normalizeDlmmEvent(a, { pool_address: a.pool, base_token_mint: JUP, quote_token_mint: SOL }, JUP, m => m), null);
});

/* ---------------------------------------------------------------- verification and rejection */

test("amounts that do not reconcile with the vault balance change are UNVERIFIED and never an event", () => {
  const f = byName.add_by_weight_via_kamino_vault;
  const tx = clone(f.result);
  const post = tx.rawTransaction.meta.postTokenBalances.find(b => b.owner === f.pool && b.mint === JUP);
  post.uiTokenAmount.amount = String(BigInt(post.uiTokenAmount.amount) + 1n);        // one base unit off
  const a = analyseDlmmTransaction(tx, f.pool);
  assert.equal(a.class, "UNVERIFIED");
  assert.equal(a.verified, false);
  assert.ok(a.issues.includes("vault_balance_does_not_reconcile_with_instruction_transfers"));
  assert.equal(normalizeDlmmEvent(a, { pool_address: f.pool, base_token_mint: JUP, quote_token_mint: SOL }, JUP, m => m), null);
});

test("a Token-2022 style transfer fee (vault receives less than the instruction sent) is UNVERIFIED", () => {
  const f = byName.remove_liquidity_plain;
  const tx = clone(f.result);
  const pre = tx.rawTransaction.meta.preTokenBalances.find(b => b.owner === f.pool && b.mint === SOL);
  pre.uiTokenAmount.amount = String(BigInt(pre.uiTokenAmount.amount) - 5n);
  assert.equal(analyseDlmmTransaction(tx, f.pool).class, "UNVERIFIED");
});

test("a token transfer that the decoder did not report cannot hide: the vault balance disagrees", () => {
  const f = byName.remove_liquidity_plain;
  const tx = clone(f.result);
  const i = tx.parsed.instructions.findIndex(x => /token/i.test(x.programName) && /^transfer/.test(x.instructionName));
  tx.parsed.instructions.splice(i, 1);
  assert.equal(analyseDlmmTransaction(tx, f.pool).class, "UNVERIFIED");
});

test("missing token balances (no rawTransaction) means UNVERIFIED, not guessed", () => {
  const f = byName.remove_liquidity_plain;
  const tx = clone(f.result);
  delete tx.rawTransaction;
  const a = analyseDlmmTransaction(tx, f.pool);
  assert.equal(a.class, "UNVERIFIED");
  assert.ok(a.issues.includes("no_raw_transaction"));
  assert.equal(analyseDlmmTransaction({ signature: "x", parserStatus: "ERROR" }, f.pool).class, "UNVERIFIED");
  assert.equal(analyseDlmmTransaction(null, f.pool).class, "UNVERIFIED");
});

test("a failed transaction is never an event", () => {
  const f = byName.remove_liquidity_plain;
  const tx = clone(f.result);
  tx.parsed.transactionStatus = "FAILED";
  assert.equal(analyseDlmmTransaction(tx, f.pool).class, "FAILED_TX");
  const tx2 = clone(f.result);
  tx2.rawTransaction.meta.err = { InstructionError: [2, "Custom"] };
  assert.equal(analyseDlmmTransaction(tx2, f.pool).class, "FAILED_TX");
});

test("a transaction for another pool is NOT_THIS_POOL", () => {
  const a = analyseDlmmTransaction(byName.remove_liquidity_plain.result, byName.add_jup_jitosol.pool);
  assert.equal(a.class, "NOT_THIS_POOL");
  assert.equal(a.verified, false);
  assert.match(a.reason, /different pool/);
});

test("a liquidity instruction that moves tokens the wrong way is UNVERIFIED", () => {
  const f = byName.add_liquidity2_plain;
  const tx = clone(f.result);
  const ix = tx.parsed.instructions.find(i => i.instructionName === "add_liquidity2");
  ix.instructionName = "remove_liquidity2";                                   // the transfers go INTO the vault
  const a = analyseDlmmTransaction(tx, f.pool);
  assert.equal(a.class, "UNVERIFIED");
  assert.ok(a.issues.includes("instruction_moved_tokens_in_an_unexpected_direction"));
});

/* ---------------------------------------------------------------- event shape, amounts, USD, evidence */

const POOL = { pool_address: POOL_JUP_SOL, pool_name: "JUP / SOL", dex: "meteora", base_token_mint: JUP, quote_token_mint: SOL };
const sym = m => ({ [JUP]: "JUP", [SOL]: "SOL" }[m] ?? null);

test("event record: signature, timestamp, pool, amounts, instructions and vault evidence are preserved", () => {
  const f = byName.add_by_weight_via_kamino_vault;
  const ev = normalizeDlmmEvent(run("add_by_weight_via_kamino_vault"), POOL, JUP, sym);
  assert.equal(ev.category, "LP_ADD");
  assert.equal(ev.tx_hash, f.signature);
  assert.equal(ev.id, `dlmm_${f.signature}_${POOL_JUP_SOL}`);
  assert.equal(ev.timestamp, "2026-12-14T07:05:50.000Z");
  assert.equal(ev.block_number, f.result.parsed.slot);
  assert.equal(ev.pool_address, POOL_JUP_SOL);
  assert.equal(ev.wallet, f.result.parsed.feePayer);
  assert.equal(ev.base_token_address, JUP);
  assert.equal(ev.base_symbol, "JUP");
  assert.equal(ev.base_amount, 68.013387);
  assert.equal(ev.base_amount_raw, "68013387");
  assert.equal(ev.quote_amount, 0.216913092);
  assert.equal(ev.quote_amount_raw, "216913092");
  assert.equal(ev.investigated_role, "base");
  assert.equal(ev.investigated_amount, 68.013387);
  assert.equal(ev.other_amount, 0.216913092);
  assert.equal(ev.involves_investigated_mint, true);
  assert.match(ev.source, /Helius/);
  assert.equal(ev.verification, "vault_balance_reconciled");
  const evd = ev.evidence;
  assert.equal(evd.program_id, DLMM_PROGRAM_ID);
  assert.ok(evd.instructions.some(i => i.name === "add_liquidity_by_weight" && i.into_vaults[JUP] === "68013387"));
  assert.deepEqual(evd.liquidity_flow_raw, { [JUP]: "68013387", [SOL]: "216913092" });
  assert.equal(evd.vault_check.length, 2);
  assert.ok(evd.vault_check.every(v => v.match && v.delta === v.via_instructions));
});

test("USD value is unavailable, never zero and never estimated", () => {
  for (const name of ["add_by_weight_via_kamino_vault", "remove_range2_with_fee_claim", "add_jup_jitosol"]) {
    const ev = normalizeDlmmEvent(run(name), { ...POOL, pool_address: byName[name].pool, quote_token_mint: name === "add_jup_jitosol" ? JITO : SOL }, JUP, sym);
    assert.equal(ev.usd_value, null);
    assert.equal(ev.usd_value_status, "unavailable");
    assert.match(ev.usd_value_note, /No reliable USD valuation/);
  }
});

test("a one-sided event that does not move the investigated token says so", () => {
  const ev = normalizeDlmmEvent(run("remove_chunk_1"), POOL, JUP, sym);           // only SOL left the pool
  assert.equal(ev.category, "LP_REMOVE");
  assert.equal(ev.investigated_amount, 0);
  assert.equal(ev.involves_investigated_mint, false);
  assert.equal(ev.quote_amount_raw, "264241226");
  assert.equal(ev.base_amount_raw, "0");
});

test("a removal reports the liquidity removed, not the fee claimed with it", () => {
  const ev = normalizeDlmmEvent(run("remove_range2_with_fee_claim"), POOL, JUP, sym);
  assert.equal(ev.base_amount_raw, "178415980");
  assert.equal(ev.quote_amount_raw, "24375008604");
  assert.deepEqual(ev.evidence.other_flows_in_same_transaction.fee_claimed, { [JUP]: "1209031", [SOL]: "3403697" });
  assert.deepEqual(ev.evidence.also_in_transaction, ["FEE_CLAIM"]);
});

test("rawToDecimalString is exact beyond 2^53 and for negatives", () => {
  assert.equal(rawToDecimalString(62411940296n, 9), "62.411940296");
  assert.equal(rawToDecimalString(9007199254740993n, 0), "9007199254740993");
  assert.equal(rawToDecimalString(-1500n, 3), "-1.5");
  assert.equal(rawToDecimalString(5n, 6), "0.000005");
});

test("DLMM candidates: Meteora DLMM yes, DAMM and other DEXs no (on-chain ownership still decides)", () => {
  assert.equal(dlmmCandidateDex("meteora"), true);
  assert.equal(dlmmCandidateDex("Meteora-DLMM"), true);
  assert.equal(dlmmCandidateDex("meteora-damm-v2"), false);
  assert.equal(dlmmCandidateDex("meteora_damm_v1"), false);
  assert.equal(dlmmCandidateDex("orca"), false);
  assert.equal(dlmmCandidateDex("pumpswap"), false);
  assert.equal(dlmmCandidateDex(null), false);
});
