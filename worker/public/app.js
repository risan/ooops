// Ooops! dashboard. Event text comes from anyone holding a public key, so
// every value goes into the page through textContent or a DOM property,
// never through HTML parsing.
"use strict";

const app = document.getElementById("app");
const nav = document.getElementById("nav");
const SVG_NS = "http://www.w3.org/2000/svg";
const PAGE_SIZE = 50;
let authMode = null;
let authProblem = null;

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
  if (authProblem) {
    return;
  }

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

function icon(name) {
  const paths = {
    issues: ["M9 3h6l6 6v6l-6 6H9l-6-6V9Z", "M12 8v5m0 3h.01"],
    folder: ["M3 7V5h6l2 2h10v12H3Z"],
    projects: ["M3 7V5h6l2 2h10v12H3Z"],
    usage: ["M4 20V10m8 10V4m8 16V7"],
    search: ["M21 21l-5-5", "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0"],
    refresh: ["M3 11a9 9 0 0 1 15.5-5.2L21 8.5M21 3v5.5h-5.5", "M21 13a9 9 0 0 1-15.5 5.2L3 15.5M3 21v-5.5h5.5"],
    down: ["m6 9 6 6 6-6"],
    close: ["m6 6 12 12M6 18 18 6"],
    sort: ["M8 20V4L4 8m4-4 4 4m4-4v16l-4-4m4 4 4-4"],
    panel: ["M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16"],
    copy: ["M9 9h12v12H9Z", "M15 5V3H3v12h2"],
    check: ["m5 12 4 4L19 6"],
    "arrow-left": ["M20 12H4m6-6-6 6 6 6"],
    "arrow-right": ["M4 12h16m-6-6 6 6-6 6"],
    "chevron-left": ["m15 5-7 7 7 7"],
    "chevron-right": ["m9 5 7 7-7 7"],
    trash: ["M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"],
    plus: ["M12 5v14M5 12h14"],
    clock: ["M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0", "M12 7v5l3 2"],
    filter: ["M4 6h16M7 12h10m-7 6h4"],
    activity: ["M2 12h5l3-8 4 16 3-8h5"],
    logout: ["M9 4H4v16h5m6-13 5 5-5 5M9 12h11"],
    eye: ["M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7", "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0"],
    lock: ["M5 10h14v11H5Z", "M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"],
    error: ["M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0", "m9 9 6 6m0-6-6 6"],
    warning: ["m12 3 10 18H2Z", "M12 9v5m0 3h.01"],
    info: ["M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0", "M12 11v6m0-10h.01"],
  };
  const graphic = svg("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round", class: "icon", "aria-hidden": "true" });

  for (const path of paths[name] || paths.activity) {
    graphic.append(svg("path", { d: path }));
  }

  return graphic;
}

function levelBadge(level) {
  const name = ["error", "warning", "info"].includes(level) ? level : "info";

  return h("span", { className: `level level-${name}` }, icon(name), level);
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function accessProblem(kind) {
  authProblem = kind;
  routeVersion += 1;
  renderNav("login");
  const denied = kind === "denied";
  const offline = kind === "offline";
  const unavailable = kind === "unavailable";
  document.title = "Reconnect · Ooops!";
  const panel = h("div", { className: "login-form" },
    h("div", { className: "login-welcome-icon" }, icon(denied ? "lock" : "issues")),
    h("h2", {}, denied ? "Access denied" : offline ? "Connection lost" : unavailable ? "Temporarily unavailable" : "Let's reconnect"),
    h("p", { className: "sub", role: "alert" }, denied
      ? "Your account doesn't have access to this workspace. Check your Cloudflare Access account or ask the workspace owner."
      : offline ? "The dashboard couldn't reach the server. Check your connection, then try again."
        : unavailable ? "The dashboard couldn't load your workspace. Please try again in a moment."
          : "Your Cloudflare Access session may have ended. Continue to securely sign in again."),
    h("button", { type: "button", className: "primary login-submit", onclick: () => location.reload() }, denied || offline || unavailable ? "Try again" : "Continue to Ooops!", icon("arrow-right")),
    h("p", { className: "sub auth-retry-note" }, "Your place is saved. Any unfinished action has not been confirmed; check its result after reconnecting."));
  app.replaceChildren(loginLayout(panel));
}

async function api(method, path, body) {
  if (authProblem) {
    throw new ApiError(0, "Reconnect before trying again.");
  }

  // Access redirects must be handled by a top-level navigation, never by
  // forwarding a mutation body to the identity provider.
  const init = { method, credentials: "same-origin", redirect: "manual", headers: {} };

  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let response;

  try {
    response = await fetch(path, init);
  } catch {
    if (authMode !== "password") {
      accessProblem("offline");
    }

    throw new ApiError(0, "Couldn't reach Ooops! Check your connection and try again.");
  }

  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    accessProblem("expired");
    throw new ApiError(401, "Please reconnect to Ooops!");
  }

  if ((response.status === 401 || response.status === 403) && authMode !== "password") {
    accessProblem(response.status === 403 ? "denied" : "expired");
    throw new ApiError(response.status, "Please reconnect to Ooops!");
  }

  if (response.status === 401 && path !== "/api/login") {
    location.hash = "#/login";
    throw new ApiError(401, "Please log in.");
  }

  let data;

  try {
    if (!response.headers.get("Content-Type")?.includes("application/json")) {
      throw new Error("Unexpected response");
    }

    data = await response.json();
  } catch {
    if (authMode !== "password") {
      accessProblem(response.status === 403 ? "denied" : "unavailable");
    }

    throw new ApiError(response.status || 0, "The server returned an unexpected response. Please try again.");
  }

  if (!response.ok) {
    throw new ApiError(response.status, data.error || `Request failed (${response.status})`);
  }

  return data;
}

function errorBox(error) {
  return h("p", { className: "error-text" }, error instanceof Error ? error.message : String(error));
}

const collapse = document.getElementById("collapse");

function sidebarState(collapsed) {
  document.body.classList.toggle("compact-nav", collapsed);
  collapse.setAttribute("aria-expanded", String(!collapsed));
  collapse.title = collapsed ? "Expand sidebar" : "Collapse sidebar";
  collapse.setAttribute("aria-label", collapse.title);
  collapse.replaceChildren(icon("panel"));
}

