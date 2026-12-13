// Process-wide CoinGecko usage protection.
//
// WHAT THIS IS, AND WHAT IT IS NOT
//   * The daily counter lives in process memory. It is NOT persistent: any restart (deploy, crash, Render spin-down) resets it
//     to zero. See the README section "Usage protection" for the consequences and the mitigation.
//   * The monthly allowance check (optional) reads CoinGecko's own account-level counter through /key. That counter lives at
//     the provider, so it survives restarts and also reflects every other use of the account.
//
// ACCOUNTING MODEL (daily)
//   hard counter  Every request that actually leaves the process is counted once, at the send point inside cg() (recordSend).
//                 It is never decremented, whatever happens to the request afterwards (provider error, timeout, abort, retry).
//   reservation   Before an investigation or a token lookup starts, its worst-case number of calls is reserved (admit). While
//                 the work runs, the reservation still holds the calls it has NOT yet sent. When the work settles, only that
//                 unsent remainder is released. Calls already sent stay in the hard counter, so they can never be refunded.
//   admission     allowed only if  sentToday + unsent part of open reservations + requested units  <= dailyCap.
//   kill-switch   beforeSend() refuses any request once sentToday has reached dailyCap, whatever the reservations say.
//   crash         A reservation that is never settled keeps holding its unsent calls (conservative). If the whole process dies,
//                 all state is lost; see the restart note above.
//
// MONTHLY ALLOWANCE (optional, monthlyReserve > 0)
//   /key is read at most every keyRefreshMs. The estimate of remaining credits is: the last reported remaining value, minus
//   every request this process sent since that read was requested (the /key read itself included, because it may cost a
//   credit), minus a safety margin for provider lag. Admission also subtracts the unsent part of open reservations and the
//   requested units, and requires the result to stay at or above monthlyReserve. If /key cannot be read and the last good
//   reading is older than keyMaxStaleMs (or there is none), admission is refused (fail closed).
import { AsyncLocalStorage } from "node:async_hooks";

