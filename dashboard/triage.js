// The choices of the Ignore menu, with the limits that the API gets for each.
export const ignoreOptions = [
  ["forever", "Forever", {}],
  ["day", "For 1 day", { ignore_days: 1 }],
  ["week", "For 1 week", { ignore_days: 7 }],
  ["month", "For 30 days", { ignore_days: 30 }],
  ["100", "For 100 events", { ignore_events: 100 }],
  ["1000", "For 1,000 events", { ignore_events: 1000 }],
];

export function ignoreBody(choice) {
  return { status: "ignored", ...ignoreOptions.find(([key]) => key === choice)[2] };
}

// The issue comes back with an event, so a time in the past means the next one.
export function ignoredUntil({ status, count, ignore_until: until, ignore_count: limit }) {
  if (status !== "ignored" || (!until && !limit)) {
    return "";
  }

  if (until && until <= Date.now()) {
    return "until the next event";
  }

  if (until) {
    return "until " + new Date(until).toLocaleDateString();
  }

  const left = Math.max(1, limit - count);
  return `for ${left.toLocaleString()} more ${left === 1 ? "event" : "events"}`;
}

// Turns the address of a GitHub page into a short reference. Other text goes to
// the API as it is, which refuses what it does not know.
export function fixRef(text) {
  const [, repo, kind, target] =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues|commit)\/(\w+)/i.exec(
      text.trim(),
    ) ?? [];

  if (!repo) {
    return text.trim() || null;
  }

  return kind.toLowerCase() === "commit" ? `${repo}@${target.toLowerCase()}` : `${repo}#${target}`;
}

// A bare commit does not name its repository, so it has no address.
export function fixUrl(ref) {
  const [, repo, mark, target] = /^([\w.-]+\/[\w.-]+)([#@])([a-f0-9]+)$/.exec(ref ?? "") ?? [];

  if (!repo) {
    return null;
  }

  // GitHub sends the number of a pull request on to its own page.
  return `https://github.com/${repo}/${mark === "#" ? "issues" : "commit"}/${target}`;
}

export function fixLabel(ref) {
  return ref.replace(/^(.*@)?([a-f0-9]{7})[a-f0-9]+$/, "$1$2");
}
