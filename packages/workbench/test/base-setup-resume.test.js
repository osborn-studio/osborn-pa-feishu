import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyInstall } from "../../installer/src/plan.js";
import { MANIFEST } from "../../schema/manifest.js";
import { readText, writeText } from "../src/base-sdk-port.js";
import { applyBaseSetup, planBaseSetup, readInstallSnapshot } from "../src/base-setup.js";
import { emptyBase } from "./fake-base.js";

const settings = MANIFEST.tables.find((t) => t.logical === "instance_settings");
const seedKeys = settings.seed.map((row) => row.key).sort();
const fieldId = (table, name) => table.metas.find((m) => m.name === name).id;
const settingsTable = (fake) => fake.tables.find((t) => t.name === settings.label);

function settingsRows(fake) {
  const table = settingsTable(fake);
  if (!table) return [];
  return [...table.records].map(([id, fields]) => ({
    id, key: readText(fields[fieldId(table, "key")]), value: readText(fields[fieldId(table, "value")]),
  }));
}

const setting = (fake, key) => settingsRows(fake).find((r) => r.key === key);

function assertComplete(fake) {
  const tables = MANIFEST.tables.filter((t) => MANIFEST.profiles.F1.includes(t.logical));
  assert.deepEqual(fake.tables.map((t) => t.name).sort(), ["数据表", ...tables.map((t) => t.label)].sort());
  for (const table of tables) {
    const actual = fake.tables.find((t) => t.name === table.label);
    const fields = table.fields.filter((f) => (!f.profile || f.profile === "F1") && f.type !== "formula");
    assert.deepEqual(actual.metas.map((m) => m.name).sort(), fields.map((f) => f.logical).sort(), table.label);
  }
  assert.deepEqual(settingsRows(fake).map((r) => r.key).sort(), seedKeys);
  assert.equal(setting(fake, "install_state").value, "schema_ready");
  assert.equal(setting(fake, "schema_version").value, MANIFEST.schemaVersion);
}

for (const failAfter of [false, true]) {
  test(`setup resumes when interrupted ${failAfter ? "after" : "before"} each individual SDK write`, async () => {
    const baseline = emptyBase();
    await applyBaseSetup(baseline.base, MANIFEST);
    for (let failAt = 1; failAt <= baseline.writes; failAt++) {
      const fake = emptyBase({ failAt, failAfter });
      const { base } = fake;
      await assert.rejects(applyBaseSetup(base, MANIFEST, { newId: () => "first-id" }), /interrupted/, `write ${failAt}`);
      const existing = setting(fake, "instance_id");
      await applyBaseSetup(base, MANIFEST, { newId: () => "resumed-id" });
      assertComplete(fake);
      assert.equal(setting(fake, "instance_id").value, existing?.value ?? "resumed-id");
      const plan = await planBaseSetup(base, MANIFEST);
      assert.deepEqual(plan.steps, []);
      assert.deepEqual(plan.conflicts, []);
      const writes = fake.writes;
      await applyBaseSetup(base, MANIFEST);
      assert.equal(fake.writes, writes, `retry after write ${failAt} should be a no-op`);
    }
  });
}

test("a fresh install records partial progress before it finishes creating fields", async () => {
  const fake = emptyBase();
  await assert.rejects(applyBaseSetup(fake.base, MANIFEST, {
    onStep({ done, total }) { if (done === Math.floor(total / 2)) throw new Error("paused"); },
  }), /paused/);
  assert.equal(setting(fake, "install_state")?.value, "schema_partial");
  await applyBaseSetup(fake.base, MANIFEST);
  assertComplete(fake);
});

