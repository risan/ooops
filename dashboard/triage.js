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

// Which releases count as fixed, for an issue that was resolved before its fix was live.
export function resolvedAfter({ status, resolved_after: release }) {
  return status === "resolved" && release ? "in the release after " + release : "";
}

// The issue comes back with an event, so a time in the past means the next one.
export function ignoredUntil({ status, count, ignore_until: until, ignore_count: limit }) {
  if (status !== "ignored" || (!until && !limit)) {
    return "";
  }

  if (until && until <= Date.now()) {
    return "until the next event";
  }

  const left = Math.max(1, limit - count);
  return [
    until && "until " + new Date(until).toLocaleDateString(),
    limit && `for ${left.toLocaleString()} more ${left === 1 ? "event" : "events"}`,
  ]
    .filter(Boolean)
    .join(" or ");
}

const GITHUB_PAGE =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w-]+\/[\w.-]+)\/(?:(?:pull|issues)\/([1-9]\d*)|commits?\/([a-f0-9]{7,40}))(?=$|[/?#])/i;

// Turns the address of a GitHub page into a short reference. Other text goes to
// the API as it is, which refuses what it does not know.
export function fixRef(text) {
  const address = text.trim();
  // First as a commit: it can also be a page of a pull request.
  const commit = address.replace(/\/pull\/\d+\/commits\//i, "/commit/");
  const [, repo, number, sha] = GITHUB_PAGE.exec(commit) ?? [];

  if (!repo) {
    return address || null;
  }

  return number ? `${repo}#${number}` : `${repo}@${sha.toLowerCase()}`;
}

// A bare commit does not name its repository, so it has no address.
export function fixUrl(ref) {
  const [, repo, mark, target] =
    /^([\w-]+\/(?!\.{1,2}[#@])[\w.-]+)([#@])([a-f0-9]+)$/.exec(ref ?? "") ?? [];

  if (!repo) {
    return null;
  }

  // GitHub sends the number of a pull request on to its own page.
  return `https://github.com/${repo}/${mark === "#" ? "issues" : "commit"}/${target}`;
}

export function fixLabel(ref) {
  return ref.replace(/^(.*@)?([a-f0-9]{7})[a-f0-9]+$/, "$1$2");
}
