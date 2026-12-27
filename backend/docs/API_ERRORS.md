# API errors and request validation

## Error body

Every JSON error has the same members, whichever route produced it:

```json
{
  "code": "VALIDATION_ERROR",
  "message": "Validation failed",
  "details": [
    { "field": "amount", "path": ["amount"], "message": "amount must be greater than 0" }
  ],
  "requestId": "0b2f3c0e-6f0c-4f57-9b0e-1d4f3f0f7f5a",
  "error": "amount must be greater than 0"
}
```

| Member | Meaning |
| --- | --- |
| `code` | Stable, upper-case identifier. Match on this. |
| `message` | Human-readable summary. The wording may change. |
| `details` | Optional. For validation errors, one entry per invalid field. |
| `requestId` | Same value as the `X-Request-Id` response header. Quote it when reporting a problem. |
| `error` | The failure as a string, as the SEP specifications require. Some SEP endpoints send a token such as `missing_required_params`. |

A handler may add members of its own, such as `success: false` on relayer routes. Thrown errors also carry the RFC 7807 members `type`, `title`, `status`, `detail` and `instance`.

A client can send its own `X-Request-Id` (up to 128 letters, digits, `.`, `_` or `-`). Any other value is replaced.

| Status | Default `code` |
| --- | --- |
| 400 | `BAD_REQUEST`, `VALIDATION_ERROR`, `INVALID_JSON`, `INVALID_UPLOAD` |
| 401 | `UNAUTHORIZED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND` |
| 409 | `CONFLICT`, `ALREADY_EXISTS`; SEP-24: `INVALID_STATUS_TRANSITION`, `STATUS_CONFLICT`, `NONCE_REUSED`, `TRANSACTION_NOT_ACTIVE`, `CONCURRENT_MODIFICATION`, `SEP24_STATUS_MANAGED` |
| 413 | `PAYLOAD_TOO_LARGE` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 429 | `RATE_LIMIT_EXCEEDED` |
| 500 | `INTERNAL_SERVER_ERROR`, `STORAGE_PROVIDER_ERROR` |
| 502 / 503 / 504 | `BAD_GATEWAY` / `SERVICE_UNAVAILABLE` / `GATEWAY_TIMEOUT` |

Outside `development` and `test`, a 5xx body contains only the code, a generic message and the request id. The cause is in the server log.

## How it works

- `requestContextMiddleware` runs first. It assigns the request id and formats every JSON error, including those a handler sends directly.
- `errorHandler` maps thrown errors: `AppException`, `AppError`, Zod, JWT, Prisma, Multer and body-parser errors.
- `notFoundHandler` answers unmatched routes.

In a handler, throw one of the classes from `types/errors.ts`, or send `res.status(4xx).json({ error: '...' })`. Both produce the body above.

## Validating requests

Schemas live in `src/api/schemas` and are applied where the route is declared:

```ts
router.post('/submit', validate({ body: relayerSubmitBodySchema }), submitSignedTransaction);
```

`validate` accepts `body`, `query`, `params` and `headers`. Parsed values replace the originals, except for headers.

- Use the helpers in `common.schemas.ts` for amounts, accounts, asset codes and ids.
- Amounts are decimal strings with at most 7 decimal places. Exponents, signs and values Stellar cannot represent are rejected.
- Use `z.strictObject` for bodies that move money, authenticate or carry KYC data, so unknown members are refused.
