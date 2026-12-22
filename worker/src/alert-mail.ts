import { ORIGIN } from "./http";

const MAX_LISTED = 20;
// The owner's.
const TIME_ZONE = "Asia/Jakarta";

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
  traffic: number;
};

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

function quantity(count: number, noun: string): string {
  return `${count.toLocaleString("en")} ${noun}${count === 1 ? "" : "s"}`;
}

function time(at: number): string {
  return new Date(at).toLocaleString("en-GB", {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: TIME_ZONE,
  });
}

const NO_MESSAGE = "(no message)";
const ALL_ISSUES = `${ORIGIN}/#/issues/all`;

function link(issue: Waiting): string {
  return `${ORIGIN}/#/issue/${issue.id}`;
}

function since(issue: Waiting): string {
  return issue.regressed_at === null ? `first seen ${time(issue.first_seen)}` : `came back ${time(issue.regressed_at)}`;
}

// No captured text in here: it also goes into the subject.
function summary(issues: Waiting[]): { counts: string; place: string; manyProjects: boolean } {
  const returned = issues.filter((issue) => issue.regressed_at !== null).length;
  const created = issues.length - returned;
  const projects = [...new Set(issues.map((issue) => issue.project_name))];
  const counts = [
    created > 0 && quantity(created, "new issue"),
    returned > 0 && (created > 0 ? `${returned} came back` : `${quantity(returned, "issue")} came back`),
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
  const facts = [
    issue.project_name,
    issue.level,
    quantity(issue.count, "event"),
    since(issue),
    release && `release ${release}`,
    issue.traffic === 1 && "likely bot",
  ];

  return [
    `${issue.regressed_at === null ? "NEW" : "CAME BACK"}  ${title}`,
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
  const [state, color, background] = issue.regressed_at === null ? ["New", "#c43630", "#fdeceb"] : ["Came back", "#92400e", "#fef3c7"];
  const type = safe(issue.type ?? "", 100);
  const release = safe(issue.last_release ?? "", 60);
  const title = `${type && `<span style="color:#c43630">${type}:</span> `}${safe(issue.message, 200) || NO_MESSAGE}`;
  const facts = [
    manyProjects && `<strong style="color:#19191c">${safe(issue.project_name, 100)}</strong>`,
    issue.level === "warning" && "warning",
    quantity(issue.count, "event"),
    since(issue),
    release && `release ${release}`,
    issue.traffic === 1 && "likely bot",
    htmlLink(link(issue), "View issue"),
  ];

  return `<tr><td style="padding:10px 0;border-top:1px solid #e4e4e8;word-break:break-word">
<div style="font-size:15px;line-height:21px;font-weight:600"><span style="padding:1px 6px;border-radius:4px;background:${background};color:${color};font-size:12px">${state}</span> ${title}</div>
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

  // The hidden line is what the inbox shows next to the subject.
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="format-detection" content="telephone=no,date=no,address=no,email=no,url=no"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ooops!</title></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="display:none;max-height:0;overflow:hidden">${preview}</div>
<table ${TABLE} style="max-width:680px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#19191c"><tr><td style="padding:12px 16px">
<table ${TABLE}>
<tr><td style="padding-bottom:10px;font-size:15px;line-height:21px;word-break:break-word"><strong>${counts}</strong> in ${safe(place, 100)}</td></tr>
${issues.slice(0, MAX_LISTED).map((issue) => row(issue, manyProjects)).join("\n")}
${more}</table>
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
