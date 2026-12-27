# Audit log

Privileged and financial actions are recorded in `AdminConfigAuditLog` through
`adminAuditService` (`src/services/admin-audit.service.ts`).

| Field | Column |
| --- | --- |
| Actor | `actorId`, `actorEmail` (`system:<job>` for schedulers, `kyc-provider:<name>`, `db:<role>`) |
| Action, outcome | `action` (see `AdminAuditAction`), `result` |
| Target | `targetEntity`, e.g. `transaction:42` |
| Before / after | `diff` (`{ field: { before, after } }`), `changedKeys` |
| Origin | `ipAddress`, `userAgent`, `requestId` (the `X-Request-Id` header) |
| Time | `createdAt` |
| Chain | `sequence`, `hash`, `previousHash` |

## Recording an action

```ts
await adminAuditService.recordRequest(req, {
  action: 'PAYMENT_CREATE',
  targetEntity: `transaction:${id}`,
  before, after,
});
```

Outside a request use `recordConfigChange` with `systemActor('<job>')`. Secrets and
personal data are redacted before writing (`src/utils/audit-redaction.ts`), but pass
only the fields an auditor needs. Recording never throws: a failed write is logged as
`Failed to record admin config audit entry` and the action still succeeds, so alert on it.

Admin role changes are recorded by a trigger on `AdminUser`, as no API changes roles.

## Reading

Any admin role may call these:

- `GET /api/admin/audit-logs`: filters `action`, `actorId`, `targetEntity`, `requestId`,
  `result`, `startDate`, `endDate`; pages with `limit` (max 200) and `offset`.
- `GET /api/admin/audit-logs/verify`: recomputes the chain and returns
  `{ valid, entries, brokenAt, headHash }`.

## Tamper evidence

Database triggers reject UPDATE, DELETE and TRUNCATE, and hash each row together with
the previous row's hash. Someone who can disable triggers can still rewrite the whole
chain, or cut off its end, consistently. To detect that, compare against the `sequence`
and `hash` written to the application log with every entry.

The trigger tests need PostgreSQL:
`AUDIT_TEST_DATABASE_URL=postgresql://... npx jest audit-log-chain`.
