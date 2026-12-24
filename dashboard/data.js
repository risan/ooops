import { ref, computed, watch, toValue } from "vue";
import { api } from "./api.js";

export function useResource(path) {
  const data = ref(null);
  const error = ref("");
  const loading = ref(false);
  const revision = ref(0);
  function refresh() {
    revision.value++;
  }

  watch(
    [() => toValue(path), revision],
    async ([url], _, onCleanup) => {
      let stale = false;
      onCleanup(() => {
        stale = true;
      });
      data.value = null;
      error.value = "";
      loading.value = !!url;
      if (!url) {
        return;
      }

      try {
        const result = await api("GET", url);
        if (!stale) {
          data.value = result;
        }
      } catch (e) {
        if (!stale) {
          error.value = e.message;
        }
      } finally {
        if (!stale) {
          loading.value = false;
        }
      }
    },
    { immediate: true },
  );
  return { data, loading, error, refresh };
}

export function useProjectFilter() {
  const { data, error, refresh } = useResource("/api/admin/projects");
  const selected = ref(localStorage.getItem("snag.project"));
  const projects = computed(() => data.value?.projects);
  const project = computed({
    get() {
      return projects.value?.some((p) => String(p.id) === selected.value) ? selected.value : "all";
    },
    set(value) {
      selected.value = value;
      localStorage.setItem("snag.project", value);
    },
  });
  return { projects, project, error, refresh };
}

export const filters = ref({
  status: "open",
  level: "",
  bots: "all",
  environment: "",
  q: "",
  sort: "last_seen",
  offset: 0,
});
export const days = ref(30);
