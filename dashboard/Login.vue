<script setup>
import { ref } from "vue";
import { Eye, EyeOff, ArrowRight } from "@lucide/vue";
import { api, session } from "./api";
const problems = {
  denied: [
    "Access denied",
    "Your account doesn't have access to this workspace. Check your Cloudflare Access account or ask the workspace owner.",
  ],
  expired: [
    "Let's reconnect",
    "Your Cloudflare Access session may have ended. Continue to securely sign in again.",
  ],
  offline: ["Connection lost", "Check your connection and try again."],
  unavailable: [
    "Temporarily unavailable",
    "The dashboard couldn't load your workspace. Please try again in a moment.",
  ],
};
const visible = ref(false);
const password = ref("");
const error = ref("");
const busy = ref(false);
function reload() {
  location.reload();
}

async function login() {
  busy.value = true;
  error.value = "";
  try {
    await api("POST", "/api/login", { password: password.value });
    location.hash = "#/issues";
  } catch (e) {
    error.value =
      e.status === 503
        ? "ADMIN_PASSWORD is not configured (at least 16 characters)."
        : e.status === 401
          ? "Wrong password. Please try again."
          : e.message;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <main class="grid min-h-dvh sm:grid-cols-2">
    <div class="relative flex flex-col bg-ink p-7 sm:p-12 text-white">
      <a href="#/issues" class="flex items-center gap-2 text-2xl font-bold tracking-tight">
        <img src="/mark.svg" width="36" alt="" />
        Ooops!
      </a>
      <h1 class="my-auto pb-12 text-4xl lg:text-6xl z-10">
        Small errors.
        <br />
        <span class="text-coral">The full picture.</span>
      </h1>
      <img class="absolute bottom-0 left-0 w-full" src="/landscape.svg" alt="" />
    </div>
    <div class="flex items-center justify-center p-7">
      <div v-if="session.problem" class="max-w-sm space-y-5">
        <h1>{{ problems[session.problem][0] }}</h1>
        <p role="alert">{{ problems[session.problem][1] }}</p>
        <button class="btn primary" @click="reload">
          {{ session.problem === "expired" ? "Continue to Ooops!" : "Try again" }}
          <ArrowRight />
        </button>
        <p class="sub">Your place is saved. Check any unfinished action after reconnecting.</p>
      </div>
      <form
        v-else-if="session.mode === 'password'"
        class="w-full max-w-sm space-y-5"
        @submit.prevent="login"
      >
        <h1>Welcome back</h1>
        <label for="admin-password" class="block font-medium">Admin password</label>
        <div class="relative">
          <input
            id="admin-password"
            v-model="password"
            :type="visible ? 'text' : 'password'"
            autocomplete="current-password"
            required
            placeholder="Enter your admin password"
            class="field pr-12"
            aria-describedby="login-error"
            :aria-invalid="!!error"
          />
          <button
            type="button"
            class="absolute right-0 top-0 p-3"
            :aria-label="visible ? 'Hide password' : 'Show password'"
            @click="visible = !visible"
          >
            <EyeOff v-if="visible" />
            <Eye v-else />
          </button>
        </div>
        <p v-if="error" id="login-error" class="error" role="alert">{{ error }}</p>
        <button class="btn primary login-submit w-full" :disabled="busy">
          {{ busy ? "Logging in…" : "Log in to your workspace" }}
          <ArrowRight />
        </button>
      </form>
      <p v-else role="status">Opening your workspace…</p>
    </div>
  </main>
</template>
