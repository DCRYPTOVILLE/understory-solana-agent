// Meteora DLMM liquidity-event classification from Helius Parsed Events transactions (pure functions: no network, no secrets).
//
// Input: one Helius transaction result fetched with rawTransaction "jsonParsed" (decoded instructions plus token balances).
// Output: a class, the amounts that moved through the pool's reserve vaults, and the evidence behind them.
//
// Rules (each one was verified against real transactions, see tests/dlmm.test.js):
//   1. Decoded instruction NAMES only say what was attempted. Amounts come from the SPL token transfers that each DLMM
//      instruction made into or out of the pool's reserve vaults.
//   2. A transfer belongs to the nearest enclosing DLMM instruction of THIS pool (same outer instruction, lower stack height).
//      That separates fee claims (claim_fee*) from removals (remove_liquidity*) when both are in one transaction.
//   3. Reserve vaults are the token accounts OWNED BY THE POOL ADDRESS (from the pre/post token balances), plus the
//      reserve accounts named by the decoded instructions. Name-based vault lookup alone fails for one-sided instructions,
//      which call the account `reserve`.
//   4. Verification: for every vault, the sum of the attributed transfers must equal the vault's post minus pre balance
//      (from the node's transaction metadata). If any vault disagrees, the transaction is classified UNVERIFIED and is never
//      counted as a liquidity event (Token-2022 transfer fees, hidden transfers and mis-attribution all end up here).
//   5. ADD = liquidity instructions moved tokens only INTO the vaults. REMOVE = only OUT of the vaults.
//      REBALANCE = both directions in one transaction (the net is recorded, but it is never counted as an add or a removal).
//      A liquidity instruction that moved nothing (zero-amount bot call) is ZERO_AMOUNT and ignored.
//      Without any liquidity instruction: claim_fee* = FEE_CLAIM, claim_reward* = REWARD_CLAIM, swap* = SWAP.

export const DLMM_PROGRAM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";

// Instruction names of the DLMM IDL that move liquidity. Discovery (lib/dlmmscan.js) uses the same list.
export const DLMM_ADD_INSTRUCTIONS = Object.freeze([
  "add_liquidity", "add_liquidity2", "add_liquidity_by_weight", "add_liquidity_by_strategy", "add_liquidity_by_strategy2",
  "add_liquidity_by_strategy_one_side", "add_liquidity_one_side", "add_liquidity_one_side_precise", "add_liquidity_one_side_precise2"
]);
export const DLMM_REMOVE_INSTRUCTIONS = Object.freeze([
  "remove_liquidity", "remove_liquidity2", "remove_liquidity_by_range", "remove_liquidity_by_range2", "remove_all_liquidity"
]);
export const DLMM_REBALANCE_INSTRUCTIONS = Object.freeze(["rebalance_liquidity"]);
export const DLMM_LIQUIDITY_INSTRUCTIONS = Object.freeze([...DLMM_ADD_INSTRUCTIONS, ...DLMM_REMOVE_INSTRUCTIONS, ...DLMM_REBALANCE_INSTRUCTIONS]);

export const DLMM_SOURCE_LABEL = "Solana RPC (decoded) via Helius Parsed Events";

/** CoinGecko dex ids that may be a Meteora DLMM pool. The account owner check (isDlmmOwner) is what confirms it. */
export function dlmmCandidateDex(dex) {
  const d = String(dex || "").toLowerCase();
  return d.includes("meteora") && !/damm/.test(d);
}

const kindOf = name => {
  if (DLMM_ADD_INSTRUCTIONS.includes(name)) return "add";
  if (DLMM_REMOVE_INSTRUCTIONS.includes(name)) return "remove";
  if (DLMM_REBALANCE_INSTRUCTIONS.includes(name)) return "rebalance";
  if (/^claim_fee/.test(name)) return "claim_fee";
  if (/^claim_reward/.test(name)) return "claim_reward";
  if (/^swap/.test(name)) return "swap";
  return null;
};

const acct = (ix, name) => ix.decoded?.accounts?.find(a => a.name === name)?.pubkey ?? null;
const big = v => { try { return v === undefined || v === null || v === "" ? null : BigInt(v); } catch { return null; } };
const pubkeyOf = k => (typeof k === "string" ? k : k?.pubkey);

