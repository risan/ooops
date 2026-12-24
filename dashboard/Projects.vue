<script setup>
import { ref, nextTick, computed } from "vue";
import { Plus, Folder, ChevronRight, X, Copy, Trash2 } from "@lucide/vue";
import { api } from "./api";
import { useResource } from "./data";
import { environmentNames, useProjectDialog } from "./project-dialog";
import { when } from "./time";
import Jobs from "./Jobs.vue";
const { data, error, refresh } = useResource("/api/admin/projects");
const { view, project, message, notice, show, close, change } = useProjectDialog(data, refresh);
const dialog = ref(null);
const fields = {
  daily_item_cap: "Daily items",
  daily_new_issue_cap: "New issues / day",
  max_issues: "Stored issues",
};
const busy = ref(false);
const savedCap = ref(0);
const visible = ref(false);
const copied = ref(false);
// The environments of the open project. A misspelled name would stop its emails.
const known = ref(null);
const unseen = computed(() =>
  known.value
    ? environmentNames(project.value.alert_text ?? "").filter((name) => !known.value.includes(name))
    : [],
);
async function loadEnvironments(id) {
  known.value = null;
  const query = new URLSearchParams({ project_id: id, limit: 1 });
  try {
    const { environments } = await api("GET", "/api/admin/issues?" + query, undefined, {
      optional: true,
    });
    if (project.value.id === id) {
      known.value = environments;
    }
  } catch {
    // The names are only a hint, so the settings work without them.
  }
}
const title = computed(() =>
  view.value === "create"
    ? "Create project"
    : view.value === "setup"
      ? "Connect " + project.value.name
      : view.value === "token"
        ? "Upload token of " + project.value.name
        : project.value.name,
);
const snippet = computed(() =>
  [
    'import { init } from "./vendor/ooops/index.js";',
    "",
    "init({",
    '  endpoint: "' + location.origin + '/api/ingest",',
    '  key: "' + project.value.public_key + '",',
    '  release: "1.0.0",',
    '  environment: globalThis.location?.hostname === "localhost" ? "development" : "production",',
    "});",
  ].join("\n"),
);
function today(p) {
  return p.today_items + p.today_dropped;
}

let backdrop = false;
function dismiss(event) {
  // The token is shown once, so a stray click must not close it.
  if (backdrop && event.target === dialog.value && !busy.value && view.value !== "token") {
    dialog.value.close();
  }

  backdrop = false;
}

function open(mode, item = { name: "", address: "", daily_item_cap: 5000 }) {
  show(mode, item);
  if (mode === "manage") {
    loadEnvironments(item.id);
  }

  return reveal();
}

async function reveal() {
  savedCap.value = project.value.daily_item_cap;
  copied.value = false;
  visible.value = false;
  await nextTick();
  if (!dialog.value?.open) {
    dialog.value?.showModal();
  }

  dialog.value?.querySelector("[autofocus], .project-setup button")?.focus();
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    copied.value = true;
    message.value = "";
  } catch {
    message.value = "Clipboard unavailable. Select and copy the value manually.";
  }
}

async function remove(item) {
  let calls = 0;
  const pending =
    item.name +
    " is deleted. Cleanup will finish removing its issues after the budget resets at 00:00 UTC.";
  while (calls < 200) {
    message.value = "Deleting…";
    try {
      const result = await api("DELETE", "/api/admin/projects/" + item.id);
      if (result.done) {
        return;
      }

      if (result.retry_after) {
        notice.value = pending;
        return;
      }
    } catch (e) {
      if (e.status !== 429) {
        throw e;
      }

      if (!calls) {
        throw new Error(
          "Today's write budget is used up. Nothing was deleted. Try again after 00:00 UTC.",
        );
      }

      notice.value = pending;
      return;
    }

    calls++;
  }

  notice.value = item.name + " is deleted. Scheduled cleanup will finish removing its issues.";
}

