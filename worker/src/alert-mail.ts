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
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: TIME_ZONE, timeZoneName: "short",
  });
}

const NO_MESSAGE = "(no message)";
const ALL_ISSUES = `${ORIGIN}/#/issues/all`;

function link(issue: Waiting): string {
  return `${ORIGIN}/#/issue/${issue.id}`;
}

function since(issue: Waiting): [string, string] {
  return issue.regressed_at === null ? ["First seen", time(issue.first_seen)] : ["Came back", time(issue.regressed_at)];
}

// No captured text in here: it also goes into the subject.
function summary(issues: Waiting[]): { counts: string; place: string } {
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
  };
}

function textIssue(issue: Waiting): string {
  const title = [plain(issue.type ?? "", 100), plain(issue.message, 200) || NO_MESSAGE].filter(Boolean).join(": ");
  const release = plain(issue.last_release ?? "", 60);
  const facts = [
    issue.project_name,
    issue.level,
    quantity(issue.count, "event"),
    since(issue).join(" "),
    release && `release ${release}`,
    issue.traffic === 1 && "likely bot",
  ];

  return [
    `${issue.regressed_at === null ? "NEW" : "CAME BACK"}  ${title}`,
    `  ${facts.filter(Boolean).join(" | ")}`,
    `  ${link(issue)}`,
  ].join("\n");
}

const SANS = "font-family:Inter,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "font-family:'IBM Plex Mono',Menlo,Consolas,monospace";
const TABLE = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

function badge(text: string, color: string, background: string): string {
  return `<span style="display:inline-block;padding:3px 9px;border-radius:99px;background:${background};color:${color};font-size:12px;line-height:16px;font-weight:600">${text}</span>`;
}

function button(url: string, text: string): string {
  return `<a href="${url}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#19191c;color:#ffffff;font-size:14px;line-height:20px;font-weight:600;text-decoration:none">${text}</a>`;
}

function card(issue: Waiting): string {
  const isNew = issue.regressed_at === null;
  const release = safe(issue.last_release ?? "", 60) || "Unknown";
  const name = safe(issue.type ?? "", 100);
  const facts = [["22%", "Events", issue.count.toLocaleString("en")], ["48%", ...since(issue)], ["30%", "Release", release]];

  const badges = [
    isNew ? badge("New", "#c43630", "#fdeceb") : badge("Came back", "#92400e", "#fef3c7"),
    issue.level === "warning" && badge("Warning", "#60616b", "#f1f1f4"),
    issue.traffic === 1 && badge("Likely a bot", "#60616b", "#f1f1f4"),
  ];
  const cells = facts.map(([width, label, value]) =>
    `<td width="${width}" valign="top" style="padding:0 12px 0 0;font-size:14px;line-height:20px;color:#19191c;word-break:break-word"><span style="font-size:12px;color:#60616b">${label}</span><br><span>${value}</span></td>`);
  const type = name
    ? `<div style="${MONO};padding-top:14px;font-size:13px;line-height:18px;color:#c43630;word-break:break-word">${name}</div>`
    : "";

  return `<table ${TABLE} style="margin-bottom:16px;background:#ffffff;border:1px solid #e4e4e8;border-left:4px solid ${isNew ? "#ff675e" : "#f59e0b"};border-radius:12px"><tr><td style="padding:20px 22px 22px">
<table ${TABLE}><tr><td>${badges.filter(Boolean).join(" ")}</td><td align="right" style="font-size:13px;line-height:18px;color:#60616b;word-break:break-word">${safe(issue.project_name, 100)}</td></tr></table>
${type}<div style="padding-top:${name ? 4 : 14}px;font-size:17px;line-height:25px;font-weight:600;color:#19191c;word-break:break-word">${safe(issue.message, 200) || NO_MESSAGE}</div>
<table ${TABLE} style="margin:16px 0 18px"><tr>${cells.join("")}</tr></table>
${button(link(issue), "View issue")}
</td></tr></table>`;
}

function html(issues: Waiting[]): string {
  const { counts, place } = summary(issues);
  const first = issues[0]!;
  const preview = [safe(first.type ?? "", 100), safe(first.message, 200) || NO_MESSAGE].filter(Boolean).join(": ");
  const rest = issues.length - MAX_LISTED;
  const more = rest > 0
    ? `<table ${TABLE}><tr><td align="center" style="padding:4px 0 20px;font-size:14px;line-height:20px;color:#60616b">And ${quantity(rest, "more issue")}<br><br>${button(ALL_ISSUES, "View all issues")}</td></tr></table>`
    : "";

  // The hidden line is what the inbox shows next to the subject.
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="format-detection" content="telephone=no,date=no,address=no,email=no,url=no"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ooops!</title></head>
<body style="margin:0;padding:0;background:#f4f4f6">
<div style="display:none;max-height:0;overflow:hidden">${preview}</div>
<table ${TABLE} style="background:#f4f4f6"><tr><td align="center" style="padding:24px 12px">
<table ${TABLE} style="max-width:600px;text-align:left;${SANS}"><tr><td>
<table ${TABLE} style="margin-bottom:16px;background:#19191c;border-radius:12px"><tr><td style="padding:24px 26px">
<div style="font-size:18px;line-height:24px;font-weight:700;color:#ffffff">Ooops<span style="color:#ff675e">!</span></div>
<div style="padding-top:16px;font-size:26px;line-height:32px;font-weight:700;color:#ffffff">${counts}</div>
<div style="padding-top:4px;font-size:15px;line-height:22px;color:#b9bac4;word-break:break-word">in ${safe(place, 100)}</div>
</td></tr></table>
${issues.slice(0, MAX_LISTED).map(card).join("\n")}
${more}<div style="padding:4px 12px;font-size:12px;line-height:18px;color:#60616b;text-align:center">Resolve an issue after its fix is live. Ooops! writes again only when it comes back.</div>
</td></tr></table>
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
