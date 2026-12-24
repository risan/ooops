<script setup>
import { computed, ref, watch } from "vue";
import {
  ArrowDownWideNarrow,
  Bot,
  ChevronRight,
  ChevronLeft,
  Folder,
  Globe,
  ListFilter,
  RefreshCw,
  RotateCcw,
  Tag,
  Search,
  CornerDownLeft,
  BellOff,
  Check,
  X,
} from "@lucide/vue";
import { clearFilters, filters, useResource, useProjectFilter } from "./data";
import { ago, when } from "./time";
import Level from "./Level.vue";
import { api } from "./api";
import { ignoreBody, ignoredUntil, ignoreOptions, resolvedAfter } from "./triage";
import Picker from "./Picker.vue";
import ProjectPicker from "./ProjectPicker.vue";
const tabs = [
  ["open", "Open"],
  ["resolved", "Resolved"],
  ["ignored", "Ignored"],
  ["", "All issues"],
];
const { projects, project, error: projectError, refresh: retry } = useProjectFilter();
const query = ref(filters.value.q);
const filtered = computed(
  () =>
    filters.value.bots !== "all" ||
    filters.value.environment ||
    filters.value.release ||
    filters.value.regressed ||
    filters.value.level ||
    filters.value.q ||
    filters.value.status !== "open",
);
const limit = 50;
watch(
  [project, projects],
  () => {
    if (projects.value && filters.value.project !== project.value) {
      filters.value.project = project.value;
      filters.value.release = "";
      releases.value = [];
      filters.value.offset = 0;
    }
  },
  { flush: "sync" },
);
watch(
  () => [
    filters.value.level,
    filters.value.bots,
    filters.value.environment,
    filters.value.release,
    filters.value.regressed,
    filters.value.sort,
    filters.value.q,
    filters.value.status,
  ],
  () => {
    filters.value.offset = 0;
  },
  { flush: "sync" },
);
const { data, loading, error, refresh } = useResource(() => {
  if (!projects.value?.length) {
    return null;
  }

  const { status, level, bots, environment, release, regressed, q, sort, offset } = filters.value;
  const params = new URLSearchParams({
    project_id: project.value,
    status,
    level,
    bots,
    environment,
    release,
    regressions: regressed ? "1" : "",
    q,
    sort,
    limit,
    offset,
  });
  return "/api/admin/issues?" + params;
});
// Kept while the next list loads, so that the filters do not disappear.
const environments = ref([]);
const releases = ref([]);
function options(all, names, selected) {
  const values = new Set(names);
  if (selected) {
    values.add(selected);
  }

  return [["", all], ...[...values].map((name) => [name, name])];
}

const environmentOptions = computed(() =>
  options("All environments", environments.value, filters.value.environment),
);
const releaseOptions = computed(() =>
  options("All releases", releases.value, filters.value.release),
);
watch(data, (result) => {
  if (result) {
    environments.value = result.environments;
    releases.value = result.releases;
  }

  if (result && filters.value.offset && filters.value.offset >= result.total) {
    filters.value.offset = Math.max(0, Math.ceil(result.total / limit) - 1) * limit;
  }
});
const selected = ref(new Set());
const busy = ref(false);
const message = ref("");
const allSelected = computed(() => selected.value.size === data.value?.issues.length);
watch(data, () => {
  selected.value.clear();
  message.value = "";
});
// "In next release" needs a release in the project of each selected issue.
const canWait = computed(() =>
  data.value?.issues
    .filter(({ id }) => selected.value.has(id))
    .every(({ project_id: id }) => projects.value.find((item) => item.id === id)?.has_releases),
);
function select(id, on) {
  if (on) {
    selected.value.add(id);
  } else {
    selected.value.delete(id);
  }
}

function selectAll(on) {
  data.value.issues.forEach(({ id }) => select(id, on));
}

