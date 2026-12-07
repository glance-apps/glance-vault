import { Router, json, type Request, type Response } from "express";
import type { ScopeResolver } from "../scope.js";

// Intents capability records (glance-apps/glance-intents#24). Each receiving
// device of each app announces which intents protocol features it accepts; a
// sender reads every record of the app it is sending to and uses a new field
// only when every recent record lists it. This is the vault's store for those
// records, the counterpart of the GLANCE/capabilities/<app>/ folder on the file
// transports.
//
// The record is OPAQUE, exactly like an envelope: the client's JSON string,
// sealed with the intents key when intents encryption is on. The server never
// parses it. It stores one record per (account, app, device), last write wins,
// assigns no seq and nudges nobody: a record is bookkeeping, not content
// another device must pull.
//
// It is deliberately NOT an intent action: every existing receiver would fail
// to parse it on every poll.
//
//   PUT /capabilities/:app/:deviceId   body { accountId, record }
//       -> 200 { serverMtime } | 400 | 429 quota exceeded (capability-devices)
//   GET /capabilities?accountId=&app=
//       -> 200 { records: [record, ...] }
//
// Records last written more than CAPABILITY_RETENTION_MS ago are never listed
// and are pruned on the app's next write: senders already ignore anything older
// than half that (the announce window), and pruning bounds the table when a
// device is reinstalled under a new id.

// The intents package's INTENT_RETENTION_MS (30 days).
export const CAPABILITY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// A record is a device id, a short feature list and a timestamp, sealed or not.
export const MAX_CAPABILITY_RECORD_LENGTH = 4096;
// Live records one app may hold per account: far more devices than a household
// has, low enough that a runaway client cannot grow the table without bound.
export const MAX_CAPABILITY_DEVICES_PER_APP = 64;

// The intents package's app id: reverse-DNS, lower case ('app.dayglance').
const APP_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
// The intents package's capability device id: a UUID, or any single safe path
// segment of 8-64 characters.
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

function validApp(app: unknown): app is string {
  return typeof app === "string" && app.length <= 128 && APP_RE.test(app);
}

function staleBefore(): string {
  return new Date(Date.now() - CAPABILITY_RETENTION_MS).toISOString();
}

export function capabilitiesRouter(resolve: ScopeResolver): Router {
  const router = Router();

  router.put("/:app/:deviceId", json({ limit: "16kb" }), (req: Request, res: Response) => {
    const { app, deviceId } = req.params;
    if (!validApp(app)) {
      res.status(400).json({ error: "app must be a reverse-DNS app id" });
      return;
    }
    if (!DEVICE_ID_RE.test(deviceId)) {
      res.status(400).json({ error: "deviceId is invalid" });
      return;
    }
    const body = req.body as { accountId?: unknown; record?: unknown };
    if (typeof body.accountId !== "string" || body.accountId.trim() === "") {
      res.status(400).json({ error: "accountId is required" });
      return;
    }
    if (
      typeof body.record !== "string" ||
      body.record === "" ||
      body.record.length > MAX_CAPABILITY_RECORD_LENGTH
    ) {
      res.status(400).json({
        error: `record must be a non-empty string of at most ${MAX_CAPABILITY_RECORD_LENGTH} characters`,
      });
      return;
    }

    const result = resolve(req, body.accountId).putCapabilityRecord(app, deviceId, body.record, {
      staleBefore: staleBefore(),
      maxPerApp: MAX_CAPABILITY_DEVICES_PER_APP,
    });
    if (result === "limit") {
      // The shared quota body (see quotas.ts), so @glance-apps/sync reads it
      // as QUOTA_EXCEEDED and does not arm its rate-limit brake on it. `used`
      // is the cap: the refusal means the app already holds that many live
      // records, and the count is not carried out of the transaction.
      res.status(429).json({
        error: "quota exceeded",
        quota: "capability-devices",
        limit: MAX_CAPABILITY_DEVICES_PER_APP,
        used: MAX_CAPABILITY_DEVICES_PER_APP,
        requested: 1,
      });
      return;
    }
    res.status(200).json(result);
  });

  router.get("/", (req: Request, res: Response) => {
    const { accountId, app } = req.query;
    if (typeof accountId !== "string" || accountId.trim() === "") {
      res.status(400).json({ error: "accountId is required" });
      return;
    }
    if (!validApp(app)) {
      res.status(400).json({ error: "app must be a reverse-DNS app id" });
      return;
    }
    const records = resolve(req, accountId).listCapabilityRecords(app, staleBefore());
    res.status(200).json({ records });
  });

  return router;
}