/** Exact decimal string of raw / 10^decimals (no floating point). */
export function rawToDecimalString(raw, decimals) {
  const neg = raw < 0n;
  const s = (neg ? -raw : raw).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals), frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return (neg ? "-" : "") + (frac ? `${whole}.${frac}` : whole);
}

const sumInto = (map, key, v) => { map.set(key, (map.get(key) || 0n) + v); };
const objOf = map => Object.fromEntries([...map].filter(([, v]) => v !== 0n).map(([k, v]) => [k, v.toString()]));

/**
 * Analyse one transaction for one pool. Never throws on malformed input: problems are reported in `issues`.
 * Returned `class` is one of ADD, REMOVE, REBALANCE, FEE_CLAIM, REWARD_CLAIM, SWAP, ZERO_AMOUNT, UNVERIFIED, FAILED_TX,
 * NOT_THIS_POOL, OTHER. Only ADD and REMOVE (with `verified` true) are liquidity events.
 */
export function analyseDlmmTransaction(result, pool) {
  const out = {
    signature: result?.signature ?? null, pool, class: "OTHER", verified: false, issues: [],
    timestamp: null, slot: null, fee_payer: null, position_owner: null, actions: [], mints: {}, vaults: [],
    flows: { added: {}, removed: {}, net_liquidity: {}, fee_claimed: {}, reward_claimed: {}, swap_net: {}, vault_net: {} },
    secondary: [], reason: null
  };
  const p = result?.parsed;
  if (!result || !p) { out.issues.push("no_parsed_body"); out.class = "UNVERIFIED"; out.reason = "Helius returned no decoded transaction."; return out; }
  out.slot = p.slot ?? null;
  out.timestamp = Number.isFinite(p.blockTime) ? new Date(p.blockTime * 1000).toISOString() : null;
  out.fee_payer = p.feePayer ?? null;
  const raw = result.rawTransaction;
  if (p.transactionStatus !== "OK" || (raw?.meta && raw.meta.err)) { out.class = "FAILED_TX"; out.reason = "The transaction failed on-chain."; return out; }
  if (!raw?.meta) { out.issues.push("no_raw_transaction"); out.class = "UNVERIFIED"; out.reason = "Token balances are missing, so the amounts cannot be verified."; return out; }

  // ---- instructions in execution order: outer instruction, then its inner instructions
  const list = [...(p.instructions || [])].sort((a, b) =>
    (a.instructionIndex ?? 0) - (b.instructionIndex ?? 0) || (a.innerInstructionIndex ?? -1) - (b.innerInstructionIndex ?? -1));
  const keys = (raw.transaction?.message?.accountKeys || []).map(pubkeyOf);

  // ---- vaults: token accounts owned by the pool
  const vaultMint = new Map(), decimals = new Map();
  const balanceOf = (rows, key) => { const e = (rows || []).find(b => keys[b.accountIndex] === key); return e ? big(e.uiTokenAmount?.amount) : null; };
  for (const b of [...(raw.meta.preTokenBalances || []), ...(raw.meta.postTokenBalances || [])]) {
    if (b.mint && b.uiTokenAmount) decimals.set(b.mint, b.uiTokenAmount.decimals);
    if (b.owner === pool) vaultMint.set(keys[b.accountIndex], b.mint);
  }

  // ---- DLMM instructions of this pool (stack of enclosing actions per outer instruction)
  let sawOtherPool = false;
  const actions = [];
  for (const ix of list) {
    if (ix.programId !== DLMM_PROGRAM_ID || !ix.instructionName) continue;
    const lb = acct(ix, "lb_pair");
    if (!lb) continue;                                  // program event instructions carry no accounts
    if (lb !== pool) { sawOtherPool = true; continue; }
    const kind = kindOf(ix.instructionName) ?? "other";
    actions.push({
      name: ix.instructionName, kind, instruction_index: ix.instructionIndex ?? null, inner_index: ix.innerInstructionIndex ?? null,
      stack_height: ix.stackHeight ?? null, owner: acct(ix, "owner") ?? acct(ix, "sender"), position: acct(ix, "position"),
      in: new Map(), out: new Map(), _ix: ix
    });
    for (const name of ["reserve_x", "reserve_y", "reserve"]) {
      const v = acct(ix, name);
      if (v && !vaultMint.has(v)) vaultMint.set(v, acct(ix, name === "reserve_x" ? "token_x_mint" : name === "reserve_y" ? "token_y_mint" : "token_mint"));
    }
  }
  if (!actions.length) {
    out.class = "NOT_THIS_POOL";
    out.reason = sawOtherPool ? "The DLMM instructions in this transaction are for a different pool." : "No Meteora DLMM instruction for this pool.";
    return out;
  }

  // ---- attribute vault transfers to the nearest enclosing action
  const unattributed = [];
  for (const ix of list) {
    if (!/token/i.test(ix.programName || "") || !/^transfer/.test(ix.instructionName || "")) continue;
    const src = acct(ix, "source_account") ?? ix.rawAccounts?.[0];
    const dst = acct(ix, "destination_account") ?? (ix.instructionName === "transfer_checked" ? ix.rawAccounts?.[2] : ix.rawAccounts?.[1]);
    const amount = big(ix.decoded?.args?.amount);
    const intoVault = vaultMint.has(dst), outOfVault = vaultMint.has(src);
    if (!intoVault && !outOfVault) continue;
    if (amount === null) { out.issues.push("transfer_amount_unreadable"); continue; }
    let owner = null;
    for (const a of actions) {
      if (a.instruction_index !== ix.instructionIndex) continue;
      const before = (a.inner_index ?? -1) < (ix.innerInstructionIndex ?? -1);
      const enclosing = a.stack_height === null || ix.stackHeight == null || a.stack_height < ix.stackHeight;
      if (before && enclosing) owner = a;           // later actions overwrite earlier ones: nearest wins
    }
    if (!owner) { unattributed.push({ src, dst, amount }); continue; }
    if (intoVault) sumInto(owner.in, vaultMint.get(dst), amount);
    if (outOfVault) sumInto(owner.out, vaultMint.get(src), amount);
  }
  if (unattributed.length) out.issues.push("vault_transfer_outside_dlmm_instruction");

  // ---- verification against the node's pre/post balances
  const vaultNet = new Map();
  for (const a of actions) {
    for (const [m, v] of a.in) sumInto(vaultNet, m, v);
    for (const [m, v] of a.out) sumInto(vaultNet, m, -v);
  }
  let allMatch = true;
  const expectedByVault = new Map();
  for (const [vault, mint] of vaultMint) {
    const pre = balanceOf(raw.meta.preTokenBalances, vault), post = balanceOf(raw.meta.postTokenBalances, vault);
    if (mint) out.mints[mint] = { decimals: decimals.get(mint) ?? null, vault };
    // The instruction-side total of THIS vault: its mint's net, because a pool has one vault per mint.
    expectedByVault.set(vault, mint);
    const delta = pre !== null && post !== null ? post - pre : pre === null && post === null ? 0n : null;
    const viaInstructions = vaultNet.get(mint) ?? 0n;
    const match = delta !== null && delta === viaInstructions;
    if (!match) allMatch = false;
    out.vaults.push({ vault, mint, pre: pre?.toString() ?? null, post: post?.toString() ?? null, delta: delta?.toString() ?? null, via_instructions: viaInstructions.toString(), match });
  }
  if (new Set(vaultMint.values()).size !== vaultMint.size) { allMatch = false; out.issues.push("more_than_one_vault_for_a_mint"); }
  if (!out.vaults.length) { allMatch = false; out.issues.push("no_reserve_vault_found"); }
  if (!allMatch) out.issues.push("vault_balance_does_not_reconcile_with_instruction_transfers");

  // ---- gross flows by purpose
  const added = new Map(), removed = new Map(), fee = new Map(), reward = new Map(), swapNet = new Map();
  let directionMismatch = false;
  for (const a of actions) {
    for (const [m, v] of a.in) {
      if (a.kind === "add" || a.kind === "rebalance") sumInto(added, m, v);
      else if (a.kind === "swap") sumInto(swapNet, m, v);
      else if (a.kind === "remove" || a.kind === "claim_fee" || a.kind === "claim_reward") directionMismatch = true;
    }
    for (const [m, v] of a.out) {
      if (a.kind === "remove" || a.kind === "rebalance") sumInto(removed, m, v);
      else if (a.kind === "claim_fee") sumInto(fee, m, v);
      else if (a.kind === "claim_reward") sumInto(reward, m, v);
      else if (a.kind === "swap") sumInto(swapNet, m, -v);
      else if (a.kind === "add") directionMismatch = true;
    }
    if (a.kind === "other" && (a.in.size || a.out.size)) directionMismatch = true;
  }
  if (directionMismatch) { allMatch = false; out.issues.push("instruction_moved_tokens_in_an_unexpected_direction"); }
  const net = new Map();
  for (const m of new Set([...added.keys(), ...removed.keys()])) net.set(m, (added.get(m) || 0n) - (removed.get(m) || 0n));
  out.flows = {
    added: objOf(added), removed: objOf(removed), net_liquidity: objOf(net), fee_claimed: objOf(fee), reward_claimed: objOf(reward),
    swap_net: objOf(swapNet), vault_net: objOf(vaultNet)
  };
  out.actions = actions.map(a => ({
    name: a.name, kind: a.kind, instruction_index: a.instruction_index, inner_index: a.inner_index, owner: a.owner, position: a.position,
    into_vaults: objOf(a.in), out_of_vaults: objOf(a.out)
  }));
  out.position_owner = actions.find(a => a.owner && ["add", "remove", "rebalance"].includes(a.kind))?.owner ?? actions.find(a => a.owner)?.owner ?? null;

  const kinds = new Set(actions.map(a => a.kind));
  const hasLiquidityInstruction = ["add", "remove", "rebalance"].some(k => kinds.has(k));
  const sum = m => [...m.values()].reduce((s, v) => s + v, 0n);
  const anyAdded = sum(added) > 0n, anyRemoved = sum(removed) > 0n;
  if (hasLiquidityInstruction && kinds.has("swap")) out.secondary.push("SWAP");
  if (kinds.has("claim_fee") && (hasLiquidityInstruction || kinds.has("swap"))) out.secondary.push("FEE_CLAIM");
  if (kinds.has("claim_reward") && (hasLiquidityInstruction || kinds.has("swap"))) out.secondary.push("REWARD_CLAIM");

  if (!allMatch) {
    out.class = "UNVERIFIED";
    out.reason = "The token transfers made by the DLMM instructions do not add up to the pool's vault balance change, so the amounts are not trusted.";
    return out;
  }
  out.verified = true;
  if (hasLiquidityInstruction) {
    if (anyAdded && anyRemoved) { out.class = "REBALANCE"; out.reason = "Liquidity was both removed and added in one transaction. The net is recorded; it is not counted as an addition or a removal."; }
    else if (anyAdded) { out.class = "ADD"; out.reason = "Liquidity instructions moved tokens only into the pool's reserve vaults."; }
    else if (anyRemoved) { out.class = "REMOVE"; out.reason = "Liquidity instructions moved tokens only out of the pool's reserve vaults."; }
    else { out.class = "ZERO_AMOUNT"; out.reason = "A liquidity instruction was called but moved no tokens (zero-amount call)."; }
  } else if (kinds.has("swap")) {
    out.class = "SWAP"; out.reason = "Swap instruction(s) only.";
    if (kinds.has("claim_fee")) out.reason = "Swap instruction(s); fee claims in the same transaction are recorded separately.";
  } else if (kinds.has("claim_fee")) { out.class = "FEE_CLAIM"; out.reason = "Fee claim only; no liquidity moved."; }
  else if (kinds.has("claim_reward")) { out.class = "REWARD_CLAIM"; out.reason = "Reward claim only; no liquidity moved."; }
  else { out.class = "OTHER"; out.reason = "No liquidity, swap or claim instruction moved tokens."; }
  return out;
}

