import test from "node:test";
import assert from "node:assert/strict";
import { fixLabel, fixRef, fixUrl, ignoreBody, ignoredUntil, resolvedAfter } from "../../../dashboard/triage.js";
import { interval } from "../../../dashboard/time.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

test("the address of a GitHub page becomes a reference that opens the same page", () => {
  for (const [text, ref, url] of [
    ["https://github.com/owner/repo.js/pull/12/files#diff-1", "owner/repo.js#12", "https://github.com/owner/repo.js/issues/12"],
    [" github.com/owner/repo/issues/7?x=1 ", "owner/repo#7", "https://github.com/owner/repo/issues/7"],
    [`https://www.github.com/owner/repo/commit/${SHA.toUpperCase()}`, `owner/repo@${SHA}`, `https://github.com/owner/repo/commit/${SHA}`],
    ["owner/repo#7", "owner/repo#7", "https://github.com/owner/repo/issues/7"],
    [SHA, SHA, null],
    ["https://evil.test/github.com/owner/repo/pull/1", "https://evil.test/github.com/owner/repo/pull/1", null],
    [`https://github.com/owner/repo/pull/12/commits/${SHA}`, `owner/repo@${SHA}`, `https://github.com/owner/repo/commit/${SHA}`],
    ["https://github.com/owner/repo/issues/12-34", "https://github.com/owner/repo/issues/12-34", null],
    ["https://github.com/owner/repo/commit/main", "https://github.com/owner/repo/commit/main", null],
    ["owner/..#12", "owner/..#12", null],
    ["  ", null, null],
  ]) {
    assert.equal(fixRef(text), ref);
    assert.equal(fixUrl(ref), url);
  }

  assert.equal(fixLabel(`owner/repo@${SHA}`), "owner/repo@0123456");
  assert.equal(fixLabel(SHA), "0123456");
  assert.equal(fixLabel("owner/repo#1234567890"), "owner/repo#1234567890");
});

test("an ignored issue says how long", () => {
  const issue = { status: "ignored", count: 40, ignore_until: null, ignore_count: null };
  assert.equal(ignoredUntil(issue), "");
  assert.equal(ignoredUntil({ ...issue, ignore_count: 1140 }), `for ${(1100).toLocaleString()} more events`);
  assert.equal(ignoredUntil({ ...issue, ignore_count: 41 }), "for 1 more event");
  assert.equal(ignoredUntil({ ...issue, ignore_until: Date.now() - 1 }), "until the next event");
  assert.match(ignoredUntil({ ...issue, ignore_until: Date.now() + 1e9 }), /^until .*\d/);
  assert.match(ignoredUntil({ ...issue, ignore_until: Date.now() + 1e9, ignore_count: 50 }), /^until .*\d or for 10 more events$/);
  assert.equal(ignoredUntil({ ...issue, status: "open", ignore_count: 41 }), "");
  assert.deepEqual(ignoreBody("forever"), { status: "ignored" });
  assert.deepEqual(ignoreBody("week"), { status: "ignored", ignore_days: 7 });
});

test("an issue resolved before its fix is live says from which release on", () => {
  assert.equal(resolvedAfter({ status: "resolved", resolved_after: "abc1234" }), "in the release after abc1234");
  assert.equal(resolvedAfter({ status: "resolved", resolved_after: null }), "");
  assert.equal(resolvedAfter({ status: "open", resolved_after: "abc1234" }), "");
});

test("the time between two runs reads in its biggest unit", () => {
  assert.deepEqual([5, 60, 90, 1440, 10080].map(interval), ["every 5 minutes", "every hour", "every 90 minutes", "every day", "every 7 days"]);
});
