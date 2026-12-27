# SEP Integration Testing Guide

`backend/src/test/sep-flows.integration.test.ts` provides deterministic integration coverage across SEP-1, SEP-6, SEP-10, SEP-12, SEP-24, SEP-31, and SEP-38 without requiring external Stellar Horizon or database services.

## Fixtures and Factories

- `createSepFixtures()` in `backend/src/test/sep-flows.integration.test.ts` supplies a deterministic Stellar account (`account`), `assetCode`, `issuer`, `validToken`, and `quoteId`.
- Each protocol suite verifies both a happy path and an explicit failure path (400 validation errors, 401 unauthorized requests, or 404 missing routes).

## Running Locally

```bash
cd backend
npm test -- src/test/sep-flows.integration.test.ts
```
