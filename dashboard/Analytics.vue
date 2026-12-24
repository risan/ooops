<script setup>
import { computed } from "vue";
import { RefreshCw } from "@lucide/vue";
import { days, useProjectFilter, useResource } from "./data";
import ActivityChart from "./ActivityChart.vue";
import Level from "./Level.vue";
import ProjectPicker from "./ProjectPicker.vue";
const { projects, project, error: projectError, refresh: retry } = useProjectFilter();
const { data, error, loading, refresh } = useResource(() => {
  if (!projects.value) {
    return null;
  }

  const params = new URLSearchParams({ days: days.value });
  if (project.value !== "all") {
    params.set("project_id", project.value);
  }

  return "/api/admin/analytics?" + params;
});
const total = computed(() => data.value?.totals.events);
const labels = {
  events: "Retained events",
  active_issues: "Active issues",
  open_issues: "Open active issues",
  new_issues: "New issues",
};
</script>
<template>
  <div class="page-head">
    <h1>Analytics</h1>
    <div class="flex items-center flex-wrap gap-3 max-sm:w-full">
      <ProjectPicker
        v-if="projects"
        v-model="project"
        :projects="projects"
        class="max-lg:w-72 max-sm:w-full"
      />
      <div
        role="group"
        aria-label="Time range"
        class="analytics-range flex gap-1 rounded-lg p-1 border border-line bg-white"
      >
        <button
          v-for="n in [7, 30]"
          :key="n"
          class="rounded-md px-3 py-1 max-sm:py-1.5 font-medium text-[13px] aria-pressed:bg-ink aria-pressed:text-white"
          :aria-pressed="days === n"
          @click="days = n"
        >
          {{ n }} days
        </button>
      </div>
      <button
        class="btn icon-btn ml-auto"
        aria-label="Refresh analytics"
        :disabled="loading"
        @click="refresh"
      >
        <RefreshCw />
      </button>
    </div>
  </div>
  <div v-if="projectError || error" class="card empty" role="alert">
    {{ projectError || error }}
    <button @click="projectError ? retry() : refresh()">Try again</button>
  </div>
  <p v-else-if="!data" role="status">Loading analytics…</p>
  <div v-else class="space-y-5">
    <div class="grid grid-cols-2 xl:grid-cols-4 gap-4">
      <section v-for="(label, key) in labels" :key="key" class="card p-4">
        <p class="sub font-medium">{{ label }}</p>
        <p class="text-2xl mt-1.5 font-semibold">{{ data.totals[key].toLocaleString() }}</p>
      </section>
    </div>
    <p v-if="!total" class="card p-4">
      No retained events in this period. Try another project or a longer range.
    </p>
    <div class="grid lg:grid-cols-[2fr_1fr] gap-4 items-start">
      <ActivityChart :daily="data.daily" :today="data.today" :days="days" />
      <section class="card p-4 space-y-4">
        <h2>Events by level</h2>
        <div v-for="(count, level) in data.levels" :key="level">
          <div class="flex items-center justify-between gap-2 mb-2">
            <Level :level="level" />
            <span>
              {{ count.toLocaleString() }}
              <span class="sub ml-1">{{ total ? Math.round((count / total) * 100) : 0 }}%</span>
            </span>
          </div>
          <progress
            :value="count"
            :max="total || 1"
            :aria-label="level + ' events'"
            :class="
              { error: 'text-coral', warning: 'text-amber-500', info: 'text-blue-500' }[level]
            "
          />
        </div>
      </section>
    </div>
    <section class="card">
      <div class="flex justify-between p-4">
        <h2>Top issues</h2>
        <a class="text-muted hover:text-ink" href="#/issues">All issues →</a>
      </div>
      <a
        v-for="issue in data.top_issues"
        :key="issue.id"
        :href="'#/issue/' + issue.id"
        class="flex items-center gap-4 border-t border-line px-4 py-3 hover:bg-paper"
      >
        <div class="flex-1 min-w-0">
          <p class="truncate font-medium">{{ issue.message }}</p>
          <p class="sub mt-1">
            {{ issue.project_name }} · {{ issue.type || "Event" }} · {{ issue.status }}
          </p>
        </div>
        <Level :level="issue.level" class="max-sm:hidden" />
        <span class="text-right font-medium">
          {{ issue.events.toLocaleString() }}
          <span class="sub block">events</span>
        </span>
      </a>
      <p v-if="!data.top_issues.length" class="sub px-4 pb-4">
        Issues will appear here when events arrive.
      </p>
    </section>
    <p class="sub">
      Based on retained daily counts, including today so far (UTC). Deleted issues and projects are
      excluded. Counts-only mode skips daily counts, and retention cleanup can reduce historical
      totals.
    </p>
  </div>
</template>
