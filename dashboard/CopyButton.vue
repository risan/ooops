<script setup>
import { onUnmounted, ref } from "vue";
import { Check, Copy } from "@lucide/vue";
const props = defineProps({ text: String, label: String, iconOnly: Boolean });
const copied = ref(false);
const fallback = ref(null);
let timer;
let backdrop = false;

function dismiss(event) {
  if (backdrop && event.target === fallback.value) {
    fallback.value.close();
  }

  backdrop = false;
}

async function copy() {
  try {
    await navigator.clipboard.writeText(props.text);
    clearTimeout(timer);
    copied.value = true;
    timer = setTimeout(() => {
      copied.value = false;
    }, 2000);
  } catch {
    if (!fallback.value || fallback.value.open) {
      return;
    }

    fallback.value.showModal();
    const area = fallback.value.querySelector("textarea");
    area.select();
    area.scrollTop = 0;
  }
}

onUnmounted(() => clearTimeout(timer));
</script>
<template>
  <button
    type="button"
    :class="
      iconOnly
        ? 'grid size-9 shrink-0 place-items-center rounded-md hover:bg-zinc-400/15'
        : 'btn min-w-32 shrink-0'
    "
    :title="copied ? 'Copied' : label"
    :aria-label="label"
    @click="copy"
  >
    <Check v-if="copied" />
    <Copy v-else />
    <span v-if="!iconOnly">{{ copied ? "Copied" : label }}</span>
  </button>
  <span role="status" class="sr-only">{{ copied ? "Copied" : "" }}</span>
  <dialog
    ref="fallback"
    class="m-auto w-[min(28rem,90vw)] rounded-xl shadow-xl backdrop:bg-black/40 text-ink"
    aria-label="Copy manually"
    @pointerdown="backdrop = $event.target === fallback"
    @click="dismiss"
  >
    <form method="dialog">
      <h2 class="bg-paper border-b border-line px-5 py-3">Copy manually</h2>
      <div class="p-5">
        <p class="sub mb-3">Clipboard access is unavailable. Copy the selected text below.</p>
        <textarea readonly class="field font-mono h-40 text-xs" :aria-label="label" :value="text" />
        <button class="btn primary mt-3">Done</button>
      </div>
    </form>
  </dialog>
</template>
