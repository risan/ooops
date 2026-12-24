import { timeZone } from "../../instance.mjs";
import { ORIGIN } from "./http";

const MAX_LISTED = 20;

export type Waiting = {
  id: number;
  alert: string;
  project_name: string;
  level: string;
  type: string | null;
  message: string;
  count: number;
  first_seen: number;
  last_release: string | null;
  regressed_at: number | null;
  ignore_ended_at: number | null;
  // A JSON array.
  environments: string;
  traffic: number;
  grown_at: number | null;
  // Events on the day it grew, and on the busiest day of the week before.
  grown_to: number | null;
  grown_from: number | null;
  visits: number | null;
  visits_since: number | null;
};

type State = "new" | "returned" | "unignored" | "growing";

// The latest reason for an alert is the one that the issue waits for.
function stateOf(issue: Waiting): State {
  const { first_seen, regressed_at: returned, ignore_ended_at: unignored, grown_at: grown } = issue;

  if (grown !== null && grown > Math.max(first_seen, returned ?? 0, unignored ?? 0)) {
    return "growing";
  }

  if (unignored !== null && unignored > (returned ?? 0)) {
    return "unignored";
  }

  return returned === null ? "new" : "returned";
}

function oneLine(text: string): string {
  return text.normalize("NFKC").replace(/[\p{C}\p{Z}]+/gu, " ").trim();
}

