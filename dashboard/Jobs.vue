<script setup>
import { ref } from "vue";
import { Trash2 } from "@lucide/vue";
import { api } from "./api";
import { useResource } from "./data";
import { ago, interval, when } from "./time";
// Optional, because a failure must not close a dialog that shows a new token.
const { data, error, refresh } = useResource("/api/admin/jobs", { optional: true });
const busy = ref(false);
const message = ref("");
async function remove(job) {
  if (
    busy.value ||
    !confirm("Stop watching " + job.name + "? It comes back when the app reports it again.")
  ) {
    return;
  }

  busy.value = true;
  message.value = "";
  try {
    const query = new URLSearchParams({ project_id: job.project_id, name: job.name });
    await api("DELETE", "/api/admin/jobs?" + query);
    refresh();
  } catch (e) {
    message.value = e.message;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <p v-if="error" role="alert" class="error mt-5">
    {{ error }}
    <button @click="refresh">Try again</button>
  </p>
  <section v-else-if="data?.jobs.length" class="mt-7">
    <h2 class="mb-3">Scheduled jobs</h2>
    <div class="card overflow-hidden">
      <table aria-label="Scheduled jobs" class="table-fixed">
        <thead>
          <tr>
            <th>Job</th>
            <th class="w-36 max-sm:hidden">Runs</th>
            <th class="w-32">Last good run</th>
            <th class="w-14"><span class="sr-only">Delete</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="job in data.jobs" :key="job.project_id + ' ' + job.name">
            <td>
              <span class="block truncate font-semibold">{{ job.name }}</span>
              <span class="sub block truncate">{{ job.project_name }}</span>
            </td>
            <td class="text-muted max-sm:hidden">{{ interval(job.every) }}</td>
            <td :title="when(job.last_at)">
              {{ ago(job.last_at) }}
              <span
                v-if="job.late"
                class="block text-xs font-medium text-accent"
                :title="'Late since ' + when(job.due_at)"
              >
                Late
              </span>
            </td>
            <td class="px-2">
              <button
                class="btn icon-btn text-muted hover:text-accent"
                :aria-label="'Delete job ' + job.name"
                :disabled="busy"
                @click="remove(job)"
              >
                <Trash2 />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="message" role="alert" class="error mt-3">{{ message }}</p>
  </section>
</template>
