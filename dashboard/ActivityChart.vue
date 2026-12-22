<script setup>
import { computed } from "vue";
const props = defineProps({ daily: Array, today: Number, days: Number });
const values = computed(() => {
  const counts = new Map(props.daily.map((row) => [row.day, row.count]));
  return Array.from({ length: props.days }, (_, index) => {
    const day = props.today - props.days + 1 + index;
    return { day, count: counts.get(day) || 0 };
  });
});
const peak = computed(() => Math.max(...values.value.map((row) => row.count)));
const total = computed(() => values.value.reduce((sum, row) => sum + row.count, 0));
function date(day) {
  return new Date(day * 86400000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function height(count) {
  return count ? Math.max(3, (count / peak.value) * 88) : 2;
}
</script>
<template>
  <section class="card p-4">
    <h2>Event activity</h2>
    <p class="sub mt-1">
      {{ total.toLocaleString() }} {{ total === 1 ? "event" : "events" }} in {{ days }} days · UTC
    </p>
    <svg
      viewBox="0 0 900 100"
      preserveAspectRatio="none"
      class="analytics-chart mt-4 w-full"
      :class="days === 30 ? 'h-24' : 'h-32'"
      role="img"
      :aria-label="total + ' events in ' + days + ' days. Peak ' + peak + ' events per day.'"
    >
      <line
        v-for="y in [5, 50, 95]"
        :key="y"
        :y1="y"
        :y2="y"
        x1="0"
        x2="900"
        stroke="currentColor"
        class="text-line"
        stroke-dasharray="6 6"
      />
      <rect
        v-for="({ day, count }, index) in values"
        :key="day"
        :x="((index + 0.13) * 900) / days"
        :width="(0.74 * 900) / days"
        :height="height(count)"
        :y="96 - height(count)"
        rx="3"
        :class="count ? 'fill-coral hover:fill-accent' : 'fill-zinc-300'"
      >
        <title>{{ date(day) }} · {{ count }}</title>
      </rect>
    </svg>
    <div class="flex justify-between text-xs text-muted mt-1">
      <span>{{ date(today - days + 1) }}</span>
      <span>{{ date(today) }} · Today</span>
    </div>
    <details class="mt-4 text-[13px] border-t border-line pt-3">
      <summary class="font-medium">View daily counts</summary>
      <div class="grid grid-cols-2 gap-x-6 gap-y-2 mt-4 max-h-52 overflow-y-auto pr-2">
        <div v-for="{ day, count } in values" :key="day" class="flex justify-between text-muted">
          <span>{{ date(day) }}</span>
          <span class="font-medium text-ink">{{ count.toLocaleString() }}</span>
        </div>
      </div>
    </details>
  </section>
</template>
