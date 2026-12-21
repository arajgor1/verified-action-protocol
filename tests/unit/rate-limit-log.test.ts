import assert from "node:assert/strict";
import { test } from "node:test";
import { RateLimitLog } from "@verified-action-protocol/api";

test("rate-limited requests are recorded once per principal per window, with the suppressed count", () => {
  const log = new RateLimitLog(60_000);
  const t0 = 1_000_000;
  assert.equal(log.shouldRecord("agent-a", t0), 0, "the first rejection in a window is recorded");
  for (let i = 1; i <= 50; i++) assert.equal(log.shouldRecord("agent-a", t0 + i * 100), null, "later rejections in the window are not");
  assert.equal(log.shouldRecord("agent-b", t0 + 200), 0, "principals are counted separately");
  assert.equal(log.shouldRecord("agent-a", t0 + 60_000), 50, "the next window's row carries the suppressed count");
  assert.equal(log.shouldRecord("agent-a", t0 + 60_001), null);
});