sidebarState(localStorage.getItem("ooops.collapsed") === "true");
collapse.addEventListener("click", () => {
  const collapsed = !document.body.classList.contains("compact-nav");
  localStorage.setItem("ooops.collapsed", String(collapsed));
  sidebarState(collapsed);
});

function renderNav(active) {
  document.body.classList.toggle("is-login", active === "login");

  if (active === "login") {
    nav.replaceChildren();

    return;
  }

  const link = (hash, label, name) => {
    const item = h("a", { href: hash, className: active === name ? "active" : "", title: label }, icon(name), h("span", { className: "nav-label" }, label), h("span", { className: "nav-indicator" }));

    item.setAttribute("aria-label", label);

    if (active === name) {
      item.setAttribute("aria-current", "page");
    }

    return item;
  };
  const logout = h("button", { type: "button", className: "logout", title: "Log out", onclick: logOut }, icon("logout"), h("span", { className: "nav-label" }, "Log out"));
  logout.setAttribute("aria-label", "Log out");
  nav.replaceChildren(
    link("#/issues", "Issues", "issues"),
    link("#/projects", "Projects", "projects"),
    link("#/analytics", "Analytics", "activity"),
    link("#/usage", "Usage", "usage"),
    h("span", { className: "spacer" }),
    logout,
  );
}

async function logOut() {
  if (authMode === "access") {
    if (confirm("Log out of Cloudflare Access? This logs you out across connected Access apps, including Ooops!")) {
      location.assign("/cdn-cgi/access/logout");
    }

    return;
  }

  try {
    await api("POST", "/api/logout");
    location.hash = "#/login";
  } catch (error) {
    show(errorBox(error));
  }
}

// Login

function loginPage() {
  const password = h("input", { id: "admin-password", name: "password", type: "password", autocomplete: "current-password", required: true, placeholder: "Enter your admin password" });
  const message = h("p", { className: "error-text", id: "login-error" });
  message.setAttribute("role", "alert");
  password.setAttribute("aria-describedby", "login-error");
  const submit = h("button", { type: "submit", className: "primary login-submit" }, "Log in to your workspace", icon("arrow-right"));
  const reveal = h("button", {
    type: "button",
    className: "password-reveal",
    title: "Show password",
    onclick: () => {
      const visible = password.type === "password";
      password.type = visible ? "text" : "password";
      reveal.setAttribute("aria-label", visible ? "Hide password" : "Show password");
      reveal.setAttribute("aria-pressed", String(visible));
      reveal.title = visible ? "Hide password" : "Show password";
    },
  }, icon("eye"));
  reveal.setAttribute("aria-label", "Show password");
  reveal.setAttribute("aria-pressed", "false");
  const form = h("form", {
    className: "login-form",
    onsubmit: async (event) => {
      event.preventDefault();
      message.textContent = "";
      submit.disabled = true;
      submit.replaceChildren("Logging in…");

      try {
        await api("POST", "/api/login", { password: password.value });
        location.hash = "#/issues";
      } catch (error) {
        message.textContent = error.status === 503 ? "ADMIN_PASSWORD is not configured (at least 16 characters)." : error.status === 401 ? "Wrong password. Please try again." : error.message;
        password.setAttribute("aria-invalid", "true");
      } finally {
        submit.disabled = false;
        submit.replaceChildren("Log in to your workspace", icon("arrow-right"));
      }
    },
  },
  h("div", { className: "login-welcome-icon" }, icon("issues")),
  h("h2", {}, "Welcome back"),
  h("p", { className: "sub" }, "Log in to your Ooops! dashboard."),
  h("div", { className: "login-label-row" }, h("label", { htmlFor: "admin-password" }, "Admin password")),
  h("div", { className: "password-field" }, password, reveal),
  message,
  submit);
  show(loginLayout(form));
  password.focus();
}

function loginLayout(panel) {
  const brand = h("a", { className: "brand", href: "#/issues" }, h("img", { src: "/mark.svg", width: 32, height: 32, alt: "" }), h("span", {}, "Ooops", h("span", { className: "brand-dot" }, "!")));
  brand.setAttribute("aria-label", "Ooops! home");
  return h("div", { className: "login-layout" },
    h("section", { className: "login-story" },
      brand,
      h("div", { className: "login-copy" },
        h("div", { className: "eyebrow" }, h("span", { className: "eyebrow-dot" }), "ERROR MONITORING"),
        h("h1", {}, "Small errors.", h("br"), h("span", {}, "The full picture."))),
      h("img", { className: "login-landscape", src: "/landscape.svg", alt: "", draggable: false })),
    h("section", { className: "login-panel" }, panel));
}

// Issues

let issuesView = 0;
const issueFilters = {
  projectId: null,
  status: "open",
  level: "",
  q: "",
  sort: "last_seen",
  offset: 0,
};

async function loadProjects() {
  return (await api("GET", "/api/admin/projects")).projects;
}

function currentProjectId(projects) {
  const saved = localStorage.getItem("snag.project");

  return projects.some((project) => String(project.id) === saved) ? saved : "all";
}

function issuesEmpty(kind, reset) {
  const noProject = kind === "project";
  const filtered = kind === "filtered";
  const panel = h("div", { className: "issues-empty" },
    h("span", { className: `issues-empty-icon${filtered ? " filtered" : ""}` }, icon(noProject ? "folder" : filtered ? "search" : "check")),
    h("h2", {}, noProject ? "No projects yet" : filtered ? "No matching issues" : "All quiet here"),
    h("p", {}, noProject ? "Connect your first project to start catching errors and seeing what needs your attention." : filtered ? "Try another search or adjust your filters to find what you’re looking for." : "No issues in this view. When your app sends an event, you’ll find it here."),
  );

  if (noProject) {
    panel.append(h("a", { className: "primary issues-setup", href: "#/projects" }, icon("plus"), "Create a project"));
  } else if (filtered) {
    panel.append(h("button", { type: "button", onclick: reset }, "Clear filters"));
  }

  return panel;
}