// Anyone with a public key chooses this text, and mail clients turn even bare
// domains and addresses into links. In the text part brackets prevent that, in
// the HTML part an invisible space does.
export function plain(text: string, max: number, breakLink = "[$&]"): string {
  const cut = [...oneLine(text)].slice(0, max).join("");

  return cut.replace(/(?<=\S)[:@.。](?=\S)/gu, breakLink);
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function safe(text: string, max: number): string {
  // Phones make a call link of seven or more digits.
  return plain(text, max, "$&\u200B")
    .replace(/\d(?:[ ()+./\u200B-]*\d){6,}/g, (digits) => digits.replace(/\d/g, "$&\u200B"))
    .replace(/[&<>"']/g, (character) => ESCAPES[character]!);
}

export function quantity(count: number, noun: string): string {
  return `${count.toLocaleString("en")} ${noun}${count === 1 ? "" : "s"}`;
}

export function time(at: number): string {
  return new Date(at).toLocaleString("en-GB", {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: timeZone,
  });
}

const LABELS: Record<State, { name: string; color: string; background: string }> = {
  new: { name: "New", color: "#c43630", background: "#fdeceb" },
  returned: { name: "Came back", color: "#92400e", background: "#fef3c7" },
  unignored: { name: "Ignore ended", color: "#1e40af", background: "#dbeafe" },
  growing: { name: "Growing", color: "#5b21b6", background: "#ede9fe" },
};
const NO_MESSAGE = "(no message)";
const ALL_ISSUES = `${ORIGIN}/#/issues/all`;

function link(issue: Waiting): string {
  return `${ORIGIN}/#/issue/${issue.id}`;
}

function since(issue: Waiting): string {
  switch (stateOf(issue)) {
    case "growing":
      return `growing since ${time(issue.grown_at!)}`;
    case "returned":
      return `came back ${time(issue.regressed_at!)}`;
    case "unignored":
      return `ignored until ${time(issue.ignore_ended_at!)}`;
    case "new":
      return `first seen ${time(issue.first_seen)}`;
  }
}

function events(issue: Waiting): string {
  if (stateOf(issue) !== "growing" || issue.grown_to === null) {
    // Only when no event came before the client counted visits.
    const visits = issue.visits && issue.visits_since === issue.first_seen ? ` in ${quantity(issue.visits, "page visit")}` : "";

    return quantity(issue.count, "event") + visits;
  }

  return `${quantity(issue.grown_to, "event")} in one day, up from ${(issue.grown_from ?? 0).toLocaleString("en")}`;
}

// Each name is cut by itself, so that a long one does not push the others out.
function environments(issue: Waiting, clean: (text: string, max: number) => string): string {
  return (JSON.parse(issue.environments) as string[]).map((name) => clean(name, 30)).filter(Boolean).join(", ");
}

// No captured text in here: it also goes into the subject.
function summary(issues: Waiting[]): { counts: string; place: string; manyProjects: boolean } {
  const number = (state: State) => issues.filter((issue) => stateOf(issue) === state).length;
  const created = number("new");
  const returned = number("returned");
  const unignored = number("unignored");
  const growing = number("growing");
  const projects = [...new Set(issues.map((issue) => issue.project_name))];
  const counts = [
    created > 0 && quantity(created, "new issue"),
    returned > 0 && (created > 0 ? `${returned} came back` : `${quantity(returned, "issue")} came back`),
    unignored > 0 && (unignored < issues.length ? `${unignored} no longer ignored` : `${quantity(unignored, "issue")} no longer ignored`),
    growing > 0 && (growing < issues.length ? `${growing} growing` : quantity(growing, "growing issue")),
  ];

  return {
    counts: counts.filter(Boolean).join(", "),
    place: projects.length === 1 ? projects[0]! : `${projects.length} projects`,
    manyProjects: projects.length > 1,
  };
}

function textIssue(issue: Waiting): string {
  const title = [plain(issue.type ?? "", 100), plain(issue.message, 200) || NO_MESSAGE].filter(Boolean).join(": ");
  const release = plain(issue.last_release ?? "", 60);
  const seenIn = environments(issue, plain);
  const facts = [
    issue.project_name,
    issue.level,
    events(issue),
    since(issue),
    seenIn && `in ${seenIn}`,
    release && `release ${release}`,
    issue.traffic === 1 && "likely bot",
  ];

  return [
    `${LABELS[stateOf(issue)].name.toUpperCase()}  ${title}`,
    `  ${facts.filter(Boolean).join(" | ")}`,
    `  ${link(issue)}`,
  ].join("\n");
}

const TABLE = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

// The text is never captured text: it could name another address.
function htmlLink(url: string, text: string): string {
  return `<a href="${url}" style="text-decoration:none;color:#c43630;font-weight:600">${text}</a>`;
}

function row(issue: Waiting, manyProjects: boolean): string {
  const { name, color, background } = LABELS[stateOf(issue)];
  const type = safe(issue.type ?? "", 100);
  const release = safe(issue.last_release ?? "", 60);
  const seenIn = environments(issue, safe);
  const title = `${type && `<span style="color:#c43630">${type}:</span> `}${safe(issue.message, 200) || NO_MESSAGE}`;
  const facts = [
    manyProjects && `<strong style="color:#19191c">${safe(issue.project_name, 100)}</strong>`,
    issue.level === "warning" && "warning",
    events(issue),
    since(issue),
    seenIn && `in ${seenIn}`,
    release && `release ${release}`,
    issue.traffic === 1 && "likely bot",
    htmlLink(link(issue), "View issue"),
  ];

  return `<tr><td style="padding:10px 0;border-top:1px solid #e4e4e8;word-break:break-word">
<div style="font-size:15px;line-height:21px;font-weight:600"><span style="padding:1px 6px;border-radius:4px;background:${background};color:${color};font-size:12px">${name}</span> ${title}</div>
<div style="padding-top:3px;font-size:13px;line-height:19px;color:#60616b">${facts.filter(Boolean).join(" &middot; ")}</div>
</td></tr>`;
}

function html(issues: Waiting[]): string {
  const { counts, place, manyProjects } = summary(issues);
  const first = issues[0]!;
  const preview = [safe(first.type ?? "", 100), safe(first.message, 200) || NO_MESSAGE].filter(Boolean).join(": ");
  const rest = issues.length - MAX_LISTED;
  const more = rest > 0
    ? `<tr><td style="padding:10px 0;border-top:1px solid #e4e4e8;font-size:13px;line-height:19px;color:#60616b">And ${quantity(rest, "more issue")} &middot; ${htmlLink(ALL_ISSUES, "View all issues")}</td></tr>`
    : "";

  return page(preview, `<strong>${counts}</strong> in ${safe(place, 100)}`, `${issues.slice(0, MAX_LISTED).map((issue) => row(issue, manyProjects)).join("\n")}
${more}`);
}

// The hidden preview is what the inbox shows next to the subject.
function page(preview: string, heading: string, rows: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="format-detection" content="telephone=no,date=no,address=no,email=no,url=no"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ooops!</title></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="display:none;max-height:0;overflow:hidden">${preview}</div>
<table ${TABLE} style="max-width:680px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#19191c"><tr><td style="padding:12px 16px">
<table ${TABLE}>
<tr><td style="padding-bottom:10px;font-size:15px;line-height:21px;word-break:break-word">${heading}</td></tr>
${rows}</table>
</td></tr></table>
</body></html>`;
}

export function compose(waiting: Waiting[]): { subject: string; text: string; html: string } {
  // A line break in a project name would break the subject.
  const issues = waiting.map((issue) => ({ ...issue, project_name: oneLine(issue.project_name) }));
  const { counts, place } = summary(issues);
  const parts = issues.slice(0, MAX_LISTED).map(textIssue);

  if (issues.length > MAX_LISTED) {
    parts.push(`And ${issues.length - MAX_LISTED} more: ${ALL_ISSUES}`);
  }

  return { subject: `${counts} in ${place}`, text: `${parts.join("\n\n")}\n`, html: html(issues) };
}

export type LateJob = { project_id: number; project_name: string; name: string; every: number; last_at: number };

const UNITS: [number, string][] = [[24 * 60, "day"], [60, "hour"], [1, "minute"]];

function interval(minutes: number): string {
  const [size, name] = UNITS.find(([unit]) => minutes % unit === 0)!;

  return minutes === size ? `every ${name}` : `every ${quantity(minutes / size, name)}`;
}

// The name of a job is captured text, so the subject has only their number.
export function composeJobs(late: LateJob[]): { subject: string; text: string; html: string } {
  const jobs = late.map((job) => ({
    ...job,
    project: oneLine(job.project_name),
    facts: `last good run ${time(job.last_at)}, runs ${interval(job.every)}`,
  }));
  const projects = [...new Set(jobs.map(({ project }) => project))];
  const place = projects.length === 1 ? projects[0]! : `${projects.length} projects`;
  const count = quantity(jobs.length, "job");
  const url = `${ORIGIN}/#/projects`;
  const rows = jobs.map(({ name, project, facts }) => `<tr><td style="padding:10px 0;border-top:1px solid #e4e4e8;word-break:break-word">
<div style="font-size:15px;line-height:21px;font-weight:600">${safe(name, 100)}</div>
<div style="padding-top:3px;font-size:13px;line-height:19px;color:#60616b">${safe(project, 100)} &middot; ${facts} &middot; ${htmlLink(url, "Open projects")}</div>
</td></tr>`);

  return {
    subject: `${count} did not run in ${place}`,
    text: `${jobs.map(({ name, project, facts }) => `${plain(name, 100)}\n  ${project} | ${facts}\n  ${url}`).join("\n\n")}\n`,
    html: page(`${safe(jobs[0]!.name, 100)}: ${jobs[0]!.facts}`, `<strong>${count} did not run</strong>, or did not end well, in ${safe(place, 100)}`, rows.join("\n")),
  };
}

// The title can hold a project name. The detail is our own text only.
export type Problem = { key: string; title: string; detail: string; page: "usage" | "projects" };

// The email about Ooops! itself.
export function composeTrouble(problems: Problem[]): { subject: string; text: string; html: string } {
  const [first, ...rest] = problems.map((problem) => ({ ...problem, title: oneLine(problem.title), url: `${ORIGIN}/#/${problem.page}` }));
  const all = [first!, ...rest];
  const more = rest.length > 0 ? ` (and ${quantity(rest.length, "more problem")})` : "";
  const rows = all.map(({ title, detail, page: name, url }) => `<tr><td style="padding:10px 0;border-top:1px solid #e4e4e8;word-break:break-word">
<div style="font-size:15px;line-height:21px;font-weight:600">${safe(title, 200)}</div>
<div style="padding-top:3px;font-size:13px;line-height:19px;color:#60616b">${detail} ${htmlLink(url, `Open ${name}`)}</div>
</td></tr>`);

  return {
    subject: `${first!.title}${more}`,
    text: `${all.map(({ title, detail, url }) => `${plain(title, 200)}\n  ${detail}\n  ${url}`).join("\n\n")}\n`,
    html: page(first!.detail, "<strong>Ooops! needs your attention</strong>", rows.join("\n")),
  };
}
