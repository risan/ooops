<script setup>
import { computed, onMounted, ref } from "vue";
import {
  CodeXml,
  Copy,
  WrapText,
  Box,
  Globe,
  Clock,
  Bot,
  MousePointer2,
  Compass,
  Terminal,
  Network,
  CircleDot,
} from "@lucide/vue";
import { attach } from "./sourcemaps";
import { when } from "./time";
const props = defineProps({ sample: Object, projectId: Number });
const stack = typeof props.sample.data?.stack === "string" ? props.sample.data.stack : "";
const trace = ref(stack);
const lines = computed(() =>
  trace.value.split("\n").map((text) => {
    // Highlight the file and coordinates without rewriting the captured trace.
    const match = text.match(/([^\s()/:]{1,256}:\d{1,16}:\d{1,16})(\)?\s*)$/);
    if (!match) {
      return { text };
    }

    return { text: text.slice(0, match.index), location: match[1], suffix: match[2] };
  }),
);
const maps = ref(null);
const wrapped = ref(true);
const copied = ref("");
const details = computed(() =>
  Object.entries(props.sample.context || {}).filter(([key]) => key !== "bot"),
);
const labels = {
  browser: "Browser",
  os: "Operating system",
  device: "Device",
  viewport: "Viewport",
  screen: "Screen",
};
const icons = new Map([
  ["navigation", Compass],
  ["click", MousePointer2],
  ["fetch", Network],
  ["console", Terminal],
]);
const context = computed(() =>
  Object.entries(props.sample.data || {}).filter(
    ([key]) => !["stack", "breadcrumbs", "display"].includes(key),
  ),
);
function offset(ts) {
  const seconds = (ts - props.sample.ts) / 1000;
  if (Math.abs(seconds) < 1) {
    return Math.round(seconds * 1000) + "ms";
  }

  return (seconds > 0 ? "+" : "") + seconds.toFixed(2) + "s";
}

onMounted(() => {
  if (stack) {
    attach({
      projectId: props.projectId,
      release: props.sample.release,
      stack,
      container: maps.value,
      onChange(value) {
        trace.value = value;
        copied.value = "";
      },
    });
  }
});
async function copy() {
  try {
    await navigator.clipboard.writeText(trace.value);
    copied.value = "Copied";
  } catch {
    copied.value = "Select the trace to copy";
  }
}
</script>
<template>
  <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px] text-muted my-3">
    <span class="inline-flex items-center gap-2" title="Captured">
      <Clock class="size-4" />
      {{ when(sample.ts) }}
    </span>
    <span class="inline-flex items-center gap-2 wrap-anywhere" title="Environment">
      <Globe class="size-4" />
      {{ sample.environment || "No environment" }}
    </span>
    <span class="inline-flex items-center gap-2 font-mono wrap-anywhere" title="Sample release">
      <Box class="size-4" />
      {{ sample.release || "Unversioned" }}
    </span>
    <span
      v-if="sample.context?.bot"
      class="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 px-2 py-0.5 text-xs font-medium text-ink wrap-anywhere"
    >
      <Bot class="size-4" />
      Likely bot · {{ sample.context.bot }}
    </span>
  </div>
  <section class="bg-[#1d1d21] text-white overflow-hidden rounded-xl shadow-xs">
    <div class="flex justify-between items-center flex-wrap gap-3 bg-white/5 py-2.5 px-4">
      <h2 class="flex items-center gap-2 text-sm">
        <CodeXml class="text-coral" />
        Stack trace
      </h2>
      <div v-if="stack" class="flex items-center gap-2 text-xs">
        <span role="status">{{ copied }}</span>
        <button
          class="code-button"
          aria-label="Wrap lines"
          title="Wrap lines"
          :aria-pressed="wrapped"
          @click="wrapped = !wrapped"
        >
          <WrapText />
          <span class="max-sm:sr-only">Wrap lines</span>
        </button>
        <button class="code-button" aria-label="Copy" title="Copy stack trace" @click="copy">
          <Copy />
          <span class="max-sm:sr-only">Copy</span>
        </button>
      </div>
    </div>
    <div
      v-if="stack"
      tabindex="0"
      aria-label="Stack trace"
      class="overflow-auto max-h-[32rem] py-3 text-[13px] leading-6 font-mono"
    >
      <div
        v-for="(line, index) in lines"
        :key="index"
        class="detail-stack-line flex gap-3 py-0.5 px-4 hover:bg-white/5"
        :class="{
          'text-red-200': index === 0 || line.text.startsWith('Caused by: '),
          'w-max min-w-full': !wrapped,
        }"
      >
        <span class="text-right w-6 shrink-0 text-zinc-400 select-none" aria-hidden="true">
          {{ index + 1 }}
        </span>
        <code :class="wrapped ? 'whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre'">
          <span>{{ line.text }}</span>
          <span class="text-orange-200">{{ line.location }}</span>
          <span>{{ line.suffix }}</span>
        </code>
      </div>
    </div>
    <p v-else class="p-4 text-zinc-300">No stack trace was included in this event.</p>
    <div ref="maps" class="text-[13px] wrap-anywhere" />
  </section>
  <section v-if="sample.breadcrumbs?.length" class="card mt-5 overflow-hidden">
    <div class="flex items-center justify-between gap-2 px-4 py-3 border-b border-line">
      <h2>Breadcrumbs</h2>
      <span class="text-xs text-muted">Time from event</span>
    </div>
    <ol class="py-1.5 px-4 text-[13px]">
      <li v-for="(step, i) in sample.breadcrumbs" :key="i" class="flex gap-2.5 items-start py-2">
        <component :is="icons.get(step.category) || CircleDot" class="text-muted mt-0.5 size-4" />
        <div class="flex flex-wrap gap-x-3 gap-y-1 items-baseline flex-1 min-w-0 wrap-anywhere">
          <span class="w-20 font-medium capitalize">{{ step.category }}</span>
          <code class="flex-1 min-w-[min(100%,10rem)]">{{ step.message }}</code>
        </div>
        <span class="text-muted text-xs tabular-nums mt-0.5" :title="when(step.ts)">
          {{ offset(step.ts) }}
        </span>
      </li>
    </ol>
  </section>
  <section class="card mt-5 overflow-hidden">
    <h2 class="px-4 py-3">Event context</h2>
    <dl
      v-if="details.length"
      class="grid grid-cols-2 sm:grid-cols-3 gap-4 px-4 py-3 border-t border-line bg-paper/60"
    >
      <div v-for="[key, value] in details" :key="key">
        <dt class="text-xs text-muted">{{ labels[key] }}</dt>
        <dd class="font-medium text-[13px] mt-1">{{ value }}</dd>
      </div>
    </dl>
    <dl v-if="context.length">
      <div
        v-for="[key, value] in context"
        :key="key"
        class="border-t border-line grid sm:grid-cols-[8rem_minmax(0,1fr)] gap-2 px-4 py-3 text-[13px]"
      >
        <dt class="text-muted font-medium wrap-anywhere">{{ key }}</dt>
        <dd class="font-mono whitespace-pre-wrap">
          {{ typeof value === "string" ? value : JSON.stringify(value, null, 2) }}
        </dd>
      </div>
    </dl>
    <p v-else-if="!details.length" class="sub px-4 pb-4">No additional context was included.</p>
  </section>
</template>
<style scoped>
@reference "./style.css";
.code-button {
  @apply flex items-center gap-2 border border-white/15 px-2.5 py-1.5 rounded-md hover:bg-white/15 aria-pressed:bg-white/10;
}

.code-button .lucide {
  @apply size-4;
}
</style>
