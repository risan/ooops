import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ref } from "vue";
import { session } from "../../../dashboard/api.js";
import { useProjectDialog } from "../../../dashboard/project-dialog.js";

const TOKEN = "ooops_" + "0123456789abcdef".repeat(4);
const row = { id: 3, name: "shop", public_key: "old", daily_item_cap: 5, daily_new_issue_cap: 6, max_issues: 7, has_upload_token: false, today_items: 9 };

// The dialog open on `item`, with `answer` as the server.
function openDialog(t, item, answer) {
  session.mode = "access";
  t.after(() => {
    session.mode = null;
    session.problem = null;
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path, { method, body }) => {
    requests.push([method, path, JSON.parse(body)]);

    return answer(JSON.parse(body));
  });
  const data = ref({ projects: [{ id: 1, name: "other" }, { ...item }] });
  const refresh = t.mock.fn();
  const dialog = useProjectDialog(data, refresh);
  dialog.show("manage", data.value.projects[1]);

  return { ...dialog, data, refresh, requests };
}

for (const [action, flag, had] of [["create-token", "create_upload_token", false], ["rotate-token", "rotate_upload_token", true]]) {
  test(`${action} shows the token once and refreshes the list only after the dialog closes`, async (t) => {
    const item = { ...row, has_upload_token: had };
    const { today_items: _, ...stored } = item;
    const dialog = openDialog(t, item, () => Response.json({ ...stored, has_upload_token: true, upload_token: TOKEN }));

    assert.equal(await dialog.change(action), "token");
    assert.deepEqual(dialog.requests, [["PATCH", "/api/admin/projects/3", { [flag]: true }]]);
    assert.equal(dialog.view.value, "token");
    assert.equal(dialog.project.value.upload_token, TOKEN);
    assert.equal(dialog.refresh.mock.callCount(), 0);
    // The list is right without a request, and never holds the token.
    assert.deepEqual(dialog.data.value.projects[1], { ...row, has_upload_token: true });

    dialog.close();
    assert.equal(dialog.view.value, "");
    assert.deepEqual(dialog.project.value, {});
    assert.doesNotMatch(JSON.stringify([dialog.data.value, dialog.message.value, dialog.notice.value]), /ooops_/);
    assert.equal(dialog.refresh.mock.callCount(), 1);
    dialog.show("manage", row);
    dialog.close();
    assert.equal(dialog.refresh.mock.callCount(), 1);
  });
}

test("a token that another tab made is kept, and the dialog then offers to rotate it", async (t) => {
  const error = "this project already has an upload token; rotate it to replace it";
  const dialog = openDialog(t, row, () => Response.json({ error }, { status: 409 }));

  await assert.rejects(dialog.change("create-token"), new RegExp(error));
  assert.equal(dialog.view.value, "manage");
  assert.equal(dialog.project.value.has_upload_token, true);
  assert.equal(dialog.data.value.projects[1].has_upload_token, true);
  assert.equal(session.problem, null);
  dialog.close();
  assert.equal(dialog.refresh.mock.callCount(), 1);
});

test("revoked is reported only when the server says that there is no token", async (t) => {
  const item = { ...row, has_upload_token: true };
  let has = true;
  const dialog = openDialog(t, item, () => Response.json({ ...item, has_upload_token: has }));

  await assert.rejects(dialog.change("revoke-token"), /not revoked/);
  assert.equal(dialog.notice.value, "");

  has = false;
  assert.equal(await dialog.change("revoke-token"), undefined);
  assert.deepEqual(dialog.requests[1], ["PATCH", "/api/admin/projects/3", { revoke_upload_token: true }]);
  assert.match(dialog.notice.value, /shop is revoked/);
  assert.equal(dialog.refresh.mock.callCount(), 1);
});

test("the other actions send only their own fields, and an unknown action sends nothing", async (t) => {
  const dialog = openDialog(t, row, () => Response.json({ ...row, public_key: "new" }));

  for (const action of ["rotate_token", "", undefined, "toString"]) {
    await assert.rejects(dialog.change(action), /Unknown project action/);
  }

  assert.deepEqual(dialog.requests, []);
  // Nothing was edited, so there is nothing to send.
  assert.equal(await dialog.change("limits"), undefined);
  assert.deepEqual(dialog.requests, []);
  dialog.project.value.max_issues = 8;
  await dialog.change("limits");
  assert.equal(await dialog.change("rotate"), "setup");
  assert.equal(dialog.project.value.public_key, "new");
  dialog.show("manage", { ...row, alert_environments: ["production", "qa"] });
  assert.equal(dialog.project.value.alert_text, "production, qa");
  dialog.project.value.alert_text = " live,production ,,live";
  await dialog.change("limits");
  dialog.show("manage", { ...row, address: "shop.example.com" });
  assert.equal(dialog.project.value.new_name, "shop");
  dialog.project.value.new_name = "Shop";
  dialog.project.value.new_address = "";
  await dialog.change("limits");
  dialog.show("create", { name: "blog", address: "blog.example.com", daily_item_cap: 5 });
  assert.equal(await dialog.change("create"), "setup");
  assert.deepEqual(dialog.requests, [
    ["PATCH", "/api/admin/projects/3", { max_issues: 8 }],
    ["PATCH", "/api/admin/projects/3", { rotate_key: true }],
    ["PATCH", "/api/admin/projects/3", { alert_environments: ["live", "production"] }],
    ["PATCH", "/api/admin/projects/3", { name: "Shop", address: "" }],
    ["POST", "/api/admin/projects", { name: "blog", address: "blog.example.com", daily_item_cap: 5 }],
  ]);
  assert.equal(dialog.refresh.mock.callCount(), 5);
});

test("the setup code finds the environment, also on a server without a location", async () => {
  for (const file of ["dashboard/Projects.vue", "README.md", "docs/client.md"]) {
    const text = await readFile(new URL(`../../../${file}`, import.meta.url), "utf8");
    const [, code] = /^ *'? +environment: (.+?),'?,?$/m.exec(text);
    const environment = (location) => new Function("globalThis", "location", `return ${code}`)({ location }, undefined);

    assert.equal(environment({ hostname: "localhost" }), "development", file);
    assert.equal(environment({ hostname: "www.example.com" }), "production", file);
    assert.equal(environment(undefined), "production", file);
  }
});
