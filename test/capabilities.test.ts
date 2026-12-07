import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import Database from "better-sqlite3";
import { SqliteStore } from "../src/storage/sqlite.js";
import { buildApp } from "../src/server.js";
import {
  CAPABILITY_RETENTION_MS,
  MAX_CAPABILITY_DEVICES_PER_APP,
  MAX_CAPABILITY_RECORD_LENGTH,
} from "../src/routes/capabilities.js";

// Intents capability records (glance-apps/glance-intents#24): opaque, last
// write wins per (account, app, device), no seq, pruned past retention.

const TOKEN = "capabilities-token";
const APP = "app.dayglance";
const DEVICE = "0b7c9f6e-1d2a-4c3b-8e5f-6a7b8c9d0e1f";

interface Harness {
  base: string;
  path: string;
  close: () => void;
}

async function startServer(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "glancevault-capabilities-"));
  const path = join(dir, "test.db");
  const store = new SqliteStore(path);
  store.migrate();
  const app = buildApp({ storagePath: path, port: 0, deviceToken: TOKEN, allowedOrigins: [] }, store);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    path,
    close: () => {
      server.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const headers = (token = TOKEN) => ({ "Content-Type": "application/json", Authorization: `Bearer ${token}` });

async function put(
  h: Harness,
  body: unknown,
  { app = APP, device = DEVICE, token = TOKEN }: { app?: string; device?: string; token?: string } = {},
) {
  const res = await fetch(`${h.base}/capabilities/${encodeURIComponent(app)}/${encodeURIComponent(device)}`, {
    method: "PUT",
    headers: headers(token),
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function list(h: Harness, accountId: string, app = APP) {
  const qs = new URLSearchParams({ accountId, app });
  const res = await fetch(`${h.base}/capabilities?${qs}`, { headers: headers() });
  return { status: res.status, body: (await res.json()) as { records?: string[]; error?: string } };
}

function sql<T>(h: Harness, statement: string, ...params: unknown[]): T {
  const db = new Database(h.path);
  try {
    const stmt = db.prepare(statement);
    return (stmt.reader ? stmt.all(...params) : stmt.run(...params)) as T;
  } finally {
    db.close();
  }
}

const record = (n: number) => JSON.stringify({ v: 1, device_id: DEVICE, features: [`f.${n}`], written_at: "2026-12-07T12:00:00.000Z" });

test("stores a record and lists it back unchanged", async () => {
  const h = await startServer();
  try {
    const written = await put(h, { accountId: "house-1", record: record(1) });
    assert.equal(written.status, 200);
    assert.equal(typeof written.body.serverMtime, "string");
    assert.deepEqual((await list(h, "house-1")).body, { records: [record(1)] });
  } finally {
    h.close();
  }
});

test("last write wins per device; devices, apps and accounts are separate", async () => {
  const h = await startServer();
  try {
    await put(h, { accountId: "house-1", record: record(1) });
    await put(h, { accountId: "house-1", record: record(2) });
    await put(h, { accountId: "house-1", record: record(3) }, { device: "second-device" });
    await put(h, { accountId: "house-1", record: record(4) }, { app: "app.lastglance" });
    await put(h, { accountId: "house-2", record: record(5) });

    const house1 = (await list(h, "house-1")).body.records!;
    assert.equal(house1.length, 2);
    assert.ok(house1.includes(record(2)) && house1.includes(record(3)));
    assert.deepEqual((await list(h, "house-1", "app.lastglance")).body.records, [record(4)]);
    assert.deepEqual((await list(h, "house-2")).body.records, [record(5)]);
    assert.deepEqual((await list(h, "house-3")).body.records, []);
  } finally {
    h.close();
  }
});

test("an opaque sealed record is stored byte for byte", async () => {
  const h = await startServer();
  try {
    const sealed = JSON.stringify({ v: 1, encrypted: true, written_at: "2026-12-07T12:00:00.000Z", salt: "AAAA", iv: "BBBB", ciphertext: "ü✓" });
    await put(h, { accountId: "house-1", record: sealed });
    assert.deepEqual((await list(h, "house-1")).body.records, [sealed]);
  } finally {
    h.close();
  }
});

test("consumes no seq", async () => {
  const h = await startServer();
  try {
    await put(h, { accountId: "house-1", record: record(1) });
    const rows = sql<unknown[]>(h, "SELECT * FROM account_seq WHERE account_id = ?", "house-1");
    assert.deepEqual(rows, []);
  } finally {
    h.close();
  }
});

test("records past retention are never listed and are pruned on the next write", async () => {
  const h = await startServer();
  try {
    await put(h, { accountId: "house-1", record: record(1) }, { device: "old-device-1" });
    await put(h, { accountId: "house-1", record: record(2) }, { device: "recent-device" });
    const old = new Date(Date.now() - CAPABILITY_RETENTION_MS - 1000).toISOString();
    sql(h, "UPDATE capability_records SET server_mtime = ? WHERE device_id = ?", old, "old-device-1");

    assert.deepEqual((await list(h, "house-1")).body.records, [record(2)]);
    await put(h, { accountId: "house-1", record: record(3) }, { device: "recent-device" });
    const left = sql<{ device_id: string }[]>(h, "SELECT device_id FROM capability_records ORDER BY device_id");
    assert.deepEqual(left.map((r) => r.device_id), ["recent-device"]);
  } finally {
    h.close();
  }
});

test("refuses a new device past the per-app cap, but a known device can always rewrite", async () => {
  const h = await startServer();
  try {
    const now = new Date().toISOString();
    for (let i = 0; i < MAX_CAPABILITY_DEVICES_PER_APP; i++) {
      sql(
        h,
        "INSERT INTO capability_records (account_id, app, device_id, record, server_mtime) VALUES (?, ?, ?, ?, ?)",
        "house-1", APP, `device-${String(i).padStart(4, "0")}`, record(i), now,
      );
    }
    const refused = await put(h, { accountId: "house-1", record: record(99) }, { device: "one-too-many" });
    assert.equal(refused.status, 429);
    assert.deepEqual(refused.body, {
      error: "quota exceeded",
      quota: "capability-devices",
      limit: 64,
      used: 64,
      requested: 1,
    });
    assert.equal((await put(h, { accountId: "house-1", record: record(100) }, { device: "device-0000" })).status, 200);
    assert.equal((await put(h, { accountId: "house-1", record: record(1) }, { app: "app.lastglance" })).status, 200, "other apps are unaffected");
  } finally {
    h.close();
  }
});

test("validates the request", async () => {
  const h = await startServer();
  try {
    const ok = { accountId: "house-1", record: record(1) };
    assert.equal((await put(h, { record: record(1) })).status, 400, "no accountId");
    assert.equal((await put(h, { accountId: "house-1" })).status, 400, "no record");
    assert.equal((await put(h, { accountId: "house-1", record: { v: 1 } })).status, 400, "record not a string");
    assert.equal((await put(h, { accountId: "house-1", record: "x".repeat(MAX_CAPABILITY_RECORD_LENGTH + 1) })).status, 400, "too long");
    assert.equal((await put(h, ok, { app: "dayglance" })).status, 400, "app not reverse-DNS");
    assert.equal((await put(h, ok, { device: "short" })).status, 400, "device id too short");
    assert.equal((await put(h, ok, { device: "../../etc" })).status, 400, "device id not one segment");
    assert.equal((await list(h, "")).status, 400, "list without accountId");
    assert.equal((await list(h, "house-1", "Bad App")).status, 400, "list with a bad app");
  } finally {
    h.close();
  }
});

test("requires the device token", async () => {
  const h = await startServer();
  try {
    assert.equal((await put(h, { accountId: "house-1", record: record(1) }, { token: "wrong" })).status, 401);
    const res = await fetch(`${h.base}/capabilities?accountId=house-1&app=${APP}`);
    assert.equal(res.status, 401);
  } finally {
    h.close();
  }
});