async function issuesPage() {
  const pageVersion = routeVersion;
  const view = ++issuesView;
  const page = h("section", { className: "issues-page" });
  const header = h("div", { className: "page-head issues-page-head" }, h("h1", {}, "Issues"));
  const loading = h("div", { className: "issues-loading", role: "status" }, h("span", { className: "issues-loading-dot" }), "Loading your issues…");
  page.append(header, loading);
  show(page);
  let projects;

  try {
    projects = await loadProjects();
  } catch (error) {
    if (pageVersion === routeVersion && view === issuesView && page.isConnected) {
      loading.replaceChildren(errorBox(error), h("button", { type: "button", onclick: issuesPage }, "Try again"));
    }

    return;
  }

  if (pageVersion !== routeVersion || view !== issuesView || !page.isConnected) {
    return;
  }

  loading.remove();

  if (projects.length === 0) {
    page.append(h("div", { className: "issues-panel" }, issuesEmpty("project")));

    return;
  }

  const selectedProject = currentProjectId(projects);

  if (issueFilters.projectId !== selectedProject) {
    issueFilters.projectId = selectedProject;
    issueFilters.offset = 0;
  }

  const filters = issueFilters;
  const results = h("div", { className: "issues-results", role: "region" });
  results.setAttribute("aria-label", "Issues list");
  const liveStatus = h("span", { className: "issues-sr-only", role: "status" });
  let request = 0;
  const refresh = h("button", { type: "button", className: "issues-refresh", title: "Refresh issues", onclick: () => load() }, icon("refresh"));
  refresh.setAttribute("aria-label", "Refresh issues");
  const projectSelect = projectPicker(projects, filters.projectId, change("projectId"));
  header.append(h("div", { className: "issues-header-actions" }, projectSelect.root, refresh));
  const tabs = h("div", { className: "issues-tabs", role: "group" });
  tabs.setAttribute("aria-label", "Issue status");

  for (const [value, label] of [["open", "Open"], ["resolved", "Resolved"], ["ignored", "Ignored"], ["", "All issues"]]) {
    const tab = h("button", { type: "button", className: filters.status === value ? "active" : "", onclick: () => change("status")(value) }, label, h("span", { className: "tab-count" }, "–"));
    tab.dataset.status = value;
    tab.setAttribute("aria-pressed", String(filters.status === value));
    tabs.append(tab);
  }

  const search = h("input", { type: "search", placeholder: "Search issues…", value: filters.q, maxLength: 200 });
  search.setAttribute("aria-label", "Search message or exception type");
  const searchForm = h("form", {
    className: "issues-search",
    onsubmit: (event) => {
      event.preventDefault();
      change("q")(search.value.trim());
    },
  }, icon("search"), search, h("button", { type: "submit", className: "issues-search-submit", title: "Apply search" }, "↵"));
  search.addEventListener("search", () => {
    if (search.value === "" && filters.q !== "") {
      change("q")("");
    }
  });
  const levelSelect = picker("Filter by level", [["", "All levels"], ["error", "Error"], ["warning", "Warning"], ["info", "Info"]], filters.level, change("level"), "filter");
  const sortSelect = picker("Sort issues", [["last_seen", "Last seen"], ["count", "Most events"]], filters.sort, change("sort"), "sort");
  const clear = h("button", { className: "issues-clear", type: "button", onclick: clearFilters }, "Clear filters");
  const toolbar = h("div", { className: "issues-toolbar" }, searchForm, levelSelect.root, clear, sortSelect.root);
  page.append(tabs, toolbar, liveStatus, results);
  syncControls();
  await load();

  function syncControls() {
    for (const tab of tabs.children) {
      const active = tab.dataset.status === filters.status;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-pressed", String(active));
    }

    clear.hidden = !filters.q && !filters.level && filters.status === "open";
  }

  function clearFilters() {
    filters.status = "open";
    filters.level = "";
    filters.q = "";
    filters.offset = 0;
    search.value = "";
    levelSelect.update("");
    syncControls();
    load();
  }

  function change(key) {
    return (value) => {
      filters[key] = value;
      filters.offset = 0;

      if (key === "projectId") {
        localStorage.setItem("snag.project", value);
      }

      syncControls();
      load();
    };
  }

  async function load() {
    const currentRequest = ++request;
    const params = new URLSearchParams({ project_id: String(filters.projectId), sort: filters.sort, limit: String(PAGE_SIZE), offset: String(filters.offset) });

    for (const key of ["status", "level", "q"]) {
      if (filters[key]) {
        params.set(key, filters[key]);
      }
    }

    refresh.disabled = true;
    results.setAttribute("aria-busy", "true");
    results.classList.add("is-loading");
    for (const tab of tabs.children) {
      tab.lastChild.textContent = "–";
    }

    if (!results.children.length) {
      results.append(h("div", { className: "issues-loading", role: "status" }, h("span", { className: "issues-loading-dot" }), "Loading issues…"));
    }

    try {
      const data = await api("GET", `/api/admin/issues?${params}`);

      if (currentRequest !== request || pageVersion !== routeVersion || view !== issuesView || !page.isConnected) {
        return;
      }

      const all = Object.values(data.counts).reduce((sum, count) => sum + count, 0);

      for (const tab of tabs.children) {
        tab.lastChild.textContent = (data.counts[tab.dataset.status] ?? all).toLocaleString();
      }

      if (filters.offset > 0 && filters.offset >= data.total) {
        filters.offset = Math.max(0, Math.ceil(data.total / PAGE_SIZE) - 1) * PAGE_SIZE;

        return load();
      }

      const filtered = Boolean(filters.q || filters.level || filters.status !== "open");
      results.replaceChildren(h("div", { className: "issues-panel" }, data.issues.length ? issueTable(data.issues) : issuesEmpty(filtered ? "filtered" : "quiet", clearFilters)), pager(data.total));
      liveStatus.textContent = `${Number(data.total).toLocaleString()} matching issues`;
    } catch (error) {
      if (currentRequest === request && pageVersion === routeVersion && view === issuesView && page.isConnected) {
        results.replaceChildren(h("div", { className: "issues-panel issues-load-error" }, errorBox(error), h("button", { type: "button", onclick: load }, "Try again")));
      }
    } finally {
      if (currentRequest === request && pageVersion === routeVersion && view === issuesView && page.isConnected) {
        refresh.disabled = false;
        results.setAttribute("aria-busy", "false");
        results.classList.remove("is-loading");
      }
    }
  }

  function pager(total) {
    const from = total === 0 ? 0 : Math.min(total, filters.offset + 1);
    const to = Math.min(total, filters.offset + PAGE_SIZE);
    const previous = h("button", {
      type: "button", disabled: filters.offset === 0,
      onclick: () => {
        filters.offset = Math.max(0, filters.offset - PAGE_SIZE);
        load();
      },
    }, icon("chevron-left"));
    previous.setAttribute("aria-label", "Previous page");
    const next = h("button", {
      type: "button", disabled: to >= total,
      onclick: () => {
        filters.offset += PAGE_SIZE;
        load();
      },
    }, icon("chevron-right"));
    next.setAttribute("aria-label", "Next page");

    return h("div", { className: "issues-pager" }, h("span", {}, h("strong", {}, `${from}–${to}`), ` of ${Number(total).toLocaleString()} issues`), h("div", { className: "issues-pagination-actions" }, previous, next));
  }
}