test("an existing settings table without instance_id keeps custom values across pages and receives only missing keys", async () => {
  const fake = emptyBase({ pageLimit: 1 });
  const { base } = fake;
  await base.addTable({ name: settings.label, fields: [{ name: "key", type: 1 }, { name: "value", type: 1 }] });
  const table = settingsTable(fake);
  for (const [key, value] of [["custom", "保留"], ["timezone", "America/Los_Angeles"], ["notifications_enabled", "true"]]) {
    await table.addRecord({ fields: { [fieldId(table, "key")]: writeText(key), [fieldId(table, "value")]: writeText(value) } });
  }
  const before = settingsRows(fake);
  await applyBaseSetup(base, MANIFEST, { newId: () => "new-id" });
  assert.deepEqual(settingsRows(fake).map((r) => r.key).sort(), [...seedKeys, "custom"].sort());
  for (const row of before) assert.deepEqual(setting(fake, row.key), row);
  assert.equal(setting(fake, "instance_id").value, "new-id");
  assert.equal(setting(fake, "install_state").value, "schema_ready");
});

test("an interrupted upgrade stays partial with its old version until successful readback, then updates the same rows", async () => {
  const old = structuredClone(MANIFEST);
  old.schemaVersion = "0.2.0";
  old.tables.find((t) => t.logical === "instance_settings").seed.find((r) => r.key === "schema_version").value = old.schemaVersion;
  const fake = emptyBase({ pageLimit: 2 });
  const { base } = fake;
  await applyBaseSetup(base, old, { profile: "F0" });
  const version = setting(fake, "schema_version");
  const state = setting(fake, "install_state");
  const instance = setting(fake, "instance_id");
  await assert.rejects(applyBaseSetup(base, MANIFEST, {
    onStep({ done, total }) { if (done === total) throw new Error("interrupted after links"); },
  }), /interrupted after links/);
  assert.deepEqual(setting(fake, "install_state"), { ...state, value: "schema_partial" });
  assert.deepEqual(setting(fake, "schema_version"), version);
  const current = await readInstallSnapshot(base, MANIFEST);
  assert.equal(classifyInstall(MANIFEST, "F1", current).state, "upgrade_available");
  await applyBaseSetup(base, MANIFEST);
  assertComplete(fake);
  assert.deepEqual(setting(fake, "instance_id"), instance);
  assert.deepEqual(setting(fake, "install_state"), state);
  assert.deepEqual(setting(fake, "schema_version"), { ...version, value: MANIFEST.schemaVersion });
});

test("a deleted seed can be restored from the upgrade banner without replacing other settings", async () => {
  const fake = emptyBase({ pageLimit: 2 });
  await applyBaseSetup(fake.base, MANIFEST, { timezone: "America/Los_Angeles" });
  const before = settingsRows(fake).filter((r) => r.key !== "schema_version");
  settingsTable(fake).records.delete(setting(fake, "schema_version").id);
  const state = async () => classifyInstall(MANIFEST, "F1", await readInstallSnapshot(fake.base, MANIFEST)).state;
  assert.equal(await state(), "upgrade_available");
  await applyBaseSetup(fake.base, MANIFEST);
  assertComplete(fake);
  assert.equal(await state(), "ready");
  for (const row of before) assert.deepEqual(setting(fake, row.key), row);
});

test("a conflicting field on readback leaves the old version and partial state until repaired", async () => {
  const fake = emptyBase();
  const old = { ...MANIFEST, schemaVersion: "0.2.0" };
  await applyBaseSetup(fake.base, old, { profile: "F0" });
  const version = setting(fake, "schema_version");
  assert.equal(version.value, old.schemaVersion, "the manifest version overrides the seed literal");
  const goals = fake.tables.find((t) => t.name === "目标任务");
  const status = goals.metas.find((m) => m.name === "status");
  await assert.rejects(applyBaseSetup(fake.base, MANIFEST, {
    onStep({ done, total }) { if (done === total) status.type = 1; },
  }), /status.*文本.*单选/);
  assert.deepEqual(setting(fake, "schema_version"), version);
  assert.equal(setting(fake, "install_state").value, "schema_partial");
  status.type = 3;
  await applyBaseSetup(fake.base, MANIFEST);
  assertComplete(fake);
  assert.equal(setting(fake, "schema_version").id, version.id);
});