async function save(action) {
  const item = project.value;
  if (busy.value) {
    return;
  }

  if (
    action === "delete" &&
    !confirm("Delete " + item.name + " with all its issues? This cannot be undone.")
  ) {
    return;
  }

  if (
    action === "rotate" &&
    !confirm(
      "Rotate the key of " + item.name + "? Apps using the old key stop sending within a minute.",
    )
  ) {
    return;
  }

  if (
    action === "rotate-token" &&
    !confirm(
      "Rotate the upload token of " +
        item.name +
        "? Builds using the old token stop publishing maps.",
    )
  ) {
    return;
  }

  if (
    action === "revoke-token" &&
    !confirm("Revoke the upload token of " + item.name + "? Builds stop publishing maps.")
  ) {
    return;
  }

  busy.value = true;
  message.value = "";
  notice.value = "";
  try {
    if (action === "delete") {
      await remove(item);
      refresh();
    } else if (await change(action)) {
      await reveal();
      return;
    }

    dialog.value?.close();
  } catch (e) {
    message.value = e.message;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <div class="page-head projects-head">
    <h1 class="flex items-center gap-3">
      Projects
      <span v-if="data" class="tab-count">{{ data.projects.length }}</span>
    </h1>
    <button class="btn primary" @click="open('create')">
      <Plus />
      Create project
    </button>
  </div>
  <p v-if="notice" role="status" class="mb-5">{{ notice }}</p>
  <div v-if="error" class="card empty" role="alert">
    {{ error }}
    <button @click="refresh">Try again</button>
  </div>
  <p v-else-if="!data" role="status">Loading projects…</p>
  <p v-else-if="!data.projects.length" class="empty card">
    Create your first project to get a public key and connect your app.
  </p>
  <div v-else class="card project-table overflow-hidden">
    <table aria-label="Projects" class="table-fixed">
      <thead>
        <tr>
          <th>Project</th>
          <th class="w-[38%] lg:w-44">Items today</th>
          <th class="max-lg:hidden text-right w-28">Dropped</th>
          <th class="max-xl:hidden text-right w-36">New issues / day</th>
          <th class="max-xl:hidden text-right w-36">Stored issue cap</th>
          <th class="max-lg:hidden w-36">Created</th>
          <th class="w-10"></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="p in data.projects" :key="p.id" class="relative hover:bg-paper/80">
          <td>
            <button
              class="project-open flex w-full items-center gap-3 font-semibold after:absolute after:inset-0"
              :aria-label="'Manage ' + p.name"
              @click="open('manage', p)"
            >
              <Folder class="text-muted max-sm:hidden" />
              <span class="min-w-0 text-left leading-tight">
                <span class="block truncate">{{ p.name }}</span>
                <span v-if="p.address" class="sub block truncate font-normal">{{ p.address }}</span>
                <span
                  v-if="p.client_outdated"
                  class="block truncate text-xs font-normal text-amber-800"
                >
                  Old client {{ p.client }}
                </span>
              </span>
            </button>
          </td>
          <td class="text-[13px]">
            {{ today(p).toLocaleString() }} / {{ p.daily_item_cap.toLocaleString() }}
            <progress
              class="mt-2"
              aria-label="Daily usage"
              :max="p.daily_item_cap"
              :value="today(p)"
            />
          </td>
          <td class="max-lg:hidden text-right">{{ p.today_dropped.toLocaleString() }}</td>
          <td class="max-xl:hidden text-right">{{ p.daily_new_issue_cap.toLocaleString() }}</td>
          <td class="max-xl:hidden text-right">{{ p.max_issues.toLocaleString() }}</td>
          <td :title="when(p.created_at)" class="max-lg:hidden text-muted">
            {{ new Date(p.created_at).toLocaleDateString() }}
          </td>
          <td class="px-2 text-muted"><ChevronRight /></td>
        </tr>
      </tbody>
    </table>
  </div>
  <Jobs v-if="data?.projects.length" />
  <dialog
    ref="dialog"
    aria-labelledby="dialog-title"
    class="m-auto max-w-[calc(100%-2rem)] max-h-[90dvh] rounded-2xl shadow-2xl text-ink backdrop:bg-black/35"
    :class="view === 'create' ? 'w-[420px]' : 'w-xl'"
    @pointerdown="backdrop = $event.target === dialog"
    @click="dismiss"
    @cancel="busy && $event.preventDefault()"
    @close="close"
  >
    <div v-if="view">
      <header
        class="flex items-center justify-between gap-4 bg-zinc-100/85 px-5 py-3 border-b border-line"
      >
        <h2 id="dialog-title" class="text-lg">{{ title }}</h2>
        <button
          aria-label="Close"
          type="button"
          class="p-2 -mr-2 rounded-lg hover:bg-zinc-200 text-muted"
          :disabled="busy"
          @click="dialog.close()"
        >
          <X />
        </button>
      </header>
      <div class="p-5">
        <form v-if="view === 'create'" class="space-y-4" @submit.prevent="save('create')">
          <label>
            Project name
            <input
              v-model="project.name"
              autofocus
              class="field"
              placeholder="e.g. personal-website"
              required
              maxlength="100"
            />
          </label>
          <label>
            Website address (optional)
            <input
              v-model="project.address"
              class="field"
              placeholder="e.g. shop.example.com"
              autocapitalize="off"
              spellcheck="false"
            />
          </label>
          <label>
            Daily item cap
            <input
              v-model.number="project.daily_item_cap"
              class="field"
              type="number"
              min="1"
              max="1000000"
              required
            />
          </label>
          <button class="btn primary w-full" :disabled="busy">
            <Plus />
            Create project
          </button>
        </form>
        <section v-else-if="view === 'setup'" class="project-setup space-y-4">
          <p>
            Copy the client into your app from the Ooops checkout. Then start it with the code
            below, and change the import path to where you put it.
          </p>
          <code class="block rounded-lg bg-paper p-3 text-xs wrap-anywhere">
            npm run export:app -- /path/to/app/src/vendor/ooops
          </code>
          <pre class="p-4 bg-ink text-white text-xs rounded-lg whitespace-pre-wrap wrap-anywhere">{{
            snippet
          }}</pre>
          <p class="sub">
            The public ingest key identifies this project. It does not grant dashboard access.
          </p>
          <button class="btn" @click="copy(snippet)">
            <Copy />
            {{ copied ? "Copied" : "Copy snippet" }}
          </button>
          <p class="sub">
            Use the same unique release ID in the client and build. Publish hidden maps from the
            Ooops checkout, then exclude .map files from your deployment.
          </p>
          <code class="block rounded-lg bg-paper p-3 text-xs wrap-anywhere">
            npm run publish:maps -- {{ project.id }} 1.0.0 /path/to/dist
          </code>
        </section>
        <section v-else-if="view === 'token'" class="project-setup space-y-4">
          <p>Copy this token now. It is not shown again.</p>
          <input
            readonly
            :value="project.upload_token"
            aria-label="Upload token"
            class="field bg-paper font-mono"
            @focus="$event.target.select()"
          />
          <p class="sub">
            Save it as the secret OOOPS_UPLOAD_TOKEN of the production build only, never in the
            repository or in preview builds.
          </p>
          <button class="btn" @click="copy(project.upload_token)">
            <Copy />
            {{ copied ? "Copied" : "Copy token" }}
          </button>
        </section>
        <section v-else class="space-y-4">
          <p class="sub">
            Created {{ when(project.created_at) }}
            <template v-if="project.client">· Client {{ project.client }}</template>
          </p>
          <p v-if="project.client_outdated && data" class="sub text-amber-800">
            Version {{ data.latest_client }} is out. Run
            <code>npm run export:app -- /path/to/app/src/vendor/ooops</code>
            in a clean checkout of Ooops, then deploy the app.
          </p>
          <div>
            <p class="font-medium mb-2">Public ingest key</p>
            <div class="flex gap-2 flex-wrap">
              <input
                :type="visible ? 'text' : 'password'"
                readonly
                :value="project.public_key"
                aria-label="Public ingest key"
                class="field bg-paper font-mono flex-1 max-sm:basis-full"
              />
              <button class="btn" @click="visible = !visible">
                {{ visible ? "Hide" : "Show" }}
              </button>
              <button class="btn" @click="copy(project.public_key)">
                <Copy />
                {{ copied ? "Copied" : "Copy" }}
              </button>
            </div>
          </div>
          <div>
            <p class="font-medium mb-1">Source map upload token</p>
            <p class="sub mb-2">
              {{
                project.has_upload_token
                  ? "Active. It can only add source maps to this project."
                  : "Lets a build publish source maps to this project without your login."
              }}
            </p>
            <div class="flex gap-2 flex-wrap">
              <button
                class="btn"
                :disabled="busy"
                @click="save(project.has_upload_token ? 'rotate-token' : 'create-token')"
              >
                {{ project.has_upload_token ? "Rotate token" : "Create token" }}
              </button>
              <button
                v-if="project.has_upload_token"
                class="btn danger"
                :disabled="busy"
                @click="save('revoke-token')"
              >
                Revoke token
              </button>
            </div>
          </div>
          <div class="space-y-2">
            <div class="flex justify-between">
              Items today
              <span>{{ today(project).toLocaleString() }} / {{ savedCap.toLocaleString() }}</span>
            </div>
            <progress aria-label="Items today" :max="savedCap" :value="today(project)" />
            <p class="sub">
              {{ project.today_dropped.toLocaleString() }} dropped · ~{{
                project.today_rows_written.toLocaleString()
              }}
              rows written
            </p>
          </div>
          <form class="space-y-5 border-t border-line pt-4" @submit.prevent="save('limits')">
            <div class="grid sm:grid-cols-2 gap-3">
              <label>
                Project name
                <input v-model="project.new_name" class="field" required maxlength="100" />
              </label>
              <label>
                Website address
                <input
                  v-model="project.new_address"
                  class="field"
                  placeholder="e.g. shop.example.com"
                  autocapitalize="off"
                  spellcheck="false"
                />
              </label>
            </div>
            <div class="project-limit-inputs grid sm:grid-cols-3 gap-3">
              <label v-for="(label, key) in fields" :key="key">
                {{ label }}
                <input
                  v-model.number="project[key]"
                  type="number"
                  class="field"
                  required
                  min="1"
                  max="1000000"
                />
              </label>
            </div>
            <div>
              <label>
                Environments that send emails
                <input
                  v-model="project.alert_text"
                  class="field"
                  maxlength="2100"
                  placeholder="All environments"
                />
              </label>
              <p class="sub mt-1.5">
                Separate names with commas, or leave this empty for all.
                <template v-if="known?.length">Seen so far: {{ known.join(", ") }}.</template>
              </p>
              <p v-if="unseen.length" role="status" class="sub text-amber-800">
                Not among the names seen most: {{ unseen.join(", ") }}. Check the spelling.
              </p>
            </div>
            <div class="flex gap-2 flex-wrap">
              <button class="btn primary" :disabled="busy">Save settings</button>
              <button class="btn" type="button" :disabled="busy" @click="save('rotate')">
                Rotate key
              </button>
              <button
                class="btn danger sm:ml-auto"
                type="button"
                :disabled="busy"
                @click="save('delete')"
              >
                <Trash2 />
                Delete project
              </button>
            </div>
          </form>
        </section>
        <p v-if="message" role="status" class="error mt-4">{{ message }}</p>
      </div>
    </div>
  </dialog>
</template>
<style scoped>
@reference "./style.css";
label {
  @apply block text-[13px] font-medium;
}

label input {
  @apply mt-1.5;
}
</style>