function issueTable(issues) {
  const rows = issues.map((issue) => {
    const link = h("a", { className: "issue-link", href: `#/issue/${Number(issue.id)}` },
      h("span", { className: "issue-title" }, h("strong", { className: "issue-type" }, issue.type || "Error"), levelBadge(issue.level)),
      h("span", { className: "issue-message" }, issue.message),
    );
    const metadata = h("div", { className: "issue-meta" },
      h("span", { className: "issue-project", title: issue.project_name }, icon("folder"), h("span", {}, issue.project_name)),
      h("span", { className: `issue-status issue-status-${issue.status === "open" ? "open" : "closed"}` }, issue.status),
      h("span", { className: "issue-first-seen", title: when(issue.first_seen) }, `First seen ${ago(issue.first_seen)}`),
    );

    if (issue.last_release) {
      metadata.append(h("span", { className: "issue-release", title: `Release ${issue.last_release}` }, issue.last_release));
    }

    return h("tr", {},
      h("td", { className: "issue-description" }, link, metadata),
      h("td", { className: "issue-events" }, Number(issue.count).toLocaleString()),
      h("td", { className: "issue-last-seen", title: when(issue.last_seen) }, ago(issue.last_seen)),
      h("td", { className: "issue-chevron" }, icon("chevron-right")),
    );
  });

  return h("table", { className: "issues-table" },
    h("thead", {}, h("tr", {}, h("th", {}, "Issue"), h("th", { className: "issue-events" }, "Events"), h("th", {}, "Last seen"), h("th", {}, h("span", { className: "issues-sr-only" }, "View")))),
    h("tbody", {}, rows),
  );
}

// Issue detail

async function issuePage(id) {
  const pageVersion = routeVersion;
  show(h("p", { className: "sub" }, "Loading issue…"));
  let data;

  try {
    data = await api("GET", `/api/admin/issues/${id}`);
  } catch (error) {
    if (pageVersion !== routeVersion) {
      return;
    }

    show(errorBox(error));

    return;
  }

  if (pageVersion !== routeVersion) {
    return;
  }

  const { issue, samples, daily, today } = data;
  const message = h("p", { className: "error-text detail-message", role: "alert" });
  const project = issue.project_name;
  const status = ["open", "resolved", "ignored"].includes(issue.status) ? issue.status : "open";
  let changing = false;

  async function setStatus(nextStatus) {
    if (changing) {
      return;
    }

    changing = true;
    statusButtons.forEach((button) => {
      button.disabled = true;
    });
    message.textContent = "";

    try {
      await api("PATCH", `/api/admin/issues/${id}`, { status: nextStatus });
      if (pageVersion === routeVersion) {
        await issuePage(id);
      }

    } catch (error) {
      message.textContent = error.message;
      statusButtons.forEach((button) => {
        button.disabled = false;
      });
    } finally {
      changing = false;
    }
  }

  async function remove() {
    if (!confirm("Delete this issue and its samples? New events will create it again.")) {
      return;
    }

    try {
      await api("DELETE", `/api/admin/issues/${id}`);
      if (pageVersion === routeVersion) {
        location.hash = "#/issues";
      }

    } catch (error) {
      message.textContent = error.message;
    }
  }

  const statusButtons = ["resolved", "ignored", "open"].filter((nextStatus) => nextStatus !== issue.status).map((nextStatus) => h("button", {
    type: "button",
    className: nextStatus === "resolved" ? "primary" : "",
    disabled: issue.status === nextStatus,
    onclick: () => setStatus(nextStatus),
  }, nextStatus === "resolved" ? icon("check") : null, nextStatus === "open" ? "Reopen" : nextStatus === "resolved" ? "Resolve issue" : "Ignore"));
  const metadata = h("div", { className: "detail-metadata" },
    detailFact("Total events", Number(issue.count).toLocaleString()),
    detailFact("First seen", ago(issue.first_seen), when(issue.first_seen)),
    detailFact("Last seen", ago(issue.last_seen), when(issue.last_seen)),
    detailFact("Latest release", issue.last_release || "Unversioned", null, true),
  );
  let sampleIndex = 0;
  const sampleView = h("div", { className: "detail-sample-view" });
  const sampleCount = h("span", { className: "detail-sample-count", role: "status" });
  const previous = h("button", { type: "button", title: "Previous sample", ariaLabel: "Previous sample", onclick: () => renderSample(sampleIndex - 1) }, icon("chevron-left"));
  const next = h("button", { type: "button", title: "Next sample", ariaLabel: "Next sample", onclick: () => renderSample(sampleIndex + 1) }, icon("chevron-right"));

  function renderSample(index) {
    sampleIndex = Math.max(0, Math.min(samples.length - 1, index));
    previous.disabled = sampleIndex === 0;
    next.disabled = sampleIndex >= samples.length - 1;
    sampleCount.textContent = samples.length ? `${sampleIndex + 1} of ${samples.length}` : "0 samples";
    sampleView.replaceChildren(samples.length ? sampleCard(samples[sampleIndex], issue.project_id) : h("div", { className: "card detail-empty" }, icon("activity"), h("h3", {}, "No event samples yet"), h("p", { className: "sub" }, "Counts are recorded, but no sample is stored for this issue.")));
  }

  renderSample(0);
  show(h("div", { className: "issue-detail" },
    h("div", { className: "detail-breadcrumb" }, h("a", { href: "#/issues" }, icon("arrow-left"), "Issues"), h("span", {}, "/"), project ? h("span", {}, project) : null, project ? h("span", {}, "/") : null, h("span", { className: "detail-issue-id" }, `OOOPS-${issue.id}`)),
    h("div", { className: "detail-heading" },
      h("div", { className: "detail-eyebrow" }, levelBadge(issue.level), h("span", { className: `detail-status detail-status-${status}` }, h("span", { className: "detail-status-dot" }), status)),
      h("h1", {}, issue.type || "Application error"),
      h("p", { className: "detail-error-message" }, issue.message),
      h("div", { className: "detail-action-row" }, h("div", { className: "detail-status-actions" }, statusButtons), h("button", { type: "button", className: "danger detail-delete", onclick: remove }, icon("trash"), "Delete issue")),
      message,
    ),
    h("div", { className: "card detail-overview" }, metadata),
    h("section", { className: "card detail-activity" },
      h("div", { className: "detail-section-head" }, h("h2", {}, "Event activity"), h("span", { className: "detail-period" }, icon("clock"), "Last 30 days · UTC")),
      dailyChart(daily, today),
    ),
    h("section", { className: "detail-samples" },
      h("div", { className: "detail-section-head" }, h("h2", {}, "Event sample"), h("div", { className: "detail-sample-nav" }, sampleCount, previous, next)),
      sampleView,
    ),
    h("details", { className: "detail-fingerprint" }, h("summary", {}, "Issue fingerprint"), h("code", {}, issue.fingerprint)),
  ));
}

