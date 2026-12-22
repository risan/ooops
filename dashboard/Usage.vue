<script setup>
import { computed } from "vue";
import { useResource } from "./data";
const { data, error, refresh } = useResource("/api/admin/usage");
const dropped = computed(() => data.value.projects.reduce((sum, p) => sum + p.dropped, 0));
const items = computed(() => data.value.projects.reduce((sum, p) => sum + p.items, dropped.value));
const status = computed(() => {
  const { rows_written, budget, counts_only_at } = data.value;
  return rows_written >= budget
    ? "Ingest paused"
    : rows_written >= counts_only_at
      ? "Counts only"
      : "Within budget";
});
</script>
<template>
  <div class="page-head">
    <h1>Usage</h1>
    <p v-if="data" class="sub">
      {{ new Date(data.day * 86400000).toISOString().slice(0, 10) }} · UTC
    </p>
  </div>
  <div v-if="error" role="alert" class="card empty">
    {{ error }}
    <button @click="refresh">Try again</button>
  </div>
  <p v-else-if="!data" role="status">Loading usage…</p>
  <div v-else class="space-y-5">
    <div class="grid sm:grid-cols-3 gap-4">
      <div
        v-for="[label, value] in [
          ['Ingest items', items],
          ['Items dropped', dropped],
          ['System writes', data.system_rows_written],
        ]"
        :key="label"
        class="card p-4"
      >
        <p class="sub font-medium">{{ label }}</p>
        <p class="text-2xl mt-1.5 font-semibold">{{ value.toLocaleString() }}</p>
      </div>
    </div>
    <section class="card p-4 space-y-4">
      <div class="flex justify-between flex-wrap gap-2">
        <h2>Daily write budget</h2>
        <span
          class="tab-count"
          :class="{ 'text-accent': data.rows_written >= data.counts_only_at }"
        >
          {{ status }}
        </span>
      </div>
      <p>
        {{ data.rows_written.toLocaleString() }} / {{ data.budget.toLocaleString() }} rows ·
        {{ (data.budget ? (data.rows_written / data.budget) * 100 : 0).toFixed(1) }}% used
      </p>
      <progress
        class="h-2.5"
        aria-label="Daily estimated D1 write budget used"
        :max="data.budget || 1"
        :value="data.rows_written"
      />
      <p class="sub">
        Resets at 00:00 UTC. At 80% ({{ data.counts_only_at.toLocaleString() }} rows), only counts
        are stored. At 100%, ingest pauses until reset.
      </p>
    </section>
    <section class="card overflow-hidden">
      <h2 class="p-4">Usage by project</h2>
      <div v-if="data.projects.length" class="overflow-x-auto">
        <table class="min-w-[580px]">
          <thead>
            <tr>
              <th>Project</th>
              <th>Items / daily cap</th>
              <th class="text-right">Dropped</th>
              <th class="text-right">Rows written</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in data.projects" :key="p.name">
              <td class="font-medium max-w-xs">{{ p.name }}</td>
              <td>
                {{ (p.items + p.dropped).toLocaleString() }} /
                {{ p.daily_item_cap.toLocaleString() }}
                <progress
                  :aria-label="p.name + ' daily item cap used'"
                  class="mt-2"
                  :max="p.daily_item_cap"
                  :value="p.items + p.dropped"
                />
              </td>
              <td class="text-right">{{ p.dropped.toLocaleString() }}</td>
              <td class="text-right">{{ p.rows_written.toLocaleString() }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="empty">
        No project usage yet
        <a href="#/projects">Go to projects →</a>
      </div>
    </section>
    <p class="sub">
      Ingest items group repeated events with the same fingerprint in one batch and include dropped
      items. Estimated D1 writes include ingest, admin operations and cleanup. Other apps sharing
      your Cloudflare account may use additional D1 resources.
    </p>
  </div>
</template>
