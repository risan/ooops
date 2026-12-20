"use strict";

let analyticsDays = 30;
let analyticsProject = "";

async function analyticsPage() {
  const pageVersion = routeVersion;
  const content = h("div", { className: "analytics-content", ariaLive: "polite" });
  const projectSelect = h("select", { ariaLabel: "Analytics project" }, h("option", { value: "" }, "All projects"));
  const range = h("div", { className: "analytics-range", role: "group", ariaLabel: "Time range" });
  const refresh = h("button", { type: "button", title: "Refresh analytics", ariaLabel: "Refresh analytics" }, icon("refresh"));
  const page = h("div", { className: "analytics-page" },
    h("div", { className: "page-head" }, h("div", {}, h("h1", {}, "Analytics"), h("p", { className: "sub" }, "Retained event trends across your projects.")),
      h("div", { className: "analytics-controls" }, projectSelect, range, refresh)), content);
  let request = 0;

  function current() {
    return pageVersion === routeVersion && page.isConnected;
  }

  async function load() {
    const version = ++request;
    const params = new URLSearchParams({ days: String(analyticsDays) });

    if (analyticsProject) {
      params.set("project_id", analyticsProject);
    }

    content.setAttribute("aria-busy", "true");
    refresh.disabled = true;
    content.replaceChildren(h("div", { className: "card analytics-loading", role: "status" }, "Gathering your insights…"));

    for (const button of range.children) {
      button.setAttribute("aria-pressed", String(Number(button.dataset.days) === analyticsDays));
    }

    try {
      const data = await api("GET", `/api/admin/analytics?${params}`);

      if (current() && version === request) {
        content.replaceChildren(analyticsOverview(data));
      }
    } catch (error) {
      if (current() && version === request) {
        content.replaceChildren(h("div", { className: "card" }, h("h2", {}, "Analytics couldn't load"), errorBox(error), h("button", { type: "button", onclick: load }, "Try again")));
      }
    } finally {
      if (current() && version === request) {
        content.removeAttribute("aria-busy");
        refresh.disabled = false;
      }
    }
  }

  for (const days of [7, 30]) {
    const button = h("button", { type: "button", onclick: () => {
      analyticsDays = days;
      load();
    } }, `${days} days`);
    button.dataset.days = String(days);
    range.append(button);
  }

  projectSelect.addEventListener("change", () => {
    analyticsProject = projectSelect.value;
    load();
  });
  refresh.addEventListener("click", load);
  show(page);

  try {
    const projects = await loadProjects();

    if (!current()) {
      return;
    }

    for (const project of projects) {
      projectSelect.append(h("option", { value: String(project.id) }, project.name));
    }

    if (!projects.some((project) => String(project.id) === analyticsProject)) {
      analyticsProject = "";
    }

    projectSelect.value = analyticsProject;
    await load();
  } catch (error) {
    if (current()) {
      content.replaceChildren(errorBox(error), h("button", { type: "button", onclick: analyticsPage }, "Try again"));
    }
  }
}