function detailFact(label, value, description, mono = false) {
  return h("div", { className: "detail-fact" }, h("span", { className: "detail-label" }, label), h("strong", { className: mono ? "detail-mono" : "", title: String(value) }, value), description ? h("span", { className: "detail-fact-note" }, description) : null);
}

function dailyChart(daily, today) {
  const days = 30;
  const counts = new Map(daily.map((row) => [row.day, Number(row.count)]));
  const values = Array.from({ length: days }, (_, index) => ({ day: today - days + 1 + index, count: counts.get(today - days + 1 + index) || 0 }));
  const max = Math.max(1, ...values.map((row) => row.count));
  const total = values.reduce((sum, row) => sum + row.count, 0);
  const date = (day) => new Date(day * 86400000).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  const chart = svg("svg", { viewBox: "0 0 900 100", class: "detail-chart", width: "100%", height: "70", role: "img", "aria-label": `${total.toLocaleString()} events over 30 days. Peak ${max === 1 && total === 0 ? 0 : max} events per day. Full daily counts below.`, preserveAspectRatio: "none" });

  for (const y of [1, 33, 65, 97]) {
    chart.append(svg("line", { x1: 0, x2: 900, y1: y, y2: y, class: "detail-chart-grid" }));
  }

  for (const [index, row] of values.entries()) {
    const barHeight = row.count === 0 ? 2 : Math.max(3, (row.count / max) * 88);
    const rect = svg("rect", { x: index * 30 + 5, y: 97 - barHeight, width: 20, height: barHeight, rx: 3, class: row.count === 0 ? "detail-bar-empty" : "detail-bar" });
    const title = svg("title", {});
    title.textContent = `${date(row.day)}: ${row.count.toLocaleString()} events`;
    rect.append(title);
    chart.append(rect);
  }

  return h("div", { className: "detail-chart-area" },
    h("div", { className: "detail-chart-summary" }, h("strong", {}, total.toLocaleString()), h("span", { className: "sub" }, "events in this period"), h("span", { className: "detail-chart-peak" }, `Peak ${total === 0 ? 0 : max.toLocaleString()} / day`)),
    chart,
    h("div", { className: "detail-chart-dates" }, h("span", {}, date(today - 29)), h("span", {}, date(today - 15)), h("span", {}, `${date(today)} · Today`)),
    h("details", { className: "detail-daily-data" }, h("summary", {}, "View daily counts"), h("div", { className: "detail-daily-grid" }, values.map((row) => h("div", {}, h("span", {}, date(row.day)), h("strong", {}, row.count.toLocaleString()))))),
  );
}

function sampleCard(sample, projectId) {
  const data = sample.data || {};
  const rest = { ...data };
  delete rest.stack;
  const stack = data.stack ? String(data.stack) : "";
  const stackBody = h("div", { className: "detail-stack-lines", tabIndex: 0, ariaLabel: "Stack trace" });
  const mapContainer = h("div", {});
  let displayedStack = stack;
  const copyMessage = h("span", { className: "detail-copy-status", role: "status" });
  const copy = h("button", { type: "button", className: "detail-code-button", disabled: !stack, onclick: async () => {
    try {
      await navigator.clipboard.writeText(displayedStack);
      copyMessage.textContent = "Copied";
    } catch {
      copyMessage.textContent = "Select the trace to copy";
    }
  } }, icon("copy"), "Copy");
  const wrap = h("button", { type: "button", className: "detail-code-button", ariaPressed: "false", onclick: () => {
    const wrapped = stackBody.classList.toggle("is-wrapped");
    wrap.setAttribute("aria-pressed", String(wrapped));
  } }, "Wrap lines");

  function renderStack(value) {
    displayedStack = value;
    stackBody.replaceChildren();

    if (value) {
      value.split("\n").forEach((line, index) => {
        const number = h("span", { className: "detail-line-number" }, index + 1);
        number.setAttribute("aria-hidden", "true");
        stackBody.append(h("div", { className: index === 0 ? "detail-stack-line detail-stack-first" : "detail-stack-line" }, number, h("code", {}, line || " ")));
      });
    } else {
      stackBody.append(h("p", { className: "detail-stack-empty" }, "No stack trace was included in this event."));
    }
  }

  renderStack(stack);

  if (stack && typeof SnagSourceMaps !== "undefined") {
    SnagSourceMaps.attach({ projectId, release: sample.release, stack, container: mapContainer, onChange: renderStack });
  }

  return h("div", { className: "detail-sample" },
    h("div", { className: "card detail-sample-meta" },
      detailFact("Captured", when(sample.ts)),
      detailFact("Environment", sample.environment || "Not provided", null, true),
      detailFact("Release", sample.release || "Unversioned", null, true),
    ),
    h("div", { className: "detail-stack" },
      h("div", { className: "detail-stack-head" }, h("div", { className: "detail-code-title" }, h("span", { className: "detail-code-mark" }, "</>"), "Stack trace", stack ? h("span", { className: "detail-line-count" }, `${stack.split("\n").length} lines`) : null), h("div", { className: "detail-code-actions" }, copyMessage, wrap, copy)),
      stackBody,
      mapContainer,
    ),
    h("div", { className: "card detail-context" }, h("div", { className: "detail-section-head" }, h("h3", {}, "Event context"), null),
      Object.keys(rest).length ? h("dl", { className: "detail-context-list" }, Object.entries(rest).map(([key, value]) => h("div", {}, h("dt", {}, key), h("dd", {}, typeof value === "string" ? value : h("pre", {}, JSON.stringify(value, null, 2)))))) : h("p", { className: "sub" }, "No additional context was included."),
    ),
  );
}

