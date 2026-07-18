# Plaid duplicate Item removal

Use this runbook only for the verified duplicate Chase Items created on 2026-05-22. The command is dry-run-only unless `--apply` and the exact confirmation variable are both present. It never prints Plaid access tokens, account identifiers, account names, or balances.

## Preconditions

- Deploy the source containing `scripts/plaid-remove-duplicate.js` to A3.
- Keep A3 online and run during a quiet window away from the bank monitor tick.
- Confirm Plaid production usage still shows two Transactions subscriptions and the A3 provider plan has not changed.

## Dry run

From the linked A3 project:

```powershell
railway ssh -- node /app/scripts/plaid-remove-duplicate.js --keep-created-at 2026-05-22T20:05:11.755Z --drop-created-at 2026-05-22T20:06:52.468Z
```

Continue only when the output says `providerAccountParity: true`, `cachedTransactionParity: true`, both Items bill only `transactions`, and each Item exposes the same account count and account types.

## Apply

The apply command backs up `/data/state.json`, removes only the newer Plaid Item with `/item/remove`, verifies the older Item remains healthy, and atomically removes the duplicate connection rows from A3 state.

```powershell
railway ssh -- env A3_PLAID_DEDUPE_CONFIRM=REMOVE_NEWER_DUPLICATE node /app/scripts/plaid-remove-duplicate.js --apply --keep-created-at 2026-05-22T20:05:11.755Z --drop-created-at 2026-05-22T20:06:52.468Z
```

Do not rerun apply after a partial failure. Preserve the reported `state.pre-plaid-dedupe-*.json` backup and inspect provider Item state before recovery.

## Verification

- `GET /api/plaid/status` with the A3 access header reports one connection, four deduplicated accounts, `balanceMode: cached_accounts`, `balanceEndpointEnabled: false`, and no current error.
- `GET /health` remains healthy and connected.
- The private A3 page retains the same account types, balances, transactions, and decision state; only duplicate storage rows disappear.
- Plaid `/item/get` succeeds for the kept Item and fails for the removed Item.
- Plaid Production Usage shows one Transactions Item for the next UTC billing month. Plaid subscription charges are not prorated within the current month.
- Retain the backup through the next invoice, then remove it only in a separately approved cleanup.
