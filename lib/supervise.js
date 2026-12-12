// Supervises one unit of cancellable work (an investigation).
//   - At `hardTimeoutMs` the work's AbortSignal is aborted. Well-behaved work then settles quickly with a partial result.
//   - If the work has still not settled `graceMs` later, `result` rejects with a 504 error so the client gets an answer.
//   - `onSettled` runs exactly once, when the underlying work promise settles (not when the timers fire). The caller
//     uses it to release its concurrency slot, so a slot is never freed while the work may still be running.
export function superviseWork({ run, hardTimeoutMs, graceMs, onSettled, timeoutMessage = "The investigation took too long and was stopped. Try a shorter period." }) {
  const controller = new AbortController();
  const state = { hardStopped: false, settled: false };
  const hardTimer = setTimeout(() => { state.hardStopped = true; controller.abort(); }, hardTimeoutMs);
  const work = Promise.resolve().then(() => run(controller.signal));
  const settled = () => { clearTimeout(hardTimer); state.settled = true; onSettled?.(); };
  work.then(settled, settled);

  let giveUpTimer;
  const giveUp = new Promise((_, reject) => {
    giveUpTimer = setTimeout(() => {
      const e = new Error(timeoutMessage);
      e.statusCode = 504;
      reject(e);
    }, hardTimeoutMs + graceMs);
  });
  giveUp.catch(() => {});

  const result = Promise.race([work, giveUp])
    .catch(error => {
      if (state.hardStopped && !error?.statusCode) { error.statusCode = 504; error.message = timeoutMessage; }
      throw error;
    })
    .finally(() => clearTimeout(giveUpTimer));
  return { result, controller, state };
}