// Projects

function setupSnippet(project) {
  const endpoint = `${location.origin}/api/ingest`;

  return [
    'import { init } from "ooops-client";',
    "",
    "init({",
    `  endpoint: "${endpoint}",`,
    `  key: "${project.public_key}",`,
    '  release: "1.0.0",',
    '  environment: "production",',
    "});",
  ].join("\n");
}

async function copyProjectValue(value, button, message) {
  try {
    await navigator.clipboard.writeText(value);
    button.replaceChildren(icon("check"), "Copied");
    message.textContent = "";
  } catch {
    message.textContent = "Clipboard unavailable. Select and copy the value manually.";
  }
}

function projectDialog(title, content) {
  const close = h("button", { type: "button", className: "dialog-close", ariaLabel: "Close", onclick: () => dialog.close() }, icon("close"));
  const dialog = h("dialog", { className: "project-dialog", ariaLabel: title, onclose: () => dialog.remove() }, close, content);
  app.append(dialog);
  dialog.showModal();
}

function projectTable(projects) {
  const rows = projects.map((project) => {
    const today = project.today_items + project.today_dropped;
    const button = h("button", {
      type: "button", className: "project-open", ariaLabel: `Manage ${project.name}`,
      onclick: () => projectDialog(project.name, projectCard(project)),
    }, icon("folder"), h("span", {}, project.name));

    return h("tr", {},
      h("td", {}, button),
      h("td", {}, h("div", { className: "settings-mono" }, `${today.toLocaleString()} / ${project.daily_item_cap.toLocaleString()}`),
        h("progress", { max: project.daily_item_cap, value: Math.min(today, project.daily_item_cap), ariaLabel: "Daily usage" })),
      h("td", { className: "num" }, project.today_dropped.toLocaleString()),
      h("td", { className: "num" }, project.daily_new_issue_cap.toLocaleString()),
      h("td", { className: "num" }, project.max_issues.toLocaleString()),
      h("td", { className: "sub", title: when(project.created_at) }, new Date(project.created_at).toLocaleDateString()),
      h("td", {}, icon("chevron-right")),
    );
  });

  return h("div", { className: "project-table" }, h("table", { ariaLabel: "Projects" },
    h("thead", {}, h("tr", {}, h("th", {}, "Project"), h("th", {}, "Items today"), h("th", { className: "num" }, "Dropped"),
      h("th", { className: "num" }, "New issues / day"), h("th", { className: "num" }, "Stored issue cap"), h("th", {}, "Created"), h("th", {}, ""))),
    h("tbody", {}, rows)));
}

async function projectsPage(created) {
  const pageVersion = routeVersion;
  let projects;

  try {
    projects = await loadProjects();
  } catch (error) {
    if (pageVersion === routeVersion) {
      show(errorBox(error));
    }

    return;
  }

  if (pageVersion !== routeVersion) {
    return;
  }

  const name = h("input", { placeholder: "e.g. personal-website", required: true, maxLength: 100 });
  const cap = h("input", { type: "number", min: 1, max: 1000000, required: true, value: 5000 });
  const message = h("p", { className: "error-text", role: "status" });
  const submit = h("button", { type: "submit", className: "primary" }, icon("plus"), "Create project");
  const form = h(
    "form",
    {
      className: "project-create-form",
      onsubmit: async (event) => {
        event.preventDefault();
        submit.disabled = true;
        message.textContent = "";

        try {
          const project = await api("POST", "/api/admin/projects", { name: name.value, daily_item_cap: Number(cap.value) });
          if (pageVersion === routeVersion) {
            await projectsPage(project);
          }

        } catch (error) {
          message.textContent = error.message;
        } finally {
          submit.disabled = false;
        }
      },
    },
    h("label", {}, "Project name", name),
    h("label", {}, "Daily item cap", cap),
    submit,
  );
  const create = h("button", {
    type: "button", className: "primary",
    onclick: () => {
      message.textContent = "";
      form.reset();
      cap.value = "5000";
      projectDialog("Create project", h("section", { className: "project-create" }, h("h2", {}, "Create project"), form, message));
      name.focus();
    },
  }, icon("plus"), "Create project");

  show(
    h("div", { className: "page-head projects-head" }, h("h1", {}, "Projects", h("span", { className: "tab-count" }, projects.length)), create),
    projects.length ? projectTable(projects) : h("div", { className: "card settings-empty" }, icon("folder"), h("h2", {}, "No projects yet"), h("p", { className: "sub" }, "Create a project to get a public key and connect your app.")),
  );

  if (created) {
    const snippet = setupSnippet(created);
    const copyMessage = h("p", { className: "error-text", role: "status" });
    const copy = h("button", { type: "button", onclick: () => copyProjectValue(snippet, copy, copyMessage) }, icon("copy"), "Copy snippet");
    const setup = h("section", { className: "card project-setup" },
      h("div", { className: "settings-card-head" }, h("div", {}, h("h2", {}, `Connect ${created.name}`), h("p", { className: "sub" }, "Install ooops-client, then initialize it in your app.")), copy),
      h("pre", {}, h("code", {}, snippet)),
      h("p", { className: "sub" }, "The public ingest key identifies this project. It does not grant dashboard access."),
      copyMessage,
    );
    projectDialog(`Connect ${created.name}`, setup);
  }
}

