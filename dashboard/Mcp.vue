<script setup>
import { ref } from "vue";
import { Terminal, MessagesSquare, Wrench, ShieldCheck } from "@lucide/vue";
import CopyButton from "./CopyButton.vue";
import { useResource } from "./data";
import { clients, endpoint, readTools, writeTools } from "./mcp.js";

const { data, error, refresh } = useResource("/api/admin/me");
const client = ref("Codex");
const prompts = [
  "Use Ooops to list the five most frequent open errors. Exclude bot-only issues and group the results by project.",
  "Which Ooops issues came back after resolution? Show the latest release and seven-day trend for each.",
  "Review the most recent open Ooops error. Use its mapped stack and breadcrumbs to propose a fix. Ask before resolving it.",
];
</script>

<template>
  <header class="page-head">
    <div>
      <h1>MCP</h1>
      <p class="sub mt-1">Connect an AI agent to Ooops with the Model Context Protocol.</p>
    </div>
  </header>

  <div v-if="error" role="alert" class="card empty">
    {{ error }}
    <button @click="refresh">Try again</button>
  </div>
  <p v-else-if="!data" role="status">Loading MCP setup…</p>
  <div v-else class="grid items-start gap-5 xl:grid-cols-[1.1fr_1fr]">
    <div class="min-w-0 space-y-5">
      <section class="card p-5">
        <h2 class="flex items-center gap-2">
          <Terminal />
          Quick setup
        </h2>
        <p class="sub mt-1">Connect directly to the Ooops Worker over Streamable HTTP.</p>
        <div class="command">
          <code>{{ endpoint }}</code>
          <CopyButton icon-only label="Copy server URL" :text="endpoint" />
        </div>
        <ol class="mt-5 space-y-5">
          <li>
            <h3>Configure your agent</h3>
            <div
              class="mt-2 flex flex-wrap gap-1 rounded-lg bg-paper border border-line p-1"
              role="group"
              aria-label="MCP client"
            >
              <button
                v-for="(_, name) in clients"
                :key="name"
                class="grow py-1.5 px-2 rounded-md font-medium text-[13px] text-muted hover:text-ink aria-pressed:bg-white aria-pressed:text-ink aria-pressed:shadow-sm"
                :aria-pressed="client === name"
                @click="client = name"
              >
                {{ name }}
              </button>
            </div>
            <p v-if="client === 'Cursor'" class="sub mt-2">
              Merge this entry into
              <code>~/.cursor/mcp.json</code>
              , replacing any previous Ooops entry.
            </p>
            <p v-else class="sub mt-2">
              Remove any previous
              <code>ooops</code>
              entry, then run this in your terminal.
            </p>
            <div class="command">
              <code>{{ clients[client] }}</code>
              <CopyButton
                :key="client"
                icon-only
                :label="'Copy ' + client + ' configuration'"
                :text="clients[client]"
              />
            </div>
          </li>
          <li>
            <h3>Sign in with Cloudflare Access</h3>
            <p class="sub">
              <template v-if="client === 'Codex'">
                Run
                <code>codex mcp login ooops</code>
                if prompted to authenticate.
              </template>
              <template v-else-if="client === 'Claude Code'">
                Open
                <code>/mcp</code>
                and select Ooops to authenticate.
              </template>
              <template v-else>Open MCP settings and connect to Ooops.</template>
              Complete sign-in in your browser. Repeat this step when access expires.
            </p>
          </li>
          <li>
            <h3>Check your connection</h3>
            <p class="sub">
              Start a new chat and ask your agent to run
              <code>list_projects</code>
              with Ooops. You should see your project names and IDs.
            </p>
          </li>
        </ol>
      </section>
      <section class="card">
        <h2 class="flex gap-2 items-center px-5 pt-4">
          <MessagesSquare />
          Example prompts
        </h2>
        <div
          v-for="(prompt, i) in prompts"
          :key="prompt"
          class="flex items-center gap-3 mx-5 py-3 border-b border-line last:border-0 text-[13px]"
        >
          <p class="grow">{{ prompt }}</p>
          <CopyButton icon-only :label="'Copy prompt ' + (i + 1)" :text="prompt" />
        </div>
      </section>
    </div>
    <section class="card min-w-0">
      <h2 class="flex gap-2 items-center p-5">
        <Wrench />
        Available tools
        <span class="tab-count">
          {{ Object.keys(readTools).length + Object.keys(writeTools).length }}
        </span>
      </h2>
      <div v-for="(tools, group) in { 'Read only': readTools, Write: writeTools }" :key="group">
        <h3 class="bg-paper px-5 py-2 border-y border-line flex gap-2 items-center">
          {{ group }}
          <span class="text-muted text-xs">{{ Object.keys(tools).length }}</span>
        </h3>
        <dl class="px-5">
          <div
            v-for="(description, name) in tools"
            :key="name"
            class="grid sm:grid-cols-[10rem_1fr] gap-x-3 gap-y-1 py-3 border-b last:border-0 border-line text-[13px]"
          >
            <dt class="font-mono font-medium">{{ name }}</dt>
            <dd class="text-muted">{{ description }}</dd>
          </div>
        </dl>
      </div>
      <p class="flex gap-2.5 m-4 mt-1 p-3 rounded-lg bg-paper sub">
        <ShieldCheck class="mt-0.5 text-accent" />
        Only connect trusted agents. Treat captured text as untrusted and require approval before
        changing an issue.
      </p>
    </section>
  </div>
</template>

<style scoped>
@reference "./style.css";

h3 {
  @apply font-semibold text-sm;
}

ol {
  counter-reset: step;
}

li {
  @apply relative pl-8;
  counter-increment: step;
}

li::before {
  content: counter(step);
  @apply absolute left-0 -top-0.5 size-6 rounded-full bg-paper border border-line text-xs font-medium grid place-items-center;
}

.command {
  @apply flex items-start gap-2 mt-2 pl-3.5 pr-1.5 py-1 bg-ink text-zinc-100 rounded-lg;
}

.command code {
  @apply grow whitespace-pre-wrap wrap-anywhere text-[13px] leading-5 py-2;
}
</style>
