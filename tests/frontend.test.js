// Checks of the dashboard's period controls. public/app.js is a browser module (it needs `document`), so these tests read its
// source, the same approach as the CSP test in tests/security.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("dashboard: the default investigation period is the last 1 hour", () => {
  assert.match(app, /^\s*preset:\s*"1h",/m, "initial state");
  assert.match(app, /^setPreset\("1h"\);/m, "initial period is computed from the same preset");
  assert.ok(!/^setPreset\("7d"\);/m.test(app), "7d is no longer applied at start-up");
});
test("dashboard: every earlier period choice is still offered, plus 1h", () => {
  const list = app.match(/\$\{\[((?:"[\w]+",?\s*)+)\]\.map\(p => `<button type="button" data-preset=/);
  assert.ok(list, "preset button list found");
  assert.deepEqual([...list[1].matchAll(/"(\w+)"/g)].map(m => m[1]), ["1h", "24h", "7d", "30d", "custom"]);
});
test("dashboard: each preset maps to the right length of time, and the 30-day maximum is untouched", () => {
  assert.match(app, /const days = p === "1h" \? 1 \/ 24 : p === "24h" \? 1 : p === "7d" \? 7 : 30;/);
  assert.match(app, /if \(t - f > 30 \* DAY\) return "Trade history requests support at most 30 days per request\.";/);
});
test("dashboard: a note says longer windows on busy tokens may be partial because of retrieval limits", () => {
  const note = app.match(/Longer windows on high-volume tokens may return only partial coverage because of these retrieval limits[^<]*/);
  assert.ok(note, "note present");
  assert.match(note[0], /start with a short window/);
  assert.match(note[0], /Every page states exactly what was covered/);
});
