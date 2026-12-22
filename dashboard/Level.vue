<script setup>
import { CircleX, TriangleAlert, Info } from "@lucide/vue";
defineProps({ level: String });
</script>
<template>
  <span
    class="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium capitalize"
    :class="
      {
        error: 'bg-red-50 text-accent',
        warning: 'bg-amber-50 text-amber-800',
        info: 'bg-blue-50 text-blue-700',
      }[level]
    "
  >
    <component
      :is="{ error: CircleX, warning: TriangleAlert, info: Info }[level]"
      class="size-3.5"
    />
    {{ level }}
  </span>
</template>