function analyticsOverview(data) {
  const total = data.totals.events;
  const number = (value) => Number(value).toLocaleString();
  const metrics = [
    ["Retained events", total, `Across the last ${data.days} UTC days`, "activity"],
    ["Active issues", data.totals.active_issues, "Issues with events in this period", "issues"],
    ["Open issues", data.totals.open_issues, "Active issues still needing attention", "warning"],
    ["New issues", data.totals.new_issues, "Active issues first seen in this period", "plus"],
  ];
  const cards = h("div", { className: "analytics-metrics" }, metrics.map(([label, value, description, symbol]) =>
    h("section", { className: "card analytics-metric" }, h("div", { className: "analytics-metric-label" }, label, icon(symbol)), h("strong", {}, number(value)), h("p", { className: "sub" }, description))));
  const fragment = document.createDocumentFragment();
  fragment.append(cards);

  if (total === 0) {
    fragment.append(h("section", { className: "card analytics-empty" }, icon("activity"), h("h2", {}, "A quiet stretch"), h("p", { className: "sub" }, "No retained events in this period. Try another project or a longer range, or connect your app to start seeing patterns."), h("a", { href: "#/projects" }, "Manage projects →")));
  }

  const peak = Math.max(1, ...data.daily.map((row) => row.count));
  const chart = svg("svg", { viewBox: "0 0 900 200", class: "analytics-chart", role: "img", "aria-label": `${number(total)} retained events over ${data.days} UTC days. Daily counts available below.`, preserveAspectRatio: "none" });

  for (let index = 0; index < 4; index += 1) {
    chart.append(svg("line", { x1: 0, x2: 900, y1: 15 + index * 55, y2: 15 + index * 55, class: "analytics-gridline" }));
  }

  data.daily.forEach((row, index) => {
    const height = row.count === 0 ? 2 : Math.max(3, row.count / peak * 165);
    const bar = svg("rect", { x: index * 900 / data.days + 4, y: 185 - height, width: 900 / data.days - 8, height, rx: 3, class: row.count === 0 ? "analytics-bar empty" : "analytics-bar" });
    const title = svg("title", {});
    title.textContent = `${analyticsDate(row.day)}: ${number(row.count)} events`;
    bar.append(title);
    chart.append(bar);
  });
  const trend = h("section", { className: "card analytics-trend" }, h("div", { className: "analytics-section-head" }, h("div", {}, h("h2", {}, "Event activity"), h("p", { className: "sub" }, "Daily event volume · UTC")), h("span", { className: "analytics-total" }, `${number(total)} events`)), chart,
    h("div", { className: "analytics-axis sub" }, h("span", {}, analyticsDate(data.daily[0].day)), h("span", {}, analyticsDate(data.today))),
    h("details", { className: "analytics-daily" }, h("summary", {}, "View daily counts"), h("div", { className: "analytics-daily-grid" }, data.daily.map((row) => h("div", {}, h("span", {}, analyticsDate(row.day)), h("strong", {}, number(row.count)))))));
  const breakdown = h("section", { className: "card analytics-levels" }, h("h2", {}, "Events by level"), h("p", { className: "sub" }, "Where the noise is coming from"));

  for (const level of ["error", "warning", "info"]) {
    const count = data.levels[level];
    const progress = h("progress", { max: total || 1, value: count, className: `analytics-level-${level}` });
    progress.setAttribute("aria-label", `${level}: ${number(count)} events`);
    breakdown.append(h("div", { className: "analytics-level-row" }, h("div", {}, levelBadge(level), h("span", {}, number(count), h("small", {}, ` ${total ? Math.round(count / total * 100) : 0}%`))), progress));
  }

  fragment.append(h("div", { className: "analytics-charts" }, trend, breakdown));
  const top = h("section", { className: "card analytics-top" }, h("div", { className: "analytics-section-head" }, h("div", {}, h("h2", {}, "Top issues"), h("p", { className: "sub" }, "The most frequent issues in this period")), h("a", { href: "#/issues" }, "All issues →")));

  if (data.top_issues.length) {
    top.append(h("ol", { className: "analytics-top-list" }, data.top_issues.map((issue, index) =>
      h("li", {}, h("span", { className: "analytics-rank" }, String(index + 1).padStart(2, "0")), h("div", { className: "analytics-issue" }, h("a", { href: `#/issue/${issue.id}` }, issue.message), h("div", { className: "sub" }, issue.project_name, " · ", issue.type || "Event", " · ", issue.status)), levelBadge(issue.level), h("div", { className: "analytics-issue-count" }, h("strong", {}, number(issue.events)), h("span", { className: "sub" }, "events"))))));
  } else {
    top.append(h("p", { className: "sub analytics-top-empty" }, "Issues will appear here when events arrive."));
  }

  fragment.append(top, h("p", { className: "sub analytics-note" }, "Based on retained daily counts, including today so far (UTC). Deleted issues and projects are excluded. Counts-only budget mode does not retain daily counts. Retention cleanup can reduce historical totals; this is not a lifetime event count."));

  return fragment;
}

function analyticsDate(day) {
  return new Date(day * 86400000).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}