export class UsageCapError extends Error {
  constructor(message, { reason, retryAfterSeconds }) {
    super(message);
    this.name = "UsageCapError";
    this.statusCode = 503;
    this.reason = reason;                       // daily_cap | monthly_reserve | monthly_unverified
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

const utcDay = ms => new Date(ms).toISOString().slice(0, 10);
const secondsToNextUtcMidnight = ms => {
  const d = new Date(ms);
  return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - ms) / 1000;
};
const wholeCount = v => typeof v === "number" && Number.isInteger(v) && v >= 0;

export function createUsageCap({
  dailyCap = 5000,                 // 0 disables the daily cap
  monthlyReserve = 0,              // 0 disables the monthly allowance check
  keyRefreshMs = 600_000,          // how often /key may be read
  keyMaxStaleMs = 1_800_000,       // a /key reading older than this is not trusted
  keyRetryMs = 30_000,             // pause after a failed /key read
  keyLagMargin = 100,              // credits assumed spent that the provider counter may not show yet
  monthlyRetryAfterSeconds = 3600,
  unverifiedRetryAfterSeconds = 60,
  fetchKey,                        // async () => parsed /key response; it must send through cg() so it is counted
  now = Date.now,
  log = () => {}
} = {}) {
  const als = new AsyncLocalStorage();
  const open = new Set();
  let day = utcDay(now()), daySent = 0, hardTotal = 0, announced = 0;
  let key = null, keyInflight = null, keyFailedAt = 0, keyLastProblem = null;

  const dailyEnabled = dailyCap > 0;
  const monthlyEnabled = monthlyReserve > 0;

  function roll() {
    const d = utcDay(now());
    if (d !== day) { day = d; daySent = 0; announced = 0; }
  }
  const unsentHeld = () => { let n = 0; for (const r of open) n += Math.max(0, r.units - r.sent); return n; };
  const dailyError = () => new UsageCapError(
    "The daily CoinGecko usage limit of this deployment has been reached. Try again after 00:00 UTC.",
    { reason: "daily_cap", retryAfterSeconds: secondsToNextUtcMidnight(now()) });

  /** Called at the send point, before the request leaves. Throws when the hard daily limit is reached; nothing is sent then. */
  function beforeSend() {
    roll();
    if (dailyEnabled && daySent >= dailyCap) throw dailyError();
  }
  /** Called at the send point, once the request is really leaving. Counts it, permanently, and attributes it to its reservation. */
  function recordSend() {
    roll();
    daySent++; hardTotal++;
    const r = als.getStore();
    if (r && !r.closed) r.sent++;
    if (dailyEnabled) {
      const pct = Math.floor((daySent / dailyCap) * 100);
      for (const t of [50, 80, 100]) if (pct >= t && announced < t) { announced = t; log(`usage: ${daySent} of ${dailyCap} CoinGecko calls used today (${t}% threshold reached)`); }
    }
  }

  const keyEstimate = () => (key ? key.remaining - (hardTotal - key.hardAtRequest) - keyLagMargin : null);

  async function refreshKey() {
    const t = now();
    if (key && t - key.at < keyRefreshMs) return;
    if (!keyInflight) {
      if (keyFailedAt && t - keyFailedAt < keyRetryMs) return;      // back off instead of hammering a failing endpoint
      keyInflight = (async () => {
        const hardAtRequest = hardTotal;
        try {
          const data = await fetchKey();
          let remaining = data?.current_remaining_monthly_calls;
          if (!wholeCount(remaining)) throw new Error("the /key response has no usable current_remaining_monthly_calls");
          const credit = data.monthly_call_credit, used = data.current_total_monthly_calls;
          if (wholeCount(credit) && wholeCount(used)) remaining = Math.min(remaining, Math.max(0, credit - used));   // the lower figure wins
          key = { remaining, at: now(), hardAtRequest };
          keyFailedAt = 0; keyLastProblem = null;
        } catch (e) {
          keyFailedAt = now();
          keyLastProblem = String(e?.message || e).slice(0, 160);
          log(`usage: monthly allowance check could not read /key (${keyLastProblem})`);
        } finally {
          keyInflight = null;
        }
      })();
    }
    await keyInflight;
  }

  /** Synchronous verdict on the monthly allowance, from the data already held. */
  function monthlyVerdict(units) {
    const t = now();
    if (!key || t - key.at > keyMaxStaleMs) {
      throw new UsageCapError("The remaining CoinGecko monthly allowance could not be verified, so no new investigations are started. Try again shortly.",
        { reason: "monthly_unverified", retryAfterSeconds: unverifiedRetryAfterSeconds });
    }
    if (keyEstimate() - unsentHeld() - units < monthlyReserve) {
      throw new UsageCapError("The protected reserve of the CoinGecko monthly allowance has been reached, so no new investigations are started.",
        { reason: "monthly_reserve", retryAfterSeconds: monthlyRetryAfterSeconds });
    }
  }

  /**
   * Reserve `units` calls for one unit of work. Resolves to a reservation, or throws UsageCapError.
   * The final checks run synchronously after any await, so concurrent callers cannot both pass on the same remaining capacity.
   */
  async function admit(units, { label = "work" } = {}) {
    if (!Number.isInteger(units) || units < 1) throw new RangeError("units must be a positive whole number");
    if (monthlyEnabled) await refreshKey();
    roll();
    if (monthlyEnabled) monthlyVerdict(units);
    if (dailyEnabled && daySent + unsentHeld() + units > dailyCap) throw dailyError();
    const reservation = {
      label, units, sent: 0, closed: false,
      /** Close the reservation. Returns what was released: only the calls that were reserved but never sent. */
      settle() {
        if (reservation.closed) return { released: 0, sent: reservation.sent, units };
        reservation.closed = true;
        open.delete(reservation);
        if (reservation.sent > units) log(`usage: ${label} sent ${reservation.sent} calls but had reserved ${units}`);
        return { released: Math.max(0, units - reservation.sent), sent: reservation.sent, units };
      }
    };
    open.add(reservation);
    return reservation;
  }

  return {
    admit, beforeSend, recordSend,
    /** Run fn so that every request it sends is attributed to `reservation`. */
    within: (reservation, fn) => als.run(reservation, fn),
    snapshot() {
      roll();
      return {
        day, daily_cap: dailyCap, sent_today: daySent, hard_total: hardTotal, open_reservations: open.size, unsent_held: unsentHeld(),
        monthly_reserve: monthlyReserve, monthly_estimated_remaining: keyEstimate(), key_age_ms: key ? now() - key.at : null, key_problem: keyLastProblem
      };
    }
  };
}
