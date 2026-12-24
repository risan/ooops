import { ref } from "vue";
import { api } from "./api.js";

// The names in a text field, separated by commas.
export function environmentNames(text) {
  return [
    ...new Set(
      text
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
}

function alertText(names) {
  return names?.join(", ") ?? "";
}

// The request of each action, and the view that shows its result. The dialog
// closes after an action without a view.
const actions = {
  create: {
    method: "POST",
    body: ({ name, address, daily_item_cap }) => ({ name, address, daily_item_cap }),
    view: "setup",
  },
  limits: {
    // Only what was edited: another tab may have changed the rest.
    body: ({ saved, new_name, new_address, alert_text, ...caps }) => {
      const edited = {
        name: new_name,
        address: new_address,
        daily_item_cap: caps.daily_item_cap,
        daily_new_issue_cap: caps.daily_new_issue_cap,
        max_issues: caps.max_issues,
      };
      const body = Object.fromEntries(
        Object.entries(edited).filter(([key, value]) => value !== saved[key]),
      );

      if (alert_text !== alertText(saved.alert_environments)) {
        body.alert_environments = environmentNames(alert_text);
      }

      return body;
    },
  },
  rotate: { body: () => ({ rotate_key: true }), view: "setup" },
  "create-token": { body: () => ({ create_upload_token: true }), view: "token" },
  "rotate-token": { body: () => ({ rotate_upload_token: true }), view: "token" },
  "revoke-token": { body: () => ({ revoke_upload_token: true }) },
};

// The state of the project dialog. `data` and `refresh` belong to the list.
export function useProjectDialog(data, refresh) {
  const view = ref("");
  const project = ref({});
  const message = ref("");
  const notice = ref("");
  // The list waits for the dialog to close: when a refresh fails, the page asks
  // to reconnect, and a dialog with the only copy of a token would be gone.
  let outdated = false;

  function updateRow(fields) {
    outdated = true;
    const row = data.value?.projects.find(({ id }) => id === fields.id);

    if (row) {
      Object.assign(row, fields);
    }
  }

  function show(mode, item) {
    project.value = {
      ...item,
      saved: { ...item },
      new_name: item.name,
      new_address: item.address,
      alert_text: alertText(item.alert_environments),
    };
    message.value = "";
    view.value = mode;
  }

  // For every way the dialog closes: this drops the only copy of a new token.
  function close() {
    view.value = "";
    project.value = {};

    if (outdated) {
      outdated = false;
      refresh();
    }
  }

  // Resolves to the view that shows the result, or to undefined.
  async function change(action) {
    if (!Object.hasOwn(actions, action)) {
      throw new Error("Unknown project action: " + action);
    }

    const item = project.value;
    const { method = "PATCH", body, view: next } = actions[action];
    const path = "/api/admin/projects" + (action === "create" ? "" : "/" + item.id);
    const fields = body(item);
    let updated;

    if (Object.keys(fields).length === 0) {
      return;
    }

    try {
      updated = await api(method, path, fields);
    } catch (error) {
      // Another tab made a token since this list was loaded.
      if (action === "create-token" && error.status === 409) {
        project.value = { ...project.value, has_upload_token: true };
        updateRow({ id: item.id, has_upload_token: true });
      }

      throw error;
    }

    if (action === "revoke-token") {
      if (updated.has_upload_token !== false) {
        throw new Error("The upload token was not revoked. Try again.");
      }

      notice.value = "The upload token of " + item.name + " is revoked.";
    }

    if (next === "token") {
      const { upload_token: _token, ...row } = updated;
      updateRow(row);
    } else {
      refresh();
    }

    if (next) {
      show(next, updated);
    }

    return next;
  }

  return { view, project, message, notice, show, close, change };
}
