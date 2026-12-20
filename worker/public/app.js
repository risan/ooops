// Faultline dashboard. Event text comes from anyone holding a public key, so
// every value goes into the page through textContent or a DOM property,
// never through HTML parsing.
"use strict";

const app = document.getElementById("app");
const nav = document.getElementById("nav");
const SVG_NS = "http://www.w3.org/2000/svg";
const PAGE_SIZE = 50;

function h(tag, props, ...children) {
  const el = document.createElement(tag);

  for (const [key, value] of Object.entries(props || {})) {
    if (key.startsWith("on")) {
      el.addEventListener(key.slice(2), value);
    } else {
      el[key] = value;
    }
  }

  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) {
      continue;
    }

    el.append(child instanceof Node ? child : String(child));
  }

  return el;
}

function svg(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);

  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, String(value));
  }

  return el;
}

function show(...children) {
  app.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
}

function when(ms) {
  if (!ms) {
    return "never";
  }

  return new Date(ms).toLocaleString();
}

function ago(ms) {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));

  if (seconds < 60) {
    return `${seconds}s ago`;
  }

  if (seconds < 3600) {
    return `${Math.round(seconds / 60)}m ago`;
  }

  if (seconds < 86400) {
    return `${Math.round(seconds / 3600)}h ago`;
  }

  return `${Math.round(seconds / 86400)}d ago`;
}

