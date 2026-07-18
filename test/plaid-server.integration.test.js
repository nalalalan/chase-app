"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

async function waitFor(url, attempts = 60) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Test server did not become ready");
}

test("live API reports freshness and rejects a second Link Item", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "a3-plaid-test-"));
  const port = 32000 + (process.pid % 10000);
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({
    version: 1,
    createdAt: now,
    updatedAt: now,
    settings: {},
    transactions: [],
    imports: [],
    snapshots: [],
    advisorRuns: [],
    messages: [],
    events: [],
    bankConnections: [{
      id: "keep",
      provider: "plaid",
      institutionName: "Bank",
      institutionId: "ins_test",
      createdAt: now,
      updatedAt: now,
      lastSyncAt: now,
      lastError: "",
      accountCount: 1
    }],
    bankAccounts: [],
    bankSyncs: [{
      id: "sync",
      provider: "plaid",
      connectionId: "keep",
      reason: "test",
      createdAt: now,
      accounts: 1
    }],
    spendingLocks: []
  }));

  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: String(port),
      A3_DATA_DIR: dataDir,
      A3_ACCESS_CODE: "test-code",
      A3_TOKEN_SECRET: "test-secret",
      PLAID_CLIENT_ID: "test-client",
      PLAID_SECRET: "test-secret",
      PLAID_ENV: "sandbox",
      A3_MONITOR_INTERVAL_MS: String(24 * 60 * 60 * 1000),
      A3_PLAID_SYNC_MIN_INTERVAL_MS: String(24 * 60 * 60 * 1000)
    },
    stdio: "ignore"
  });

  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(`${baseUrl}/health`);
  const headers = { "Content-Type": "application/json", "x-a3-access": "test-code" };
  const statusResponse = await fetch(`${baseUrl}/api/plaid/status`, { headers });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.plaid.freshness.state, "current");
  assert.equal(status.plaid.freshness.isStale, false);
  assert.equal(status.plaid.balanceEndpointEnabled, false);

  const healthResponse = await fetch(`${baseUrl}/health`);
  const health = await healthResponse.json();
  assert.equal(health.autoUpdate.intervalMs, 24 * 60 * 60 * 1000 + 60 * 1000);

  const linkResponse = await fetch(`${baseUrl}/api/plaid/link-token`, {
    method: "POST",
    headers,
    body: "{}"
  });
  assert.equal(linkResponse.status, 409);
  const link = await linkResponse.json();
  assert.equal(link.code, "PLAID_CONNECTION_EXISTS");
});