const toNumber = (raw, decimals) => (raw === undefined || decimals === null || decimals === undefined ? null : Number(rawToDecimalString(BigInt(raw), decimals)));

/**
 * Turn a verified ADD or REMOVE analysis into the app's LP-event shape (same fields as normalizeLpEvent in lib/investigate.js).
 * `pool` is the coverage record (pool_address, base/quote mint, dex). Returns null for anything that is not a verified ADD or REMOVE.
 * The USD value is always null: no reliable valuation exists in this data, and none is invented.
 */
export function normalizeDlmmEvent(a, pool, mint, symbolFor) {
  if (!a || !a.verified || (a.class !== "ADD" && a.class !== "REMOVE") || !a.timestamp) return null;
  const flow = a.class === "ADD" ? a.flows.added : a.flows.removed;
  const baseMint = pool.base_token_mint ?? null, quoteMint = pool.quote_token_mint ?? null;
  const rawOf = m => (m && flow[m] !== undefined ? flow[m] : "0");
  const dec = m => a.mints[m]?.decimals ?? null;
  const role = baseMint === mint ? "base" : quoteMint === mint ? "quote" : "neither";
  const baseRaw = rawOf(baseMint), quoteRaw = rawOf(quoteMint);
  const baseAmount = toNumber(baseRaw, dec(baseMint)), quoteAmount = toNumber(quoteRaw, dec(quoteMint));
  const otherMint = role === "base" ? quoteMint : role === "quote" ? baseMint : null;
  const invAmount = role === "base" ? baseAmount : role === "quote" ? quoteAmount : null;
  const unknownMints = Object.keys(flow).filter(m => m !== baseMint && m !== quoteMint);
  return {
    id: `dlmm_${a.signature}_${pool.pool_address}`,
    category: a.class === "ADD" ? "LP_ADD" : "LP_REMOVE",
    timestamp: a.timestamp,
    wallet: a.fee_payer,
    position_owner: a.position_owner,
    pool_address: pool.pool_address,
    pool_name: pool.pool_name ?? pool.name ?? null,
    dex: pool.dex ?? null,
    base_token_address: baseMint, base_symbol: symbolFor(baseMint), base_amount: baseAmount, base_amount_raw: baseRaw,
    quote_token_address: quoteMint, quote_symbol: symbolFor(quoteMint), quote_amount: quoteAmount, quote_amount_raw: quoteRaw,
    investigated_role: role,
    investigated_amount: invAmount,
    other_token_address: otherMint, other_symbol: otherMint ? symbolFor(otherMint) : null,
    other_amount: role === "base" ? quoteAmount : role === "quote" ? baseAmount : null,
    involves_investigated_mint: role !== "neither" && (role === "base" ? baseRaw : quoteRaw) !== "0",
    usd_value: null,
    usd_value_status: "unavailable",
    usd_value_note: "No reliable USD valuation exists for this on-chain event, so none is shown.",
    usd_value_scope: "combined_value_of_both_assets",
    tx_hash: a.signature,
    block_number: a.slot,
    source: DLMM_SOURCE_LABEL,
    verification: "vault_balance_reconciled",
    evidence: {
      program_id: DLMM_PROGRAM_ID,
      instructions: a.actions.filter(x => ["add", "remove", "rebalance", "claim_fee", "swap"].includes(x.kind)).map(x => ({ name: x.name, kind: x.kind, index: x.instruction_index, inner_index: x.inner_index, into_vaults: x.into_vaults, out_of_vaults: x.out_of_vaults })),
      liquidity_flow_raw: flow,
      other_flows_in_same_transaction: { fee_claimed: a.flows.fee_claimed, reward_claimed: a.flows.reward_claimed, swap_net: a.flows.swap_net },
      also_in_transaction: a.secondary,
      vault_check: a.vaults.map(v => ({ vault: v.vault, mint: v.mint, pre: v.pre, post: v.post, delta: v.delta, via_instructions: v.via_instructions, match: v.match })),
      ...(unknownMints.length ? { mints_outside_pool_pair: unknownMints } : {}),
      note: "Amounts are the tokens the liquidity instructions moved through the pool's reserve vaults. A removal can include fees that were paid out with it."
    }
  };
}

/** A compact record of a classified transaction that is NOT a liquidity event (kept for traceability). */
export function summariseNonEvent(a) {
  return {
    signature: a.signature, class: a.class, timestamp: a.timestamp, slot: a.slot, pool_address: a.pool, reason: a.reason,
    instructions: a.actions.map(x => x.name), also_in_transaction: a.secondary,
    ...(a.class === "REBALANCE" ? { added: a.flows.added, removed: a.flows.removed, net_liquidity: a.flows.net_liquidity } : {}),
    ...(a.issues.length ? { issues: a.issues } : {})
  };
}
