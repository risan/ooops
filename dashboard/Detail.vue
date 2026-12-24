<script setup>
import { computed, nextTick, ref } from "vue";
import { ArrowLeft, BellOff, Check, ChevronLeft, ChevronRight, Trash2 } from "@lucide/vue";
import { api, session } from "./api";
import { showRelease, useResource } from "./data";
import { ago, when } from "./time";
import {
  fixLabel,
  fixRef,
  fixUrl,
  ignoreBody,
  ignoredUntil,
  ignoreOptions,
  resolvedAfter,
} from "./triage";
import CopyButton from "./CopyButton.vue";
import { issuePrompt, mcpEnabled } from "./mcp.js";
import Level from "./Level.vue";
import Picker from "./Picker.vue";
import Sample from "./Sample.vue";
import ActivityChart from "./ActivityChart.vue";
const props = defineProps({ id: String });
const path = "/api/admin/issues/" + props.id;
const { data, error, refresh } = useResource(path);
const issue = computed(() => data.value?.issue);
const index = ref(0);
const sample = computed(() => data.value.samples[index.value]);
const busy = ref(false);
const message = ref("");
const editingFix = ref(false);
const fix = ref("");
const fixMessage = ref("");
const fixInput = ref(null);
function editFix() {
  fix.value = issue.value.fix_ref ?? "";
  fixMessage.value = "";
  editingFix.value = true;
  nextTick(() => fixInput.value.focus());
}

async function saveFix() {
  busy.value = true;
  fixMessage.value = "";
  try {
    const reference = fixRef(fix.value);
    await api("PATCH", path, { fix_ref: reference });
    issue.value.fix_ref = reference;
    editingFix.value = false;
  } catch (e) {
    fixMessage.value = e.message;
  } finally {
    busy.value = false;
  }
}