function levelBadge(level) {
  return h("span", { className: `level level-${["error", "warning", "info"].includes(level) ? level : "info"}` }, level);
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(method, path, body) {
  const init = { method, credentials: "same-origin", headers: {} };

  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  const response = await fetch(path, init);
  const data = await response.json().catch(() => ({}));

  if (response.status === 401 && path !== "/api/login") {
    location.hash = "#/login";
    throw new ApiError(401, "Please log in.");
  }

  if (!response.ok) {
    throw new ApiError(response.status, data.error || `Request failed (${response.status})`);
  }

  return data;
}

function errorBox(error) {
  return h("p", { className: "error-text" }, error instanceof Error ? error.message : String(error));
}

function renderNav(active) {
  if (active === "login") {
    nav.replaceChildren();

    return;
  }

  const link = (hash, label, name) => h("a", { href: hash, className: active === name ? "active" : "" }, label);
  const logout = h("button", { type: "button", onclick: logOut }, "Log out");

  nav.replaceChildren(
    link("#/issues", "Issues", "issues"),
    link("#/projects", "Projects", "projects"),
    link("#/usage", "Usage", "usage"),
    h("span", { className: "spacer" }),
    logout,
  );
}

async function logOut() {
  await fetch("/api/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
  location.hash = "#/login";
}

// Login

function loginPage() {
  const password = h("input", { type: "password", autocomplete: "current-password", required: true, autofocus: true });
  const message = h("p", { className: "error-text" });
  const form = h(
    "form",
    {
      className: "card login",
      onsubmit: async (event) => {
        event.preventDefault();
        message.textContent = "";

        try {
          await api("POST", "/api/login", { password: password.value });
          location.hash = "#/issues";
        } catch (error) {
          message.textContent = error.status === 503 ? "ADMIN_PASSWORD is not configured (at least 16 characters)." : "Wrong password.";
        }
      },
    },
    h("h1", {}, "Faultline"),
    h("label", {}, "Admin password", password),
    h("button", { type: "submit", className: "primary" }, "Log in"),
    message,
  );

  show(form);
}

// Issues

let projectsCache = null;

async function loadProjects(force) {
  if (!projectsCache || force) {
    projectsCache = (await api("GET", "/api/admin/projects")).projects;
  }

  return projectsCache;
}

function currentProjectId(projects) {
  const saved = Number(localStorage.getItem("faultline.project"));

  if (projects.some((project) => project.id === saved)) {
    return saved;
  }

  return projects.length > 0 ? projects[0].id : null;
}

function select(options, value, onchange) {
  const el = h("select", { onchange: () => onchange(el.value) });

  for (const [optionValue, label] of options) {
    el.append(h("option", { value: optionValue, selected: optionValue === value }, label));
  }

  return el;
}

async function issuesPage() {
  const projects = await loadProjects(true);

  if (projects.length === 0) {
    show(h("h1", {}, "Issues"), h("p", {}, "No projects yet. ", h("a", { href: "#/projects" }, "Create one"), " to start."));

    return;
  }

  const filters = {
    projectId: currentProjectId(projects),
    status: "open",
    level: "",
    q: "",
    sort: "last_seen",
    offset: 0,
  };
  const results = h("div");

  async function load() {
    results.replaceChildren(h("p", { className: "sub" }, "Loading..."));
    const params = new URLSearchParams({ project_id: String(filters.projectId), sort: filters.sort, limit: String(PAGE_SIZE), offset: String(filters.offset) });

    if (filters.status) {
      params.set("status", filters.status);
    }

    if (filters.level) {
      params.set("level", filters.level);
    }

    if (filters.q) {
      params.set("q", filters.q);
    }

    try {
      const data = await api("GET", `/api/admin/issues?${params}`);
      results.replaceChildren(issueTable(data.issues), pager(data.total));
    } catch (error) {
      results.replaceChildren(errorBox(error));
    }
  }

  function pager(total) {
    const from = total === 0 ? 0 : filters.offset + 1;
    const to = Math.min(total, filters.offset + PAGE_SIZE);

    return h(
      "div",
      { className: "pager" },
      h("button", { type: "button", disabled: filters.offset === 0, onclick: () => { filters.offset = Math.max(0, filters.offset - PAGE_SIZE); load(); } }, "Previous"),
      h("span", { className: "sub" }, `${from}-${to} of ${total}`),
      h("button", { type: "button", disabled: to >= total, onclick: () => { filters.offset += PAGE_SIZE; load(); } }, "Next"),
    );
  }

  function change(key) {
    return (value) => {
      filters[key] = key === "projectId" ? Number(value) : value;
      filters.offset = 0;

      if (key === "projectId") {
        localStorage.setItem("faultline.project", value);
      }

      load();
    };
  }

  const search = h("input", { type: "search", placeholder: "Search message or type", value: filters.q });
  const searchForm = h(
    "form",
    {
      onsubmit: (event) => {
        event.preventDefault();
        change("q")(search.value.trim());
      },
    },
    search,
  );

  show(
    h("h1", {}, "Issues"),
    h(
      "div",
      { className: "toolbar" },
      select(projects.map((project) => [String(project.id), project.name]), String(filters.projectId), change("projectId")),
      select([["open", "Open"], ["resolved", "Resolved"], ["ignored", "Ignored"], ["", "Any status"]], filters.status, change("status")),
      select([["", "Any level"], ["error", "Error"], ["warning", "Warning"], ["info", "Info"]], filters.level, change("level")),
      select([["last_seen", "Last seen"], ["count", "Most events"]], filters.sort, change("sort")),
      searchForm,
    ),
    results,
  );
  await load();
}

function issueTable(issues) {
  if (issues.length === 0) {
    return h("p", { className: "sub" }, "No issues match.");
  }

  const rows = issues.map((issue) =>
    h(
      "tr",
      { className: "link", onclick: () => { location.hash = `#/issue/${Number(issue.id)}`; } },
      h("td", {}, levelBadge(issue.level)),
      h(
        "td",
        {},
        h("div", { className: "title" }, issue.type ? `${issue.type}: ${issue.message}` : issue.message),
        h("div", { className: "sub" }, `${issue.status} · first seen ${ago(issue.first_seen)}${issue.last_release ? ` · ${issue.last_release}` : ""}`),
      ),
      h("td", { className: "num" }, issue.count.toLocaleString()),
      h("td", { title: when(issue.last_seen) }, ago(issue.last_seen)),
    ),
  );

  return h(
    "table",
    {},
    h("thead", {}, h("tr", {}, h("th", {}, "Level"), h("th", {}, "Issue"), h("th", {}, "Events"), h("th", {}, "Last seen"))),
    h("tbody", {}, rows),
  );
}

// Issue detail

async function issuePage(id) {
  show(h("p", { className: "sub" }, "Loading..."));
  let data;

  try {
    data = await api("GET", `/api/admin/issues/${id}`);
  } catch (error) {
    show(errorBox(error));

    return;
  }

  const { issue, samples, daily, today } = data;
  const message = h("p", { className: "error-text" });

  async function setStatus(status) {
    try {
      await api("PATCH", `/api/admin/issues/${id}`, { status });
      issuePage(id);
    } catch (error) {
      message.textContent = error.message;
    }
  }

  async function remove() {
    if (!confirm("Delete this issue and its samples? New events will create it again.")) {
      return;
    }

    try {
      await api("DELETE", `/api/admin/issues/${id}`);
      location.hash = "#/issues";
    } catch (error) {
      message.textContent = error.message;
    }
  }

  const statusButtons = ["open", "resolved", "ignored"].map((status) =>
    h("button", { type: "button", disabled: issue.status === status, onclick: () => setStatus(status) }, status === "open" ? "Reopen" : status === "resolved" ? "Resolve" : "Ignore"),
  );

  show(
    h("p", {}, h("a", { href: "#/issues" }, "← Issues")),
    h("h1", {}, levelBadge(issue.level), " ", issue.type ? `${issue.type}: ${issue.message}` : issue.message),
    h(
      "div",
      { className: "card" },
      h("div", { className: "sub" }, `Status: ${issue.status} · ${Number(issue.count).toLocaleString()} events · first seen ${when(issue.first_seen)} · last seen ${when(issue.last_seen)}${issue.last_release ? ` · release ${issue.last_release}` : ""}`),
      h("div", { className: "sub" }, `Fingerprint ${issue.fingerprint}`),
      h("div", { className: "toolbar" }, statusButtons, h("button", { type: "button", className: "danger", onclick: remove }, "Delete")),
      message,
    ),
    h("h2", {}, "Last 30 days"),
    h("div", { className: "card" }, dailyChart(daily, today)),
    h("h2", {}, `Samples (${samples.length})`),
    samples.length === 0 ? h("p", { className: "sub" }, "No samples stored.") : samples.map(sampleCard),
  );
}

function dailyChart(daily, today) {
  const days = 30;
  const counts = new Map(daily.map((row) => [row.day, row.count]));
  const max = Math.max(1, ...daily.map((row) => row.count));
  const width = 600;
  const height = 80;
  const barWidth = width / days;
  const chart = svg("svg", { viewBox: `0 0 ${width} ${height + 16}`, class: "chart", width: "100%", role: "img" });

  for (let index = 0; index < days; index += 1) {
    const day = today - (days - 1) + index;
    const value = counts.get(day) || 0;
    const barHeight = value === 0 ? 2 : Math.max(2, (value / max) * height);
    const rect = svg("rect", { x: index * barWidth + 1, y: height - barHeight, width: barWidth - 2, height: barHeight, class: value === 0 ? "empty" : "" });
    const title = svg("title", {});
    title.textContent = `${new Date(day * 86400000).toISOString().slice(0, 10)}: ${value}`;
    rect.append(title);
    chart.append(rect);
  }

  const label = svg("text", { x: 0, y: height + 14, "font-size": 11, fill: "#667085" });
  label.textContent = `max ${max.toLocaleString()} per day`;
  chart.append(label);

  return chart;
}

function sampleCard(sample) {
  const data = sample.data || {};
  const meta = [when(sample.ts), sample.release && `release ${sample.release}`, sample.environment, data.url].filter(Boolean).join(" · ");
  const rest = { ...data };
  delete rest.stack;

  return h(
    "div",
    { className: "card" },
    h("div", { className: "sub" }, meta),
    data.stack ? h("pre", {}, String(data.stack)) : null,
    Object.keys(rest).length > 0 ? h("pre", {}, JSON.stringify(rest, null, 2)) : null,
  );
}

// Projects

function setupSnippet(project) {
  const endpoint = `${location.origin}/api/ingest`;

  return [
    'import { init } from "faultline-client";',
    "",
    "init({",
    `  endpoint: "${endpoint}",`,
    `  key: "${project.public_key}",`,
    '  release: "1.0.0",',
    '  environment: "production",',
    "});",
  ].join("\n");
}

async function projectsPage(created) {
  let projects;

  try {
    projects = await loadProjects(true);
  } catch (error) {
    show(errorBox(error));

    return;
  }

  const name = h("input", { placeholder: "Project name", required: true, maxLength: 100 });
  const cap = h("input", { type: "number", min: 1, max: 1000000, value: 5000, title: "Daily item cap" });
  const message = h("p", { className: "error-text" });
  const form = h(
    "form",
    {
      className: "toolbar",
      onsubmit: async (event) => {
        event.preventDefault();

        try {
          const project = await api("POST", "/api/admin/projects", { name: name.value, daily_item_cap: Number(cap.value) });
          projectsPage(project);
        } catch (error) {
          message.textContent = error.message;
        }
      },
    },
    name,
    h("label", { className: "sub" }, "Daily item cap ", cap),
    h("button", { type: "submit", className: "primary" }, "Create project"),
  );

  show(
    h("h1", {}, "Projects"),
    h("div", { className: "card" }, form, message),
    created ? h("div", { className: "card" }, h("h2", {}, `Set up ${created.name}`), h("pre", {}, setupSnippet(created))) : null,
    projects.length === 0 ? h("p", { className: "sub" }, "No projects yet.") : projects.map(projectCard),
  );
}

function projectCard(project) {
  const message = h("p", { className: "error-text" });
  const inputs = {
    daily_item_cap: h("input", { type: "number", min: 1, max: 1000000, value: project.daily_item_cap }),
    daily_new_issue_cap: h("input", { type: "number", min: 1, max: 1000000, value: project.daily_new_issue_cap }),
    max_issues: h("input", { type: "number", min: 1, max: 1000000, value: project.max_issues }),
  };

  async function save() {
    try {
      await api("PATCH", `/api/admin/projects/${project.id}`, {
        daily_item_cap: Number(inputs.daily_item_cap.value),
        daily_new_issue_cap: Number(inputs.daily_new_issue_cap.value),
        max_issues: Number(inputs.max_issues.value),
      });
      projectsPage();
    } catch (error) {
      message.textContent = error.message;
    }
  }

  async function rotate() {
    if (!confirm(`Rotate the key of ${project.name}? Apps using the old key stop sending within a minute.`)) {
      return;
    }

    try {
      const updated = await api("PATCH", `/api/admin/projects/${project.id}`, { rotate_key: true });
      projectsPage(updated);
    } catch (error) {
      message.textContent = error.message;
    }
  }

  async function remove() {
    if (!confirm(`Delete ${project.name} with all its issues? This cannot be undone.`)) {
      return;
    }

    let calls = 0;

    try {
      let done = false;

      // Large projects are deleted in bounded chunks, one call each.
      for (; !done && calls < 200; calls += 1) {
        message.textContent = calls > 0 ? `Deleting... (${calls})` : "Deleting...";
        const result = await api("DELETE", `/api/admin/projects/${project.id}`);
        done = result.done;

        // Today's write budget is used up: the hourly cleanup removes the
        // rest once the budget resets.
        if (!done && result.retry_after) {
          message.textContent = `${project.name} is deleted; its remaining issues are removed by the cleanup, which continues after 00:00 UTC.`;

          return;
        }
      }

      projectsPage();
    } catch (error) {
      if (error.status !== 429) {
        message.textContent = error.message;
      } else if (calls === 0) {
        message.textContent = `${project.name} was not deleted: today's write budget is used up. Try again after 00:00 UTC.`;
      } else {
        // An earlier call already removed the project row.
        message.textContent = `${project.name} is deleted; its remaining issues are removed by the cleanup, which continues after 00:00 UTC.`;
      }
    }
  }

  return h(
    "div",
    { className: "card" },
    h("h2", {}, project.name),
    h("div", { className: "sub" }, `Key ${project.public_key} · created ${when(project.created_at)}`),
    h("div", { className: "sub" }, `Today: ${project.today_items + project.today_dropped} of ${project.daily_item_cap} items (${project.today_dropped} dropped), ~${project.today_rows_written} rows written`),
    h(
      "div",
      { className: "toolbar" },
      h("label", { className: "sub" }, "Daily items ", inputs.daily_item_cap),
      h("label", { className: "sub" }, "New issues/day ", inputs.daily_new_issue_cap),
      h("label", { className: "sub" }, "Max issues ", inputs.max_issues),
      h("button", { type: "button", onclick: save }, "Save caps"),
      h("button", { type: "button", onclick: rotate }, "Rotate key"),
      h("button", { type: "button", className: "danger", onclick: remove }, "Delete"),
    ),
    message,
  );
}

// Usage

async function usagePage() {
  let usage;

  try {
    usage = await api("GET", "/api/admin/usage");
  } catch (error) {
    show(errorBox(error));

    return;
  }

  const rows = usage.projects.map((project) =>
    h(
      "tr",
      {},
      h("td", {}, project.name),
      h("td", { className: "num" }, `${(project.items + project.dropped).toLocaleString()} / ${project.daily_item_cap.toLocaleString()}`),
      h("td", {}, h("progress", { max: project.daily_item_cap, value: Math.min(project.items + project.dropped, project.daily_item_cap) })),
      h("td", { className: "num" }, project.dropped.toLocaleString()),
      h("td", { className: "num" }, project.rows_written.toLocaleString()),
    ),
  );

  show(
    h("h1", {}, "Usage today (UTC)"),
    h(
      "div",
      { className: "card" },
      h("div", {}, `Estimated D1 rows written: ${usage.rows_written.toLocaleString()} of ${usage.budget.toLocaleString()} budget`),
      h("progress", { max: usage.budget, value: Math.min(usage.rows_written, usage.budget) }),
      h("div", { className: "sub" }, `Counts-only mode from ${usage.counts_only_at.toLocaleString()} rows; ingest stops at ${usage.budget.toLocaleString()}. Admin and cleanup: ${usage.system_rows_written.toLocaleString()} rows.`),
    ),
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, h("th", {}, "Project"), h("th", {}, "Items / cap"), h("th", {}, ""), h("th", {}, "Dropped"), h("th", {}, "Rows written"))),
      h("tbody", {}, rows),
    ),
  );
}

// Router

async function route() {
  const hash = location.hash || "#/issues";
  const issueMatch = /^#\/issue\/(\d+)$/.exec(hash);

  try {
    if (hash === "#/login") {
      renderNav("login");
      loginPage();
    } else if (issueMatch) {
      renderNav("issues");
      await issuePage(Number(issueMatch[1]));
    } else if (hash === "#/projects") {
      renderNav("projects");
      await projectsPage();
    } else if (hash === "#/usage") {
      renderNav("usage");
      await usagePage();
    } else {
      renderNav("issues");
      await issuesPage();
    }
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) {
      show(errorBox(error));
    }
  }
}

window.addEventListener("hashchange", route);
route();