function projectCard(project) {
  const pageVersion = routeVersion;
  const message = h("p", { className: "error-text", role: "status" });
  const inputs = {
    daily_item_cap: h("input", { type: "number", min: 1, max: 1000000, required: true, value: project.daily_item_cap }),
    daily_new_issue_cap: h("input", { type: "number", min: 1, max: 1000000, required: true, value: project.daily_new_issue_cap }),
    max_issues: h("input", { type: "number", min: 1, max: 1000000, required: true, value: project.max_issues }),
  };
  const key = h("input", { type: "password", readOnly: true, value: project.public_key, className: "project-key", title: "Public ingest key" });
  key.setAttribute("aria-label", `Public ingest key for ${project.name}`);
  const reveal = h("button", {
    type: "button",
    onclick: () => {
      const hidden = key.type === "password";
      key.type = hidden ? "text" : "password";
      reveal.textContent = hidden ? "Hide" : "Show";
    },
  }, "Show");
  const copy = h("button", { type: "button", onclick: () => copyProjectValue(project.public_key, copy, message) }, icon("copy"), "Copy");
  const saveButton = h("button", { type: "submit", className: "primary" }, "Save limits");
  const rotateButton = h("button", { type: "button", onclick: rotate }, "Rotate key");
  const deleteButton = h("button", { type: "button", className: "danger", onclick: remove }, icon("trash"), "Delete project");

  async function save(event) {
    event.preventDefault();
    saveButton.disabled = true;
    message.textContent = "";

    try {
      await api("PATCH", `/api/admin/projects/${project.id}`, {
        daily_item_cap: Number(inputs.daily_item_cap.value),
        daily_new_issue_cap: Number(inputs.daily_new_issue_cap.value),
        max_issues: Number(inputs.max_issues.value),
      });
      if (pageVersion === routeVersion) {
        await projectsPage();
      }

    } catch (error) {
      message.textContent = error.message;
    } finally {
      saveButton.disabled = false;
    }
  }

  async function rotate() {
    if (!confirm(`Rotate the key of ${project.name}? Apps using the old key stop sending within a minute.`)) {
      return;
    }

    rotateButton.disabled = true;

    try {
      const updated = await api("PATCH", `/api/admin/projects/${project.id}`, { rotate_key: true });
      if (pageVersion === routeVersion) {
        await projectsPage(updated);
      }

    } catch (error) {
      message.textContent = error.message;
    } finally {
      rotateButton.disabled = false;
    }
  }

  async function remove() {
    if (!confirm(`Delete ${project.name} with all its issues? This cannot be undone.`)) {
      return;
    }

    let calls = 0;
    deleteButton.disabled = true;

    try {
      let done = false;

      // Deletion is bounded by the write budget; cleanup resumes after reset.
      for (; !done && calls < 200; calls += 1) {
        message.textContent = calls > 0 ? `Deleting... (${calls})` : "Deleting...";
        const result = await api("DELETE", `/api/admin/projects/${project.id}`);
        done = result.done;

        if (!done && result.retry_after) {
          message.textContent = `${project.name} is deleted; its remaining issues are removed by the cleanup, which continues after 00:00 UTC.`;

          return;
        }
      }

      if (pageVersion === routeVersion) {
        await projectsPage();
      }

    } catch (error) {
      if (error.status !== 429) {
        message.textContent = error.message;
      } else if (calls === 0) {
        message.textContent = `${project.name} was not deleted: today's write budget is used up. Try again after 00:00 UTC.`;
      } else {
        message.textContent = `${project.name} is deleted; its remaining issues are removed by the cleanup, which continues after 00:00 UTC.`;
      }
    } finally {
      deleteButton.disabled = false;
    }
  }

  const today = project.today_items + project.today_dropped;
  const progress = h("progress", { max: project.daily_item_cap, value: Math.min(today, project.daily_item_cap) });
  progress.setAttribute("aria-label", `Today's items for ${project.name}`);

  return h(
    "section",
    { className: "card project-card" },
    h("div", { className: "settings-card-head" }, h("div", { className: "project-title" }, h("span", { className: "project-symbol" }, icon("folder")), h("div", {}, h("h2", {}, project.name), h("p", { className: "sub" }, `Created ${when(project.created_at)}`)))),
    h("div", { className: "project-key-section" }, h("div", { className: "settings-label" }, "Public ingest key"), h("div", { className: "project-key-row" }, key, reveal, copy)),
    h("div", { className: "project-today" }, h("div", { className: "settings-card-head" }, h("span", {}, "Items today"), h("span", { className: "settings-mono" }, `${today.toLocaleString()} / ${project.daily_item_cap.toLocaleString()}`)), progress, h("p", { className: "sub" }, `${project.today_dropped.toLocaleString()} dropped · ~${project.today_rows_written.toLocaleString()} rows written`)),
    h("form", { className: "project-limits", onsubmit: save }, h("div", { className: "project-limit-inputs" }, h("label", {}, "Daily items", inputs.daily_item_cap), h("label", {}, "New issues / day", inputs.daily_new_issue_cap), h("label", {}, "Stored issues", inputs.max_issues)), h("div", { className: "project-actions" }, saveButton, rotateButton, deleteButton)),
    message,
  );
}

// Usage

