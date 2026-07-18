#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  providerAccountFingerprintSet,
  removePlaidConnectionFromStore,
  storedConnectionTransactionSet,
  stringSetsEqual
} = require("../lib/plaid-state");

const APPLY_CONFIRMATION = "REMOVE_NEWER_DUPLICATE";
const PLAID_BASE_URLS = {
  sandbox: "https://sandbox.plaid.com",
  development: "https://development.plaid.com",
  production: "https://production.plaid.com"
};

function parseArgs(argv) {
  const result = { apply: false, help: false, keepCreatedAt: "", dropCreatedAt: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") result.apply = true;
    else if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--keep-created-at") result.keepCreatedAt = String(argv[++index] || "");
    else if (arg === "--drop-created-at") result.dropCreatedAt = String(argv[++index] || "");
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return result;
}

function usage() {
  return [
    "Dry run (default):",
    "  node scripts/plaid-remove-duplicate.js --keep-created-at <ISO> --drop-created-at <ISO>",
    "",
    "Apply inside the A3 Railway service only:",
    `  A3_PLAID_DEDUPE_CONFIRM=${APPLY_CONFIRMATION} node scripts/plaid-remove-duplicate.js --apply --keep-created-at <ISO> --drop-created-at <ISO>`
  ].join("\n");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readStore(statePath) {
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function revealToken(stored, tokenSecret) {
  if (!stored) return "";
  if (typeof stored === "string") return stored;
  if (stored.plain) return String(stored.plain);
  assert(stored.alg === "aes-256-gcm", "Unsupported token storage");
  assert(tokenSecret, "Plaid token encryption secret missing");
  const key = crypto.createHash("sha256").update(tokenSecret).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(stored.iv, "base64"));
  decipher.setAuthTag(Buffer.from(stored.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(stored.ciphertext, "base64")),
    decipher.final()
  ]).toString("utf8");
}

class PlaidApiError extends Error {
  constructor(endpoint, status, payload) {
    super(`${endpoint} failed (${status}, ${payload?.error_code || "UNKNOWN"})`);
    this.name = "PlaidApiError";
    this.status = status;
    this.code = String(payload?.error_code || "");
    this.type = String(payload?.error_type || "");
  }
}

async function plaidPost(baseUrl, credentials, endpoint, payload) {
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: credentials.clientId,
      secret: credentials.secret,
      ...payload
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new PlaidApiError(endpoint, response.status, data);
  return data;
}

function sortedProducts(item, key) {
  return [...(item?.[key] || [])].map(String).sort();
}

function exactTransactionsSubscription(item) {
  return stringSetsEqual(sortedProducts(item, "products"), ["transactions"])
    && stringSetsEqual(sortedProducts(item, "billed_products"), ["transactions"]);
}

function accountTypeSummary(accounts) {
  return (accounts || []).map((account) => ({
    type: String(account.type || ""),
    subtype: String(account.subtype || "")
  }));
}

function transactionDateRange(store, connectionId) {
  const rows = (store.transactions || []).filter((item) => item.source === `plaid:${connectionId}`);
  const dates = rows.map((item) => String(item.date || "")).filter(Boolean).sort();
  return {
    count: rows.length,
    oldest: dates[0] || "",
    newest: dates[dates.length - 1] || ""
  };
}

function writeAtomicJson(filePath, data) {
  const tempPath = `${filePath}.plaid-dedupe-${process.pid}.tmp`;
  const handle = fs.openSync(tempPath, "wx", 0o600);
  try {
    fs.writeFileSync(handle, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(tempPath, filePath);
}

async function inspectConnection({ baseUrl, credentials, connection, tokenSecret }) {
  const accessToken = revealToken(connection.accessToken, tokenSecret);
  const itemResponse = await plaidPost(baseUrl, credentials, "/item/get", { access_token: accessToken });
  const accountResponse = await plaidPost(baseUrl, credentials, "/accounts/get", { access_token: accessToken });
  return {
    accessToken,
    item: itemResponse.item || {},
    status: itemResponse.status || {},
    accounts: accountResponse.accounts || []
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  assert(options.keepCreatedAt && options.dropCreatedAt, "Both exact createdAt values are required");
  assert(options.keepCreatedAt !== options.dropCreatedAt, "Keep and drop createdAt values must differ");

  const dataDir = path.resolve(process.env.A3_DATA_DIR || path.join(__dirname, "..", ".a3-data"));
  const statePath = path.join(dataDir, "state.json");
  const plaidEnv = String(process.env.PLAID_ENV || "sandbox").toLowerCase();
  const baseUrl = PLAID_BASE_URLS[plaidEnv];
  const credentials = {
    clientId: String(process.env.PLAID_CLIENT_ID || ""),
    secret: String(process.env.PLAID_SECRET || "")
  };
  const tokenSecret = String(process.env.A3_TOKEN_SECRET || process.env.A3_ACCESS_CODE || "");
  assert(baseUrl, "Unsupported PLAID_ENV");
  assert(credentials.clientId && credentials.secret, "Plaid credentials are not configured");
  assert(fs.existsSync(statePath), "A3 state file not found");

  const initialBytes = fs.readFileSync(statePath);
  const store = JSON.parse(initialBytes.toString("utf8"));
  const keepConnection = (store.bankConnections || []).find((item) => item.createdAt === options.keepCreatedAt);
  const dropConnection = (store.bankConnections || []).find((item) => item.createdAt === options.dropCreatedAt);
  assert(keepConnection, "Keep connection does not match the expected createdAt");
  assert(dropConnection, "Drop connection does not match the expected createdAt");
  assert(keepConnection.id !== dropConnection.id, "Keep and drop connections must differ");
  assert(Date.parse(dropConnection.createdAt) > Date.parse(keepConnection.createdAt), "Drop connection must be newer than keep connection");

  const keep = await inspectConnection({ baseUrl, credentials, connection: keepConnection, tokenSecret });
  const drop = await inspectConnection({ baseUrl, credentials, connection: dropConnection, tokenSecret });
  const keepInstitutionId = String(keep.item.institution_id || keepConnection.institutionId || "");
  const dropInstitutionId = String(drop.item.institution_id || dropConnection.institutionId || "");
  const providerParity = stringSetsEqual(
    providerAccountFingerprintSet(keep.accounts, keepInstitutionId),
    providerAccountFingerprintSet(drop.accounts, dropInstitutionId)
  );
  const storedParity = stringSetsEqual(
    storedConnectionTransactionSet(store, keepConnection.id),
    storedConnectionTransactionSet(store, dropConnection.id)
  );

  assert(!keep.item.error && !drop.item.error, "Both Plaid Items must be healthy");
  assert(keepInstitutionId && keepInstitutionId === dropInstitutionId, "Plaid institutions do not match");
  assert(exactTransactionsSubscription(keep.item) && exactTransactionsSubscription(drop.item), "Both Items must bill only Transactions");
  assert(providerParity, "Provider account sets do not match exactly");
  assert(storedParity, "Cached transaction sets do not match exactly");

  const summary = {
    mode: options.apply ? "apply" : "dry_run",
    plaidEnv,
    stateSha256: sha256(initialBytes),
    keep: {
      createdAt: keepConnection.createdAt,
      accountCount: keep.accounts.length,
      accountTypes: accountTypeSummary(keep.accounts),
      billedProducts: sortedProducts(keep.item, "billed_products"),
      cachedTransactions: transactionDateRange(store, keepConnection.id)
    },
    drop: {
      createdAt: dropConnection.createdAt,
      accountCount: drop.accounts.length,
      accountTypes: accountTypeSummary(drop.accounts),
      billedProducts: sortedProducts(drop.item, "billed_products"),
      cachedTransactions: transactionDateRange(store, dropConnection.id)
    },
    providerAccountParity: providerParity,
    cachedTransactionParity: storedParity
  };

  if (!options.apply) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  assert(plaidEnv === "production", "Apply mode is restricted to PLAID_ENV=production");
  assert(dataDir === path.resolve("/data"), "Apply mode is restricted to the Railway /data volume");
  assert(process.env.A3_PLAID_DEDUPE_CONFIRM === APPLY_CONFIRMATION, `Set A3_PLAID_DEDUPE_CONFIRM=${APPLY_CONFIRMATION}`);

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(dataDir, `state.pre-plaid-dedupe-${timestamp}.json`);
  fs.copyFileSync(statePath, backupPath, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(backupPath, 0o600);
  const backupBytes = fs.readFileSync(backupPath);
  assert(sha256(backupBytes) === sha256(initialBytes), "Backup hash mismatch");
  JSON.parse(backupBytes.toString("utf8"));

  await plaidPost(baseUrl, credentials, "/item/remove", { access_token: drop.accessToken });
  let dropInvalidated = false;
  try {
    await plaidPost(baseUrl, credentials, "/item/get", { access_token: drop.accessToken });
  } catch (error) {
    if (error instanceof PlaidApiError && ["INVALID_ACCESS_TOKEN", "ITEM_NOT_FOUND"].includes(error.code)) {
      dropInvalidated = true;
    } else {
      throw error;
    }
  }
  assert(dropInvalidated, "Removed Plaid Item is still accessible");

  const keepAfter = await inspectConnection({ baseUrl, credentials, connection: keepConnection, tokenSecret });
  assert(!keepAfter.item.error, "Kept Plaid Item is not healthy after removal");
  assert(exactTransactionsSubscription(keepAfter.item), "Kept Plaid Item subscription changed unexpectedly");
  assert(stringSetsEqual(
    providerAccountFingerprintSet(keep.accounts, keepInstitutionId),
    providerAccountFingerprintSet(keepAfter.accounts, keepInstitutionId)
  ), "Kept Plaid Item account set changed unexpectedly");

  const latestStore = readStore(statePath);
  const latestStoredParity = stringSetsEqual(
    storedConnectionTransactionSet(latestStore, keepConnection.id),
    storedConnectionTransactionSet(latestStore, dropConnection.id)
  );
  const nextStore = removePlaidConnectionFromStore(latestStore, {
    keepConnectionId: keepConnection.id,
    dropConnectionId: dropConnection.id,
    keepAccountCount: keepAfter.accounts.length,
    now: new Date().toISOString(),
    removeDuplicateTransactions: latestStoredParity
  });
  nextStore.events = [...(nextStore.events || []), {
    id: crypto.randomUUID(),
    createdAt: nextStore.updatedAt,
    type: "plaid_duplicate_removed",
    label: "Duplicate bank connection removed",
    detail: latestStoredParity
      ? "One duplicate Transactions Item removed; duplicate cached rows removed."
      : "One duplicate Transactions Item removed; unmatched cached rows preserved."
  }].slice(-400);
  writeAtomicJson(statePath, nextStore);

  const verifiedStore = readStore(statePath);
  assert((verifiedStore.bankConnections || []).length === (store.bankConnections || []).length - 1, "Connection count verification failed");
  assert((verifiedStore.bankConnections || []).some((item) => item.id === keepConnection.id), "Kept connection missing after write");
  assert(!(verifiedStore.bankConnections || []).some((item) => item.id === dropConnection.id), "Dropped connection remains after write");

  process.stdout.write(`${JSON.stringify({
    ...summary,
    mode: "applied",
    backupPath,
    removedCreatedAt: dropConnection.createdAt,
    keptCreatedAt: keepConnection.createdAt,
    duplicateCachedRowsRemoved: latestStoredParity,
    remainingConnectionCount: verifiedStore.bankConnections.length
  }, null, 2)}\n`);
}

main().catch((error) => {
  const payload = {
    ok: false,
    error: error.message,
    ...(error instanceof PlaidApiError ? { plaidStatus: error.status, plaidCode: error.code, plaidType: error.type } : {})
  };
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = 1;
});
