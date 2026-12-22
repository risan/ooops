import { reactive } from "vue";

export const session = reactive({ mode: null, problem: null });

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(method, path, body, { optional = false, signal } = {}) {
  if (session.problem) {
    throw new ApiError(0, "Reconnect before trying again.");
  }

  // Access redirects must be handled by a top-level navigation, never by
  // forwarding a mutation body to the identity provider.
  const init = { method, signal, credentials: "same-origin", redirect: "manual", headers: {} };

  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let response;

  try {
    response = await fetch(path, init);
  } catch {
    if (!optional && session.mode !== "password") {
      session.problem = "offline";
    }

    throw new ApiError(0, "Couldn't reach Ooops! Check your connection and try again.");
  }

  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    session.problem = "expired";
    throw new ApiError(401, "Please reconnect to Ooops!");
  }

  if ((response.status === 401 || response.status === 403) && session.mode !== "password") {
    session.problem = response.status === 403 ? "denied" : "expired";
    throw new ApiError(response.status, "Please reconnect to Ooops!");
  }

  if (response.status === 401 && path !== "/api/login") {
    location.hash = "#/login";
    throw new ApiError(401, "Please log in.");
  }

  let data;

  try {
    if (!response.headers.get("Content-Type")?.includes("application/json")) {
      throw new Error("Unexpected response");
    }

    data = await response.json();
  } catch {
    if (!optional && session.mode !== "password") {
      session.problem = response.status === 403 ? "denied" : "unavailable";
    }

    throw new ApiError(
      response.status || 0,
      "The server returned an unexpected response. Please try again.",
    );
  }

  if (!response.ok) {
    throw new ApiError(response.status, data.error || `Request failed (${response.status})`);
  }

  return data;
}
