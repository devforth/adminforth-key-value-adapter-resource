import { test } from "node:test";
import assert from "node:assert/strict";
import { afLogger } from "adminforth";
import Adapter from "../dist/index.js";

const HOUR = 60 * 60 * 1000;

const matches = {
  eq: (a, b) => a === b,
  lt: (a, b) => a !== null && a < b,
};

// Data API of a resource over an array of rows
function useRows(rows) {
  const resource = {
    rows,
    get: async ({ field, operator, value }) => rows.find((row) => matches[operator](row[field], value)) ?? null,
    list: async ({ field, operator, value }, limit) => rows.filter((row) => matches[operator](row[field], value)).slice(0, limit),
    create: async (row) => { rows.push({ expire_at: null, ...row }); },
    update: async (key, values) => { Object.assign(rows.find((row) => row.key === key), values); },
    delete: async (key) => { rows.splice(rows.findIndex((row) => row.key === key), 1); },
  };
  globalThis.adminforth = { resource: () => resource };
  return resource;
}

function createAdapter(options = {}) {
  return new Adapter({ resourceId: "key_values", keyField: "key", valueField: "value", collectionField: "collection", expireField: "expire_at", ...options });
}

const row = (key, expire_at) => ({ key, value: "1", expire_at });
const expiredRows = (count) => Array.from({ length: count }, (_, i) => row(`old-${i}`, Date.now() - HOUR));
const cleanupDone = () => new Promise(setImmediate);

test("a write deletes expired rows of any collection and keeps the others", async () => {
  const { rows } = useRows([row("captcha:spent", Date.now() - HOUR), row("live", Date.now() + HOUR), row("forever", null)]);

  await createAdapter().set("key", "1", 60, "sessions");
  await cleanupDone();

  assert.deepEqual(rows.map(({ key }) => key), ["live", "forever", "sessions:key"]);
});

test("one write deletes a limited number of rows", async () => {
  const { rows } = useRows(expiredRows(25));

  await createAdapter().set("key", "1", 60);
  await cleanupDone();

  assert.equal(rows.length, 25 - 10 + 1);
});

test("an expired key which is written again stays", async () => {
  const { rows } = useRows([row("key", Date.now() - HOUR)]);

  await createAdapter().set("key", "2", 60);
  await cleanupDone();

  assert.deepEqual(rows.map(({ key, value }) => [key, value]), [["key", "2"]]);
});

test("a key written again between the search and the delete stays", async () => {
  const resource = useRows([row("limit", Date.now() - HOUR)]);
  const { list } = resource;
  resource.list = async (...args) => {
    const found = structuredClone(await list(...args));
    await resource.update("limit", { expire_at: Date.now() + HOUR });
    return found;
  };

  await createAdapter().set("key", "1", 60);
  await cleanupDone();

  assert.deepEqual(resource.rows.map(({ key }) => key), ["limit", "key"]);
});

test("a failed cleanup does not fail the write", async (t) => {
  const resource = useRows([]);
  resource.list = async () => { throw new Error("connection lost"); };
  const logged = t.mock.method(afLogger, "error", () => {});

  await createAdapter().set("key", "1", 60);
  await cleanupDone();

  assert.equal(resource.rows.length, 1);
  assert.equal(logged.mock.callCount(), 1);
});

test("without expireField a write deletes nothing", async () => {
  const { rows } = useRows(expiredRows(1));

  await createAdapter({ expireField: undefined }).set("key", "1");
  await cleanupDone();

  assert.equal(rows.length, 2);
});
