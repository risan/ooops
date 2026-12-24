import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, NOON, adminRequest, call, countingEnv, createProject, ingest, issueRow, item, login, resetAll, setNow } from "./helpers";

const FP = "0123456789abcdef";
const MARK = expect.stringMatching(/^[0-9A-F]{32}$/);
let project: { id: number; key: string };
let cookie: string;

beforeEach(async () => {
  await resetAll();
  project = await createProject("web");
  cookie = await login();
  await choose(["production", "live"]);
});

async function patch(path: string, body: unknown) {
  const response = await call(adminRequest("PATCH", `/api/admin${path}`, { cookie, body }));

  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

const choose = (names: unknown) => patch(`/projects/${project.id}`, { alert_environments: names });
const row = async (fp = FP) => (await issueRow(project.id, fp))!;
const setStatus = async (body: object) => patch(`/issues/${(await row()).id}`, body);
const send = (environment: string | undefined, fields = {}, envValue: Env = env) => ingest(project.key, [item(fields)], envValue, { environment });
const clearAlerts = () => env.DB.prepare("UPDATE issues SET alert = NULL").run();

describe("the setting", () => {
  it("is trimmed, without repeats, and shown with the project", async () => {
    expect(await choose([" production ", "production", "qa eu"])).toMatchObject({ status: 200, body: { alert_environments: ["production", "qa eu"] } });
    const list = await (await call(adminRequest("GET", "/api/admin/projects", { cookie }))).json<{ projects: object[] }>();
    expect(list.projects).toMatchObject([{ alert_environments: ["production", "qa eu"] }]);
  });

  it.each([
    ["text", "production"],
    ["numbers", [1]],
    ["an empty name", [" "]],
    ["a comma", ["qa, eu"]],
    ["a long name", ["a".repeat(201)]],
    ["over 10 names", Array.from({ length: 11 }, (_, index) => `e${index}`)],
  ])("refuses %s", async (_name, value) => {
    expect((await choose(value)).status).toBe(400);
  });

  it("holds for the next event, and an empty list means all", async () => {
    await send("staging", { fp: "aaaaaaaa" });
    expect((await row("aaaaaaaa")).alert).toBeNull();
    await choose([]);
    await send("staging", { fp: "bbbbbbbb" });
    expect((await row("bbbbbbbb")).alert).toEqual(MARK);
    // It was quiet, and now every environment counts.
    await send("staging", { fp: "aaaaaaaa" });
    expect((await row("aaaaaaaa")).alert).toEqual(MARK);
  });
});

describe("an issue", () => {
  it.each(["production", "live", undefined])("sends an email from %s", async (environment) => {
    await send(environment);
    expect(await row()).toMatchObject({ alert: MARK, quiet: 0 });
  });

  it("stays quiet elsewhere, until its first event in a chosen environment", async () => {
    await send("staging", { sample: { n: 1 } });
    await send("staging", { count: 5 });
    expect(await row()).toMatchObject({ status: "open", count: 6, alert: null, quiet: 1, sample_seq: 1 });

    await send("production", { sample: { n: 2 } });
    // The sample shows the event that caused the email.
    expect(await row()).toMatchObject({ alert: MARK, quiet: 0, sample_seq: 2 });

    await clearAlerts();
    await send("production");
    await send("staging");
    expect(await row()).toMatchObject({ alert: null, quiet: 0 });
  });

  it.each([
    ["returned", { status: "resolved" }],
    ["stopped being ignored", { status: "ignored", ignore_events: 1 }],
  ])("that %s elsewhere opens quietly", async (_name, change) => {
    await send("production");
    await setStatus(change);
    setNow(NOON + 1000);
    await send("staging");
    expect(await row()).toMatchObject({ status: "open", alert: null, quiet: 1 });

    await send("production");
    expect(await row()).toMatchObject({ status: "open", alert: MARK, quiet: 0 });
  });

  it.each(["resolved", "ignored"])("that is quiet and %s sends nothing while it stays so", async (status) => {
    await send("staging");
    setNow(NOON + 60_000);
    await setStatus({ status });
    await ingest(project.key, [item()], env, { environment: "production", age: 120_000 });
    expect(await row()).toMatchObject({ status, alert: null });
  });

  it("that returned elsewhere still takes no old tab for a return", async () => {
    await send("production", { sample: { n: 1 } });
    await clearAlerts();
    setNow(NOON + 60_000);
    await setStatus({ status: "resolved" });
    setNow(NOON + 120_000);
    await send("staging", { sample: { n: 2 } });
    expect(await row()).toMatchObject({ status: "open", alert: null, quiet: 1, sample_seq: 2 });

    await ingest(project.key, [item({ sample: { n: 3 } })], env, { environment: "production", age: 100_000 });
    expect(await row()).toMatchObject({ status: "open", alert: null, quiet: 1, sample_seq: 2 });

    await ingest(project.key, [item({ sample: { n: 4 } })], env, { environment: "production", age: 10_000 });
    expect(await row()).toMatchObject({ status: "open", alert: MARK, quiet: 0, sample_seq: 3, resolved_at: null });
  });

  it("without an email for its level stays without one", async () => {
    await send("staging", { level: "info" });
    await send("production", { level: "info" });
    expect((await row()).alert).toBeNull();
  });

  it("gets one mark when both environments arrive together", async () => {
    await Promise.all(["staging", "production", "staging", "production"].map((environment) => send(environment)));
    expect(await row()).toMatchObject({ count: 4, alert: MARK, quiet: 0 });
  });

  it("grows only with events from a chosen environment", async () => {
    await send("production");
    await clearAlerts();
    setNow(NOON + 2 * DAY_MS);
    await send("staging", { count: 200 });
    expect(await row()).toMatchObject({ alert: null, grown_at: null });
    await send("production");
    expect(await row()).toMatchObject({ alert: MARK, grown_at: NOON + 2 * DAY_MS });
  });

  it("never costs more rows than estimated when it stops being quiet", async () => {
    const recorded = () => env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id = ?").bind(project.id).first<number>("rows_written");
    await send("staging");
    const before = (await recorded())!;
    const counted = countingEnv();
    await send("production", { sample: { n: 1 } }, counted);
    expect((await recorded())! - before).toBeGreaterThanOrEqual(counted.batches.at(-1)!.reduce((sum, { meta }) => sum + meta.rows_written, 0));
  });
});
