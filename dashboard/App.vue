<script setup>
import { computed, ref, watchEffect } from "vue";
import {
  Activity,
  Cable,
  ChartNoAxesColumn,
  ChevronLeft,
  CircleAlert,
  Folder,
  LogOut,
} from "@lucide/vue";
import { api, session } from "./api";
import Login from "./Login.vue";
import Issues from "./Issues.vue";
import Detail from "./Detail.vue";
import Projects from "./Projects.vue";
import Analytics from "./Analytics.vue";
import Usage from "./Usage.vue";
import Mcp from "./Mcp.vue";
import { mcpEnabled } from "./mcp.js";

const pages = computed(() => ({
  issues: ["Issues", CircleAlert, Issues],
  projects: ["Projects", Folder, Projects],
  analytics: ["Analytics", Activity, Analytics],
  usage: ["Usage", ChartNoAxesColumn, Usage],
  ...(mcpEnabled(session.mode) && { mcp: ["MCP", Cable, Mcp] }),
}));
const collapsed = ref(localStorage.getItem("ooops.collapsed") === "true");
// The link in an alert email, whose issues can be in any project.
const allIssues = "#/issues/all";
if (location.hash === allIssues) {
  localStorage.setItem("snag.project", "all");
  history.replaceState(null, "", "#/issues");
}

const hash = ref(location.hash);
const issueId = computed(() => /^#\/issue\/(\d+)$/.exec(hash.value)?.[1]);
const active = computed(
  () => Object.keys(pages.value).find((key) => hash.value === "#/" + key) || "issues",
);
const login = computed(() => hash.value === "#/login");
window.addEventListener("hashchange", () => {
  if (location.hash === allIssues) {
    location.reload();
    return;
  }

  hash.value = location.hash;
  window.scrollTo(0, 0);
});
watchEffect(() => {
  if (session.mode === "access" && login.value) {
    location.replace("#/issues");
  }

  const title = session.problem
    ? "Reconnect"
    : login.value
      ? "Log in"
      : issueId.value
        ? "Issue details"
        : pages.value[active.value][0];
  document.title = title + " · Ooops!";
});

function toggle() {
  collapsed.value = !collapsed.value;
  localStorage.setItem("ooops.collapsed", String(collapsed.value));
}

async function logout() {
  if (session.mode === "access") {
    if (
      confirm(
        "Log out of Cloudflare Access? This logs you out across connected Access apps, including Ooops!",
      )
    ) {
      location.assign("/cdn-cgi/access/logout");
    }

    return;
  }

  try {
    await api("POST", "/api/logout");
    location.hash = "#/login";
  } catch (error) {
    alert(error.message);
  }
}

async function boot() {
  try {
    const { mode } = await api("GET", "/api/auth");
    if (!["access", "password"].includes(mode)) {
      throw new Error("Unexpected authentication mode");
    }

    session.mode = mode;
  } catch {
    session.problem ||= "unavailable";
  }
}

boot();
</script>

<template>
  <Login v-if="!session.mode || session.problem || login" />
  <div v-else class="shell" :class="{ 'compact-nav': collapsed }">
    <header class="sidebar bg-ink text-white">
      <a class="brand flex items-center overflow-hidden" href="#/issues" aria-label="Ooops! home">
        <img src="/mark.svg" width="34" height="34" alt="" class="shrink-0" />
        <span class="label ml-2 text-2xl font-bold tracking-tighter">
          <span>Ooops</span>
          <span class="text-coral">!</span>
        </span>
      </a>
      <button
        id="collapse"
        type="button"
        :aria-expanded="!collapsed"
        aria-controls="nav"
        :aria-label="collapsed ? 'Expand sidebar' : 'Collapse sidebar'"
        @click="toggle"
      >
        <ChevronLeft
          class="motion-safe:transition-transform motion-safe:duration-300"
          :class="{ 'rotate-180': collapsed }"
        />
      </button>
      <nav id="nav" aria-label="Main navigation">
        <a
          v-for="([label, icon], key) in pages"
          :key="key"
          :href="'#/' + key"
          :title="label"
          :aria-label="label"
          :aria-current="active === key ? 'page' : undefined"
        >
          <component :is="icon" />
          <span class="label">{{ label }}</span>
        </a>
        <button
          type="button"
          title="Log out"
          aria-label="Log out"
          class="md:mt-auto"
          @click="logout"
        >
          <LogOut />
          <span class="label">Log out</span>
        </button>
      </nav>
    </header>
    <main>
      <div class="mx-auto max-w-[1480px]">
        <Detail v-if="issueId" :key="issueId" :id="issueId" />
        <component :is="pages[active][2]" v-else />
      </div>
    </main>
  </div>
</template>
<style scoped>
@reference "./style.css";
.shell {
  --rail: 204px;
}

.sidebar {
  @apply flex items-center justify-between px-3 py-2;
}

#nav {
  @apply flex gap-1 font-medium max-[360px]:gap-0;
}

#nav a,
#nav button {
  @apply flex items-center overflow-hidden rounded-lg h-11 w-11 max-[360px]:w-10 max-[360px]:px-2.5 gap-3 text-zinc-300 hover:text-white hover:bg-white/5 px-3 transition-colors;
}

#nav .lucide {
  @apply size-5;
}

#nav a[aria-current] {
  @apply bg-white/10 text-white;
}

#nav a[aria-current] .lucide {
  @apply text-coral;
}

#collapse,
.label {
  display: none;
}

main {
  @apply px-4 py-5 sm:px-6 md:py-6 lg:px-8;
}

@media (min-width: 48rem) {
  .compact-nav {
    --rail: 72px;
  }
  .sidebar {
    @apply fixed inset-y-0 left-0 z-20 flex-col items-stretch gap-7 py-5 px-3.5;
    width: var(--rail);
  }
  .brand {
    @apply h-10 pl-[5px];
  }
  #nav {
    @apply flex-col gap-1 flex-1 overflow-y-auto;
  }
  #nav a,
  #nav button {
    @apply h-10 w-full;
  }
  .label {
    @apply block whitespace-nowrap;
  }
  .compact-nav .label {
    opacity: 0;
  }
  #collapse {
    @apply absolute top-[26px] -right-3.5 flex size-7 items-center justify-center rounded-full bg-white text-zinc-600 border border-line shadow-sm hover:text-black hover:bg-paper;
  }
  main {
    margin-left: var(--rail);
  }
  @media (prefers-reduced-motion: no-preference) {
    .sidebar,
    main {
      transition-property: width, margin-left;
      transition-duration: 260ms;
      transition-timing-function: cubic-bezier(0.2, 0.7, 0.25, 1);
    }
    .label {
      transition: opacity 140ms ease 80ms;
    }
    .compact-nav .label {
      transition-delay: 0ms;
    }
  }
}
</style>
