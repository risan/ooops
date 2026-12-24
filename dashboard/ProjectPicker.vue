<script setup>
import { Folder } from "@lucide/vue";
import Picker from "./Picker.vue";
defineProps({ projects: Array });
const model = defineModel({ type: String, required: true });
</script>
<template>
  <Picker
    v-model="model"
    label="Project"
    :icon="Folder"
    :options="[['all', 'All projects'], ...projects.map((p) => [String(p.id), p.name, p.address])]"
    searchable
    class="w-96 max-w-full"
  />
</template>