async function usagePage() {
  const pageVersion = routeVersion;
  let usage;

  try {
    usage = await api("GET", "/api/admin/usage");
  } catch (error) {
    if (pageVersion === routeVersion) {
      show(errorBox(error));
    }

    return;
  }

  if (pageVersion !== routeVersion) {
    return;
  }

  const totalItems = usage.projects.reduce((total, project) => total + project.items + project.dropped, 0);
  const totalDropped = usage.projects.reduce((total, project) => total + project.dropped, 0);
  const percent = usage.budget > 0 ? usage.rows_written / usage.budget * 100 : 0;
  const budgetProgress = h("progress", { max: usage.budget, value: Math.min(usage.rows_written, usage.budget) });
  budgetProgress.setAttribute("aria-label", "Daily estimated D1 write budget used");
  const status = usage.rows_written >= usage.budget ? "Ingest paused" : usage.rows_written >= usage.counts_only_at ? "Counts only" : "Within budget";
  const rows = usage.projects.map((project) => {
    const items = project.items + project.dropped;
    const progress = h("progress", { max: project.daily_item_cap, value: Math.min(items, project.daily_item_cap) });
    progress.setAttribute("aria-label", `${project.name} daily item cap used`);

    return h(
      "tr",
      {},
      h("td", {}, h("div", { className: "usage-project-name" }, h("span", { className: "usage-project-symbol" }, icon("folder")), project.name)),
      h("td", { className: "usage-cap" }, h("span", { className: "usage-mobile-label" }, "Items / daily cap"), h("div", { className: "settings-mono" }, `${items.toLocaleString()} / ${project.daily_item_cap.toLocaleString()}`), progress),
      h("td", { className: "num" }, h("span", { className: "usage-mobile-label" }, "Dropped"), project.dropped.toLocaleString()),
      h("td", { className: "num" }, h("span", { className: "usage-mobile-label" }, "Rows written"), project.rows_written.toLocaleString()),
    );
  });
  const metric = (label, value, description) => h("div", { className: "card usage-metric" }, h("div", { className: "settings-label" }, label), h("div", { className: "usage-metric-value" }, value.toLocaleString()), h("p", { className: "sub" }, description));

  show(
    h("div", { className: "page-head" }, h("h1", {}, "Usage"), h("span", { className: "usage-day" }, icon("clock"), `${new Date(usage.day * 86400000).toISOString().slice(0, 10)} · UTC`)),
    h("div", { className: "usage-metrics" }, metric("Ingest items", totalItems, "Grouped items, including dropped"), metric("Items dropped", totalDropped, "New issues blocked by collection limits"), metric("System writes", usage.system_rows_written, "Admin operations and cleanup")),
    h("section", { className: `card usage-budget ${percent >= 80 ? "usage-budget-warning" : ""}` },
      h("div", { className: "settings-card-head" }, h("div", {}, h("h2", {}, "Daily write budget"), h("p", { className: "sub" }, "Estimated D1 rows written across the account's D1 database.")), h("span", { className: `usage-status ${percent >= 80 ? "usage-status-warning" : ""}` }, status)),
      h("div", { className: "usage-budget-total" }, h("strong", {}, usage.rows_written.toLocaleString()), h("span", { className: "sub" }, ` / ${usage.budget.toLocaleString()} rows`), h("span", { className: "usage-percent settings-mono" }, `${percent.toFixed(1)}% used`)),
      budgetProgress,
      h("div", { className: "usage-budget-scale sub" }, h("span", {}, "0"), h("span", {}, `Counts only at ${usage.counts_only_at.toLocaleString()}`), h("span", {}, usage.budget.toLocaleString())),
      h("div", { className: "usage-budget-note" }, icon("clock"), h("span", {}, "Resets at 00:00 UTC. At 80%, only counts are stored. At 100%, ingest pauses until reset.")),
    ),
    h("section", { className: "card usage-projects" }, h("div", { className: "settings-card-head" }, h("div", {}, h("h2", {}, "Usage by project"), h("p", { className: "sub" }, "Grouped ingest items and estimated database writes.")), h("span", { className: "settings-count" }, `${usage.projects.length} ${usage.projects.length === 1 ? "project" : "projects"}`)),
      rows.length ? h("div", { className: "usage-table-scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Project"), h("th", {}, "Items / daily cap"), h("th", { className: "num" }, "Dropped"), h("th", { className: "num" }, "Rows written"))), h("tbody", {}, rows))) : h("div", { className: "settings-empty" }, icon("activity"), h("h2", {}, "No project usage yet"), h("p", { className: "sub" }, "Create a project and connect an app to start collecting events."), h("a", { href: "#/projects" }, "Go to projects →")),
    ),
    h("p", { className: "sub usage-footnote" }, "An ingest item groups repeated events with the same fingerprint in one batch. Write estimates include ingest, admin operations, and cleanup. Other applications sharing your Cloudflare account may use additional D1 resources."),
  );
}

// Router

let routeVersion = 0;

async function route() {
  if (authProblem) {
    return;
  }

  if (!authMode) {
    return;
  }

  if (authMode === "access" && location.hash === "#/login") {
    location.replace("#/issues");

    return;
  }

  const pageVersion = ++routeVersion;
  const hash = location.hash || "#/issues";
  const issueMatch = /^#\/issue\/(\d+)$/.exec(hash);

  try {
    if (hash === "#/login") {
      document.title = "Log in · Ooops!";
      renderNav("login");
      loginPage();
    } else if (issueMatch) {
      document.title = "Issue details · Ooops!";
      renderNav("issues");
      await issuePage(Number(issueMatch[1]));
    } else if (hash === "#/projects") {
      document.title = "Projects · Ooops!";
      renderNav("projects");
      await projectsPage();
    } else if (hash === "#/analytics") {
      document.title = "Analytics · Ooops!";
      renderNav("activity");
      await analyticsPage();
    } else if (hash === "#/usage") {
      document.title = "Usage · Ooops!";
      renderNav("usage");
      await usagePage();
    } else {
      document.title = "Issues · Ooops!";
      renderNav("issues");
      await issuesPage();
    }
  } catch (error) {
    if (pageVersion === routeVersion && !(error instanceof ApiError && error.status === 401)) {
      show(errorBox(error));
    }
  }
}

async function boot() {
  renderNav("login");
  show(loginLayout(h("div", { className: "login-form", role: "status" }, h("h2", {}, "Opening your workspace…"))));

  try {
    const auth = await api("GET", "/api/auth");

    if (auth.mode !== "access" && auth.mode !== "password") {
      throw new Error("Unexpected authentication mode");
    }

    authMode = auth.mode;
    await route();
  } catch {
    if (!authProblem) {
      accessProblem("unavailable");
    }
  }
}

window.addEventListener("hashchange", route);
boot();
