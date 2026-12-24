<script setup>
import { computed, nextTick, ref, useId } from "vue";
import { Check, ChevronDown, Search, X } from "@lucide/vue";
const props = defineProps({
  label: String,
  options: Array,
  icon: [Function, Object],
  searchable: Boolean,
  alignLeft: Boolean,
  above: Boolean,
});
const model = defineModel({ type: String, required: true });
const id = useId();
const trigger = ref(null);
const search = ref(null);
const query = ref("");
const open = ref(false);
const active = ref(0);
// Without a selected option it is a menu, named by its label.
const selected = computed(() => props.options.find(([key]) => key === model.value));
const caption = computed(() => (selected.value ? fullName(selected.value) : props.label));
const matches = computed(() =>
  props.options.filter((option) =>
    fullName(option).toLowerCase().includes(query.value.trim().toLowerCase()),
  ),
);
const highlighted = computed(() =>
  open.value && matches.value.length ? id + "-" + active.value : undefined,
);

// Only projects have an address there. Other menus keep their own data in it.
function address(option) {
  return props.searchable ? option?.[2] : "";
}

function fullName(option) {
  return address(option) ? option[1] + " - " + address(option) : option[1];
}

function highlight(index) {
  active.value = index;
  nextTick(() => document.getElementById(highlighted.value)?.scrollIntoView({ block: "nearest" }));
}

function toggle() {
  open.value = !open.value;
  if (open.value) {
    query.value = "";
    highlight(
      Math.max(
        0,
        props.options.findIndex(([key]) => key === model.value),
      ),
    );
    nextTick(() => search.value?.focus());
  }
}

function close() {
  open.value = false;
  trigger.value.focus();
}

function choose(value) {
  model.value = value;
  close();
}

function keydown(event) {
  if (event.isComposing) {
    return;
  }

  if (["ArrowUp", "ArrowDown"].includes(event.key)) {
    event.preventDefault();
    if (!open.value) {
      toggle();
    } else if (matches.value.length) {
      const count = matches.value.length;
      highlight((active.value + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
    }
  } else if (open.value && (event.key === "Enter" || (!props.searchable && event.key === " "))) {
    event.preventDefault();
    if (matches.value[active.value]) {
      choose(matches.value[active.value][0]);
    }
  } else if (open.value && event.key === "Escape") {
    event.preventDefault();
    close();
  }
}

function blur(event) {
  if (!event.currentTarget.contains(event.relatedTarget)) {
    open.value = false;
  }
}
</script>
<template>
  <div class="relative min-w-0" :class="{ 'project-picker': searchable }" @focusout="blur">
    <button
      ref="trigger"
      type="button"
      class="btn picker-trigger w-full"
      :class="{ 'pr-10': searchable && model !== 'all' }"
      :title="caption"
      :aria-label="selected ? label + ', ' + caption : label"
      :role="searchable ? undefined : 'combobox'"
      :aria-expanded="open"
      aria-haspopup="listbox"
      :aria-controls="open ? id : undefined"
      :aria-activedescendant="searchable ? undefined : highlighted"
      @click="toggle"
      @keydown="keydown"
    >
      <component :is="icon" class="text-muted" />
      <span class="truncate">
        {{ selected ? selected[1] : label }}
        <span v-if="address(selected)" class="font-normal text-muted">
          - {{ address(selected) }}
        </span>
      </span>
      <ChevronDown class="ml-auto text-muted" />
    </button>
    <button
      v-if="searchable && model !== 'all'"
      type="button"
      aria-label="Clear project selection"
      class="picker-clear absolute right-1 top-1/2 -translate-y-1/2 size-8 flex items-center justify-center text-muted hover:bg-paper rounded"
      @click="choose('all')"
    >
      <X />
    </button>
    <div
      v-if="open"
      class="absolute z-20 card shadow-lg min-w-full p-1.5"
      :class="[
        searchable ? 'w-full' : 'w-40',
        alignLeft ? 'left-0' : 'right-0',
        above ? 'bottom-full mb-2' : 'top-full mt-2',
      ]"
    >
      <div
        v-if="searchable"
        class="picker-search flex items-center gap-2 px-2 py-1 mb-1 border-b border-line"
      >
        <Search class="text-muted" />
        <input
          ref="search"
          v-model="query"
          class="py-2 w-full min-w-0 focus:outline-none"
          role="combobox"
          aria-label="Search projects"
          placeholder="Search projects…"
          :aria-controls="id"
          :aria-activedescendant="highlighted"
          aria-autocomplete="list"
          aria-expanded="true"
          @input="highlight(0)"
          @keydown="keydown"
        />
      </div>
      <div
        :id="id"
        role="listbox"
        :aria-label="label"
        class="max-h-60 overflow-y-auto"
        @mousedown.prevent
      >
        <div
          v-for="(option, index) in matches"
          :id="id + '-' + index"
          :key="option[0]"
          role="option"
          :aria-selected="option[0] === model"
          class="flex cursor-pointer gap-2 items-center justify-between rounded-md px-2.5 py-2 max-sm:py-2.5"
          :class="{ 'bg-zinc-100': index === active }"
          @pointermove="active = index"
          @click="choose(option[0])"
        >
          <span
            :class="searchable ? 'truncate' : 'wrap-anywhere'"
            :title="searchable ? fullName(option) : undefined"
          >
            {{ option[1] }}
            <span v-if="address(option)" class="text-muted">- {{ address(option) }}</span>
          </span>
          <Check v-if="option[0] === model" />
        </div>
        <p v-if="!matches.length" role="status" class="sub p-3">No projects found</p>
      </div>
    </div>
  </div>
</template>