async function changeSelected(change) {
  if (busy.value) {
    return;
  }

  busy.value = true;
  message.value = "";
  try {
    await api("PATCH", "/api/admin/issues", { ids: [...selected.value], ...change });
    refresh();
  } catch (e) {
    message.value = e.message;
  } finally {
    busy.value = false;
  }
}
const counts = computed(() => {
  if (!data.value) {
    return {};
  }

  const { counts } = data.value;
  return { ...counts, "": Object.values(counts).reduce((a, b) => a + b, 0) };
});
function clear() {
  query.value = "";
  clearFilters();
}

function search() {
  filters.value.q = query.value.trim();
  refresh();
}
</script>
<template>
  <div class="page-head">
    <h1>Issues</h1>
    <div v-if="projects?.length" class="flex gap-2 min-w-0 max-sm:w-full">
      <ProjectPicker v-model="project" :projects="projects" class="max-sm:flex-1" />
      <button class="btn icon-btn" aria-label="Refresh issues" :disabled="loading" @click="refresh">
        <RefreshCw :class="{ 'motion-safe:animate-spin': loading }" />
      </button>
    </div>
  </div>
  <div v-if="projectError" class="empty card" role="alert">
    {{ projectError }}
    <button @click="retry">Try again</button>
  </div>
  <p v-else-if="!projects" role="status">Loading projects…</p>
  <div v-else-if="!projects.length" class="empty card">
    No projects yet
    <a href="#/projects">Create a project →</a>
  </div>
  <template v-else>
    <div
      role="group"
      aria-label="Issue status"
      class="flex justify-between sm:justify-start sm:gap-7 border-b border-line overflow-x-auto"
    >
      <button
        v-for="[status, name] in tabs"
        :key="status"
        :data-status="status"
        :aria-pressed="status === filters.status"
        class="shrink-0 flex max-sm:flex-col gap-2 items-center font-medium pb-3 pt-1 border-b-2 border-transparent text-muted aria-pressed:text-ink aria-pressed:border-accent hover:text-ink"
        @click="filters.status = status"
      >
        {{ name }}
        <span class="tab-count" :class="{ 'bg-red-100/80 text-accent': status === filters.status }">
          {{ counts[status]?.toLocaleString() ?? "–" }}
        </span>
      </button>
    </div>
    <div class="issues-toolbar flex flex-wrap gap-2.5 my-4 max-sm:[&_.picker-trigger]:px-2">
      <form
        class="btn w-full lg:max-w-md lg:flex-1 focus-within:ring-2 focus-within:ring-zinc-300"
        @submit.prevent="search"
      >
        <Search class="text-muted" />
        <input
          v-model="query"
          class="min-w-0 flex-1 font-normal outline-none focus:outline-none"
          type="search"
          maxlength="200"
          placeholder="Search issues…"
          aria-label="Search message or exception type"
          @input="!$event.target.value && (filters.q = '')"
        />
        <button title="Apply search" class="text-muted"><CornerDownLeft /></button>
      </form>
      <Picker
        v-model="filters.level"
        align-left
        label="Filter by level"
        :options="[
          ['', 'All levels'],
          ['error', 'Error'],
          ['warning', 'Warning'],
          ['info', 'Info'],
        ]"
        :icon="ListFilter"
      />
      <Picker
        v-model="filters.bots"
        label="Filter by traffic"
        :options="[
          ['all', 'All traffic'],
          ['hide', 'Hide bots'],
          ['only', 'Bots only'],
        ]"
        :icon="Bot"
      />
      <Picker
        v-if="environmentOptions.length > 1"
        v-model="filters.environment"
        class="max-sm:min-w-40"
        label="Filter by environment"
        :options="environmentOptions"
        :icon="Globe"
      />
      <Picker
        v-if="releaseOptions.length > 1"
        v-model="filters.release"
        class="max-w-44 max-sm:min-w-40"
        label="Filter by release"
        :options="releaseOptions"
        :icon="Tag"
      />
      <button
        type="button"
        class="btn aria-pressed:bg-zinc-200 aria-pressed:border-ink"
        title="Only issues that came back after they were resolved"
        :aria-pressed="filters.regressed"
        @click="filters.regressed = !filters.regressed"
      >
        <RotateCcw class="text-muted" />
        Regressed
      </button>
      <button
        v-if="filtered"
        class="issues-clear text-muted hover:text-ink max-sm:order-last"
        @click="clear"
      >
        Clear filters
      </button>
      <Picker
        v-model="filters.sort"
        class="ml-auto"
        label="Sort issues"
        :options="[
          ['last_seen', 'Last seen'],
          ['count', 'Most events'],
          ['visits', 'Most page visits'],
        ]"
        :icon="ArrowDownWideNarrow"
      />
    </div>
    <section
      class="issues-results"
      aria-label="Issues list"
      :aria-busy="loading || busy"
      :inert="busy"
    >
      <div class="card overflow-hidden">
        <p v-if="loading" role="status" class="empty">Loading issues…</p>
        <div v-else-if="error" class="empty" role="alert">
          {{ error }}
          <button @click="refresh">Try again</button>
        </div>
        <div v-else-if="!data?.issues.length" class="empty">
          {{ filtered ? "No matching issues" : "No open issues" }}
          <button v-if="filtered" @click="clear">Clear filters</button>
        </div>
        <table v-else class="table-fixed">
          <thead>
            <tr>
              <th class="w-10 pr-0">
                <input
                  type="checkbox"
                  class="block size-4 accent-ink"
                  aria-label="Select all issues on this page"
                  :checked="allSelected"
                  :indeterminate="selected.size > 0 && !allSelected"
                  @change="selectAll($event.target.checked)"
                />
              </th>
              <th>Issue</th>
              <th class="w-24 text-right max-sm:hidden">Events</th>
              <th class="w-32 text-right max-sm:hidden">Last seen</th>
              <th class="w-12 max-sm:hidden"><span class="sr-only">View</span></th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="issue in data.issues"
              :key="issue.id"
              class="relative hover:bg-paper/70"
              :class="{ 'bg-paper': selected.has(issue.id) }"
            >
              <td class="p-0 align-top">
                <label class="relative z-10 block cursor-pointer pl-4 pr-2 pt-4.5 pb-4">
                  <input
                    type="checkbox"
                    class="block size-4 accent-ink"
                    :aria-label="'Select OOOPS-' + issue.id"
                    :checked="selected.has(issue.id)"
                    @change="select(issue.id, $event.target.checked)"
                  />
                </label>
              </td>
              <td class="py-3.5">
                <a
                  :href="'#/issue/' + issue.id"
                  class="issue-link block after:absolute after:inset-0"
                >
                  <span class="flex items-center gap-3">
                    <strong class="issue-type text-[15px] truncate font-semibold">
                      {{ issue.type || "Error" }}
                    </strong>
                    <Level :level="issue.level" />
                  </span>
                  <span
                    class="block font-mono text-[13px] mt-1 text-zinc-700 sm:truncate max-sm:line-clamp-2"
                  >
                    {{ issue.message }}
                  </span>
                </a>
                <div
                  class="flex flex-wrap gap-x-3.5 gap-y-1.5 items-center text-xs text-muted mt-1.5"
                >
                  <span class="inline-flex max-w-full items-center gap-1.5">
                    <Folder class="size-3.5" />
                    <span class="truncate">{{ issue.project_name }}</span>
                  </span>
                  <span class="first-letter:capitalize truncate max-w-80">
                    {{ issue.status }} {{ ignoredUntil(issue) }} {{ resolvedAfter(issue) }}
                  </span>
                  <span
                    v-if="environments.length > 1 && issue.environments.length"
                    class="truncate max-w-44"
                    title="Environments"
                  >
                    {{ issue.environments.join(", ") }}
                  </span>
                  <span
                    v-if="issue.traffic === 1 || issue.traffic === 3"
                    class="inline-flex items-center gap-1 font-medium"
                    title="Estimated from reported user agents"
                  >
                    <Bot class="size-4" />
                    {{ issue.traffic === 1 ? "Likely bot" : "Mixed traffic" }}
                  </span>
                  <span
                    v-if="issue.regressed_at && issue.status === 'open'"
                    class="text-accent font-medium"
                  >
                    Regressed
                  </span>
                  <span
                    v-if="issue.grown_at > Date.now() - 86400000 && issue.status === 'open'"
                    class="text-accent font-medium"
                    :title="'Many more events than usual since ' + when(issue.grown_at)"
                  >
                    Growing
                  </span>
                  <span :title="when(issue.first_seen)">
                    First seen {{ ago(issue.first_seen) }}
                  </span>
                  <code
                    v-if="issue.last_release"
                    class="truncate max-w-44 bg-zinc-100 px-1.5 py-0.5 rounded"
                  >
                    {{ issue.last_release }}
                  </code>
                  <span class="sm:hidden">
                    {{ issue.count.toLocaleString() }}
                    {{ issue.count === 1 ? "event" : "events" }}
                    <template v-if="issue.visits">
                      · {{ issue.visits.toLocaleString() }}
                      {{ issue.visits === 1 ? "visit" : "visits" }}
                    </template>
                    · Last seen
                    {{ ago(issue.last_seen) }}
                  </span>
                </div>
              </td>
              <td class="text-right font-medium max-sm:hidden">
                {{ issue.count.toLocaleString() }}
                <span
                  v-if="issue.visits"
                  class="block text-xs font-normal text-muted"
                  :title="
                    issue.visits_since > issue.first_seen
                      ? 'Page visits since ' + when(issue.visits_since)
                      : 'Page visits in which it happened'
                  "
                >
                  {{ issue.visits.toLocaleString() }} {{ issue.visits === 1 ? "visit" : "visits" }}
                </span>
              </td>
              <td :title="when(issue.last_seen)" class="text-right text-muted max-sm:hidden">
                {{ ago(issue.last_seen) }}
              </td>
              <td class="text-zinc-400 max-sm:hidden"><ChevronRight /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div
        v-if="selected.size"
        role="group"
        aria-label="Change selected issues"
        class="sticky bottom-3 z-20 mt-3 card shadow-lg flex flex-wrap items-center gap-2 px-3 py-2"
      >
        <span role="status" class="font-medium mr-auto max-sm:basis-full">
          {{ selected.size }} selected
        </span>
        <button
          v-if="filters.status !== 'resolved'"
          class="btn primary"
          :disabled="busy"
          @click="changeSelected({ status: 'resolved' })"
        >
          <Check />
          Resolve
        </button>
        <button
          v-if="filters.status !== 'resolved' && canWait"
          class="btn"
          title="For a fix that is not live yet: events from the releases known now do not reopen the issues"
          :disabled="busy"
          @click="changeSelected({ status: 'resolved', next_release: true })"
        >
          In next release
        </button>
        <Picker
          model-value=""
          label="Ignore"
          class="max-sm:min-w-40"
          above
          :options="ignoreOptions"
          :icon="BellOff"
          @update:model-value="changeSelected(ignoreBody($event))"
        />
        <button
          v-if="filters.status !== 'open'"
          class="btn"
          :disabled="busy"
          @click="changeSelected({ status: 'open' })"
        >
          Reopen
        </button>
        <button class="btn icon-btn" aria-label="Clear selection" @click="selected.clear()">
          <X />
        </button>
      </div>
      <p v-if="message" role="alert" class="error mt-3">{{ message }}</p>
      <div v-if="data" class="mt-4 flex justify-between items-center text-muted text-[13px]">
        <span role="status">
          {{ data.total ? filters.offset + 1 : 0 }}–{{
            Math.min(filters.offset + limit, data.total)
          }}
          of {{ data.total.toLocaleString() }} issues
        </span>
        <div class="flex gap-2">
          <button
            aria-label="Previous page"
            class="btn icon-btn"
            :disabled="!filters.offset"
            @click="filters.offset -= limit"
          >
            <ChevronLeft />
          </button>
          <button
            aria-label="Next page"
            class="btn icon-btn"
            :disabled="filters.offset + limit >= data.total"
            @click="filters.offset += limit"
          >
            <ChevronRight />
          </button>
        </div>
      </div>
    </section>
  </template>
</template>
