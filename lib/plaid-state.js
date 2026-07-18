"use strict";

const MIN_MONITOR_INTERVAL_MS = 60 * 1000;
const DEFAULT_STALE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function effectiveMonitorInterval(requestedIntervalMs, syncMinIntervalMs) {
  const requested = Number(requestedIntervalMs);
  const minimum = Number(syncMinIntervalMs);
  if (!Number.isFinite(requested) || requested < MIN_MONITOR_INTERVAL_MS) return requested;
  if (!Number.isFinite(minimum) || minimum < MIN_MONITOR_INTERVAL_MS) return requested;
  return Math.max(requested, minimum + MIN_MONITOR_INTERVAL_MS);
}

function keyPart(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function currentPlaidError(connections) {
  const connection = (connections || []).find((item) => String(item?.lastError || "").trim());
  return connection ? String(connection.lastError) : "";
}

function plaidFreshness(input = {}) {
  const connections = Array.isArray(input.connections) ? input.connections : [];
  const lastGoodSyncAt = String(input.lastGoodSyncAt || "");
  const lastCheckAt = String(input.lastCheckAt || "");
  const nowMs = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : Date.now();
  const configuredInterval = Number(input.monitorIntervalMs);
  const intervalMs = Number.isFinite(configuredInterval) && configuredInterval >= MIN_MONITOR_INTERVAL_MS
    ? configuredInterval
    : DEFAULT_STALE_INTERVAL_MS;
  const staleAfterMs = intervalMs + Math.max(15 * 60 * 1000, Math.round(intervalMs * 0.1));
  const lastGoodMs = Date.parse(lastGoodSyncAt);
  const ageMs = Number.isFinite(lastGoodMs) ? Math.max(0, nowMs - lastGoodMs) : null;
  const error = currentPlaidError(connections);

  const base = {
    state: "current",
    reason: "",
    isStale: false,
    lastGoodSyncAt,
    lastCheckAt,
    ageMs,
    staleAfterMs
  };

  if (!connections.length) {
    return { ...base, state: "disconnected", reason: "no_connection" };
  }
  if (error) {
    return { ...base, state: "stale", reason: "sync_error", isStale: true };
  }
  if (!Number.isFinite(lastGoodMs)) {
    return { ...base, state: "stale", reason: "never_synced", isStale: true };
  }
  if (ageMs > staleAfterMs) {
    return { ...base, state: "stale", reason: "overdue", isStale: true };
  }
  return base;
}

function resolvePlaidLinkConnection(connections, requestedConnectionId) {
  const rows = Array.isArray(connections) ? connections : [];
  const connectionId = String(requestedConnectionId || "").trim();
  if (connectionId) {
    const connection = rows.find((item) => item.id === connectionId);
    if (!connection) {
      return {
        ok: false,
        status: 404,
        code: "PLAID_CONNECTION_NOT_FOUND",
        error: "Plaid connection not found"
      };
    }
    return { ok: true, connection };
  }
  if (rows.length) {
    return {
      ok: false,
      status: 409,
      code: "PLAID_CONNECTION_EXISTS",
      error: "Update the existing bank connection instead of creating another Plaid Item"
    };
  }
  return { ok: true, connection: null };
}

function providerAccountFingerprint(account, institutionId = "") {
  return [
    institutionId,
    account?.type,
    account?.subtype,
    account?.mask,
    account?.name,
    account?.official_name
  ].map(keyPart).join("|");
}

function providerAccountFingerprintSet(accounts, institutionId = "") {
  return [...new Set((accounts || []).map((account) => providerAccountFingerprint(account, institutionId)))].sort();
}

function stringSetsEqual(left, right) {
  const a = [...(left || [])].sort();
  const b = [...(right || [])].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function storedTransactionLogicalKey(transaction) {
  const accountKey = [
    "plaid",
    transaction?.plaidInstitutionId,
    transaction?.plaidAccountType,
    transaction?.plaidAccountSubtype,
    transaction?.plaidAccountMask
  ].map(keyPart).join("|");
  const amount = Number(transaction?.amount || 0);
  return [
    "plaid",
    accountKey,
    transaction?.date || "",
    keyPart(transaction?.description),
    keyPart(transaction?.category),
    Number.isFinite(amount) ? amount.toFixed(2) : "0.00"
  ].join("|");
}

function storedConnectionTransactionSet(store, connectionId) {
  const source = `plaid:${connectionId}`;
  return [...new Set((store?.transactions || [])
    .filter((item) => item.source === source)
    .map(storedTransactionLogicalKey))].sort();
}

function removePlaidConnectionFromStore(store, options = {}) {
  const keepConnectionId = String(options.keepConnectionId || "");
  const dropConnectionId = String(options.dropConnectionId || "");
  if (!keepConnectionId || !dropConnectionId || keepConnectionId === dropConnectionId) {
    throw new Error("Distinct keep and drop connection IDs are required");
  }
  const connections = store?.bankConnections || [];
  if (!connections.some((item) => item.id === keepConnectionId)) throw new Error("Keep connection not found");
  if (!connections.some((item) => item.id === dropConnectionId)) throw new Error("Drop connection not found");
  const now = String(options.now || new Date().toISOString());
  const keepAccountCount = Number(options.keepAccountCount || 0);
  const dropSource = `plaid:${dropConnectionId}`;
  return {
    ...store,
    updatedAt: now,
    bankConnections: connections
      .filter((item) => item.id !== dropConnectionId)
      .map((item) => item.id === keepConnectionId && keepAccountCount > 0
        ? { ...item, accountCount: keepAccountCount }
        : item),
    bankAccounts: (store.bankAccounts || []).filter((item) => item.connectionId !== dropConnectionId),
    bankSyncs: (store.bankSyncs || []).filter((item) => item.connectionId !== dropConnectionId),
    transactions: options.removeDuplicateTransactions
      ? (store.transactions || []).filter((item) => item.source !== dropSource)
      : (store.transactions || [])
  };
}

module.exports = {
  currentPlaidError,
  effectiveMonitorInterval,
  plaidFreshness,
  providerAccountFingerprintSet,
  removePlaidConnectionFromStore,
  resolvePlaidLinkConnection,
  storedConnectionTransactionSet,
  stringSetsEqual
};
