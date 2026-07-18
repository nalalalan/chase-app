"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  effectiveMonitorInterval,
  plaidFreshness,
  providerAccountFingerprintSet,
  removePlaidConnectionFromStore,
  resolvePlaidLinkConnection,
  storedConnectionTransactionSet,
  stringSetsEqual
} = require("../lib/plaid-state");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-07-18T20:00:00.000Z");

test("monitor interval always clears the sync gate without enabling a disabled monitor", () => {
  assert.equal(effectiveMonitorInterval(DAY, DAY), DAY + 60 * 1000);
  assert.equal(effectiveMonitorInterval(25 * HOUR, DAY), 25 * HOUR);
  assert.equal(effectiveMonitorInterval(0, DAY), 0);
});

test("freshness is current after a recent successful sync", () => {
  const result = plaidFreshness({
    connections: [{ id: "keep", lastError: "" }],
    lastGoodSyncAt: new Date(NOW - 6 * HOUR).toISOString(),
    lastCheckAt: new Date(NOW - HOUR).toISOString(),
    monitorIntervalMs: 25 * HOUR,
    nowMs: NOW
  });
  assert.equal(result.state, "current");
  assert.equal(result.isStale, false);
});

test("a current connection error marks cached data stale immediately", () => {
  const result = plaidFreshness({
    connections: [{ id: "keep", lastError: "ITEM_LOGIN_REQUIRED" }],
    lastGoodSyncAt: new Date(NOW - HOUR).toISOString(),
    lastCheckAt: new Date(NOW).toISOString(),
    monitorIntervalMs: 25 * HOUR,
    nowMs: NOW
  });
  assert.equal(result.state, "stale");
  assert.equal(result.reason, "sync_error");
  assert.equal(result.isStale, true);
});

test("a cleared connection error does not leave a historical sticky stale state", () => {
  const result = plaidFreshness({
    connections: [{ id: "keep", lastError: "" }],
    lastGoodSyncAt: new Date(NOW - HOUR).toISOString(),
    lastCheckAt: new Date(NOW).toISOString(),
    monitorIntervalMs: 25 * HOUR,
    nowMs: NOW
  });
  assert.equal(result.state, "current");
  assert.equal(result.reason, "");
});

test("missing and overdue successful syncs are explicit stale states", () => {
  const never = plaidFreshness({
    connections: [{ id: "keep", lastError: "" }],
    monitorIntervalMs: DAY,
    nowMs: NOW
  });
  assert.equal(never.reason, "never_synced");

  const overdue = plaidFreshness({
    connections: [{ id: "keep", lastError: "" }],
    lastGoodSyncAt: new Date(NOW - 30 * HOUR).toISOString(),
    monitorIntervalMs: DAY,
    nowMs: NOW
  });
  assert.equal(overdue.reason, "overdue");
  assert.equal(overdue.isStale, true);
});

test("Link refuses a second Item and allows explicit update mode", () => {
  const connections = [{ id: "keep" }];
  const create = resolvePlaidLinkConnection(connections, "");
  assert.equal(create.ok, false);
  assert.equal(create.status, 409);
  assert.equal(create.code, "PLAID_CONNECTION_EXISTS");

  const update = resolvePlaidLinkConnection(connections, "keep");
  assert.equal(update.ok, true);
  assert.equal(update.connection.id, "keep");

  const missing = resolvePlaidLinkConnection(connections, "missing");
  assert.equal(missing.status, 404);
});

test("provider account parity is order independent and exact", () => {
  const left = [
    { type: "depository", subtype: "checking", mask: "1111", name: "Checking" },
    { type: "credit", subtype: "credit card", mask: "2222", name: "Card" }
  ];
  const right = [...left].reverse();
  assert.equal(stringSetsEqual(
    providerAccountFingerprintSet(left, "ins_56"),
    providerAccountFingerprintSet(right, "ins_56")
  ), true);
  assert.equal(stringSetsEqual(
    providerAccountFingerprintSet(left, "ins_56"),
    providerAccountFingerprintSet(right.slice(1), "ins_56")
  ), false);
});

test("duplicate removal preserves the kept connection and historical audit arrays", () => {
  const sharedTransaction = {
    date: "2026-07-16",
    description: "Merchant",
    category: "Food",
    amount: 10,
    plaidInstitutionId: "ins_56",
    plaidAccountType: "credit",
    plaidAccountSubtype: "credit card",
    plaidAccountMask: "2222"
  };
  const store = {
    updatedAt: "before",
    bankConnections: [{ id: "keep", accountCount: 2 }, { id: "drop", accountCount: 2 }],
    bankAccounts: [{ id: "a", connectionId: "keep" }, { id: "b", connectionId: "drop" }],
    bankSyncs: [{ id: "s1", connectionId: "keep" }, { id: "s2", connectionId: "drop" }],
    transactions: [
      { ...sharedTransaction, id: "t1", source: "plaid:keep" },
      { ...sharedTransaction, id: "t2", source: "plaid:drop" }
    ],
    imports: [{ id: "history" }],
    snapshots: [{ id: "snapshot" }],
    events: [{ id: "event" }]
  };
  assert.equal(stringSetsEqual(
    storedConnectionTransactionSet(store, "keep"),
    storedConnectionTransactionSet(store, "drop")
  ), true);

  const result = removePlaidConnectionFromStore(store, {
    keepConnectionId: "keep",
    dropConnectionId: "drop",
    keepAccountCount: 4,
    now: "after",
    removeDuplicateTransactions: true
  });
  assert.deepEqual(result.bankConnections, [{ id: "keep", accountCount: 4 }]);
  assert.deepEqual(result.bankAccounts, [{ id: "a", connectionId: "keep" }]);
  assert.deepEqual(result.bankSyncs, [{ id: "s1", connectionId: "keep" }]);
  assert.deepEqual(result.transactions.map((item) => item.source), ["plaid:keep"]);
  assert.deepEqual(result.imports, store.imports);
  assert.deepEqual(result.snapshots, store.snapshots);
  assert.deepEqual(result.events, store.events);
});

test("visible UI has a stale indicator and keeps connection creation hidden when connected", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /id="bankFreshness"/);
  assert.match(app, /freshness\?\.isStale/);
  assert.match(app, /"bank stale"/);
  assert.match(app, /button\.hidden = connected/);
  assert.match(app, /stale \? "retry sync" : "sync"/);
});