async function change(changes) {
  if (busy.value) {
    return;
  }

  if (!changes && !confirm("Delete this issue and its samples? New events will create it again.")) {
    return;
  }

  busy.value = true;
  message.value = "";
  try {
    if (changes) {
      const { ok: _ok, ...updated } = await api("PATCH", path, changes);
      Object.assign(issue.value, updated);
    } else {
      await api("DELETE", path);
      if (location.hash === "#/issue/" + props.id) {
        location.hash = "#/issues";
      }
    }
  } catch (e) {
    message.value = e.message;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
    <nav
      aria-label="Breadcrumb"
      class="flex items-center gap-2 sm:gap-3 text-[13px] text-muted min-w-0 max-w-full"
    >
      <a href="#/issues" class="inline-flex items-center shrink-0 gap-2 hover:text-ink">
        <ArrowLeft />
        Issues
      </a>
      <template v-if="issue">
        <span>/</span>
        <span class="truncate">{{ issue.project_name }}</span>
        <span>/</span>
        <code class="text-ink shrink-0">OOOPS-{{ issue.id }}</code>
      </template>
    </nav>
    <CopyButton
      v-if="issue && mcpEnabled(session.mode)"
      :key="index"
      label="Copy for AI"
      :text="issuePrompt(issue.id, index, sample?.ts)"
    />
  </div>
  <div v-if="error" role="alert" class="empty card">
    {{ error }}
    <button @click="refresh">Try again</button>
  </div>
  <p v-else-if="!issue" role="status">Loading issue…</p>
  <template v-else>
    <header class="mb-5">
      <div class="flex flex-wrap gap-3 justify-between items-center mb-2.5">
        <div class="flex gap-3 items-center flex-wrap">
          <h1>{{ issue.type || "Application error" }}</h1>
          <Level :level="issue.level" />
          <span class="flex items-center gap-1.5 font-medium text-xs">
            <span
              class="size-2 rounded-full"
              :class="issue.status === 'open' ? 'bg-amber-500' : 'bg-zinc-400'"
            />
            <span class="first-letter:capitalize wrap-anywhere">
              {{ issue.status }} {{ ignoredUntil(issue) }} {{ resolvedAfter(issue) }}
            </span>
          </span>
        </div>
        <div class="flex items-center gap-2 max-sm:order-last" :inert="busy">
          <button
            v-if="issue.status !== 'resolved'"
            class="btn primary"
            :disabled="busy"
            @click="change({ status: 'resolved' })"
          >
            <Check />
            <span>
              Resolve
              <span class="max-sm:hidden">issue</span>
            </span>
          </button>
          <button
            v-if="issue.status !== 'resolved' && issue.has_releases"
            class="btn"
            title="For a fix that is not live yet: events from the releases known now do not reopen the issue"
            :disabled="busy"
            @click="change({ status: 'resolved', next_release: true })"
          >
            <span>
              <span class="max-sm:hidden">Resolve</span>
              in next release
            </span>
          </button>
          <button
            v-if="issue.status !== 'open'"
            class="btn"
            :class="{ primary: issue.status === 'resolved' }"
            :disabled="busy"
            @click="change({ status: 'open' })"
          >
            Reopen
          </button>
          <Picker
            v-if="issue.status !== 'ignored'"
            model-value=""
            label="Ignore"
            :options="ignoreOptions"
            :icon="BellOff"
            @update:model-value="change(ignoreBody($event))"
          />
          <button
            class="btn icon-btn text-muted hover:text-accent"
            title="Delete issue"
            aria-label="Delete issue"
            :disabled="busy"
            @click="change(null)"
          >
            <Trash2 />
          </button>
        </div>
      </div>
      <p class="font-mono text-zinc-700 leading-6 max-w-[100ch] whitespace-pre-wrap">
        {{ issue.message }}
      </p>
      <p v-if="message" role="alert" class="error mt-3">{{ message }}</p>
    </header>
    <div
      class="grid gap-5 lg:grid-cols-[minmax(0,1fr)_17rem] xl:grid-cols-[minmax(0,1fr)_20rem] items-start"
    >
      <section class="min-w-0 border-t border-line pt-4">
        <div class="flex items-center justify-between gap-2">
          <h2>Event sample</h2>
          <div v-if="data.samples.length > 1" class="flex items-center gap-2">
            <span class="sub mr-1" role="status">{{ index + 1 }} of {{ data.samples.length }}</span>
            <button
              class="btn icon-btn size-8 min-h-8"
              aria-label="Previous sample"
              :disabled="!index"
              @click="index--"
            >
              <ChevronLeft />
            </button>
            <button
              class="btn icon-btn size-8 min-h-8"
              aria-label="Next sample"
              :disabled="index === data.samples.length - 1"
              @click="index++"
            >
              <ChevronRight />
            </button>
          </div>
        </div>
        <Sample v-if="sample" :key="sample.slot" :sample="sample" :project-id="issue.project_id" />
        <p v-else class="card empty mt-4">
          Counts are recorded, but no event sample is stored for this issue.
        </p>
      </section>
      <aside class="grid gap-4 sm:max-lg:grid-cols-2">
        <section class="card p-4">
          <h2>Issue overview</h2>
          <dl class="mt-3 space-y-3 text-[13px]">
            <div class="flex justify-between">
              <dt class="text-muted">Total events</dt>
              <dd class="font-semibold">{{ issue.count.toLocaleString() }}</dd>
            </div>
            <div v-if="issue.visits" class="flex gap-3 justify-between">
              <dt
                class="text-muted"
                title="How many times a page was opened in which this happened"
              >
                Page visits
              </dt>
              <dd class="text-right font-semibold">
                {{ issue.visits.toLocaleString() }}
                <span
                  v-if="issue.visits_since > issue.first_seen"
                  class="mt-1 text-muted text-xs block font-normal"
                >
                  counted since {{ when(issue.visits_since) }}
                </span>
              </dd>
            </div>
            <div
              v-for="[label, time] in [
                ['First seen', issue.first_seen],
                ['Last seen', issue.last_seen],
              ]"
              :key="label"
              class="flex gap-3 justify-between"
            >
              <dt class="text-muted">{{ label }}</dt>
              <dd class="text-right font-medium">
                {{ ago(time) }}
                <span class="mt-1 text-muted text-xs block font-normal">{{ when(time) }}</span>
              </dd>
            </div>
            <div v-if="issue.environments.length" class="flex justify-between gap-4">
              <dt class="text-muted shrink-0">Seen in</dt>
              <dd class="text-right wrap-anywhere">{{ issue.environments.join(", ") }}</dd>
            </div>
            <div class="flex justify-between gap-4">
              <dt class="text-muted shrink-0">Latest release</dt>
              <dd class="font-mono text-right wrap-anywhere">
                <button
                  v-if="issue.last_release"
                  type="button"
                  title="Show all issues of this release"
                  class="text-right underline decoration-zinc-300 underline-offset-2 hover:decoration-current"
                  @click="showRelease(issue.project_id, issue.last_release)"
                >
                  {{ issue.last_release }}
                </button>
                <template v-else>Unversioned</template>
              </dd>
            </div>
            <div
              v-if="issue.first_release && issue.first_release !== issue.last_release"
              class="flex justify-between gap-4"
            >
              <dt class="text-muted shrink-0">First release</dt>
              <dd class="font-mono text-right wrap-anywhere">
                <button
                  type="button"
                  title="Show all issues of this release"
                  class="text-right underline decoration-zinc-300 underline-offset-2 hover:decoration-current"
                  @click="showRelease(issue.project_id, issue.first_release)"
                >
                  {{ issue.first_release }}
                </button>
              </dd>
            </div>
            <div v-if="issue.regressed_at" class="flex justify-between gap-4">
              <dt class="text-muted">Last regression</dt>
              <dd :title="when(issue.regressed_at)">{{ ago(issue.regressed_at) }}</dd>
            </div>
            <div v-if="issue.ignore_ended_at" class="flex justify-between gap-4">
              <dt class="text-muted">Ignore ended</dt>
              <dd :title="when(issue.ignore_ended_at)">{{ ago(issue.ignore_ended_at) }}</dd>
            </div>
            <div v-if="issue.grown_at" class="flex justify-between gap-4">
              <dt class="text-muted">Last sudden growth</dt>
              <dd :title="when(issue.grown_at)">{{ ago(issue.grown_at) }}</dd>
            </div>
            <div v-if="!editingFix" class="flex justify-between gap-4">
              <dt class="text-muted shrink-0">Linked fix</dt>
              <dd class="text-right wrap-anywhere">
                <template v-if="issue.fix_ref">
                  <a
                    v-if="fixUrl(issue.fix_ref)"
                    :href="fixUrl(issue.fix_ref)"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="font-mono underline decoration-zinc-300 underline-offset-2 hover:decoration-current"
                  >
                    {{ fixLabel(issue.fix_ref) }}
                  </a>
                  <span v-else class="font-mono">{{ fixLabel(issue.fix_ref) }}</span>
                </template>
                <button
                  type="button"
                  class="ml-2 text-muted hover:text-ink"
                  :aria-label="issue.fix_ref ? 'Edit linked fix' : 'Add linked fix'"
                  @click="editFix"
                >
                  {{ issue.fix_ref ? "Edit" : "Add" }}
                </button>
              </dd>
            </div>
            <form v-else @submit.prevent="saveFix" @keydown.esc="busy || (editingFix = false)">
              <label>
                <span class="text-muted">Linked fix</span>
                <input
                  ref="fixInput"
                  v-model="fix"
                  class="field mt-1.5"
                  maxlength="300"
                  :readonly="busy"
                  placeholder="GitHub address or owner/repo#123"
                />
              </label>
              <p v-if="fixMessage" role="alert" class="error mt-1.5">{{ fixMessage }}</p>
              <div class="mt-2 flex justify-end gap-2">
                <button type="button" class="btn" :disabled="busy" @click="editingFix = false">
                  Cancel
                </button>
                <button class="btn primary" :disabled="busy">Save</button>
              </div>
            </form>
          </dl>
          <details class="mt-4 border-t border-line pt-3 text-[13px]">
            <summary class="font-medium">Issue fingerprint</summary>
            <code class="mt-3 block text-muted wrap-anywhere">{{ issue.fingerprint }}</code>
          </details>
        </section>
        <ActivityChart :daily="data.daily" :today="data.today" :days="30" />
      </aside>
    </div>
  </template>
</template>
