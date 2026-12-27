# Incoming webhook signatures

Every incoming callback must be signed with HMAC-SHA256 and carry a timestamp. Requests that are unsigned, wrongly signed, or more than five minutes away from the server clock get `401` and change nothing.

| Endpoint | Secret | Signature header | Timestamp header |
| --- | --- | --- | --- |
| `POST /sep12/webhook` | `KYC_WEBHOOK_SECRET` | `X-KYC-Signature` or `Persona-Signature` | `X-KYC-Timestamp` |
| `POST /api/events/horizon` | `HORIZON_WEBHOOK_SECRET` | `X-Stellar-Signature` | `X-Stellar-Timestamp` |
| `POST /api/events/webhook` | `WEBHOOK_SECRET` | `X-AnchorPoint-Signature` | `X-AnchorPoint-Timestamp` |

`/api/events/webhook` uses the Horizon scheme instead when the request has an `X-Stellar-Signature` header, or when `HORIZON_WEBHOOK_SECRET` is set and there is no `X-AnchorPoint-Signature` header.

## Scheme

```
signed payload = <timestamp> + "." + <raw request body>
signature      = "sha256=" + hex(HMAC-SHA256(secret, signed payload))
```

- `timestamp` is Unix time in seconds.
- Sign the exact bytes you send. Parsing and re-serialising the JSON breaks the signature.
- The KYC and Horizon endpoints also accept both values in one header: `t=<timestamp>,v1=<hex>`.

```bash
BODY='{"providerRef":"ref_123","status":"accepted"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$KYC_WEBHOOK_SECRET" -hex | awk '{print $NF}')

curl -X POST "$BASE_URL/sep12/webhook" \
  -H 'Content-Type: application/json' \
  -H "X-KYC-Timestamp: $TS" \
  -H "X-KYC-Signature: sha256=$SIG" \
  -d "$BODY"
```

## Errors

| `error` | Cause |
| --- | --- |
| `missing_signature` | No signature header |
| `missing_timestamp`, `invalid_timestamp` | No usable timestamp |
| `timestamp_too_old` | Outside the five-minute window |
| `invalid_signature` | Wrong secret, or the body or timestamp was changed |
| `webhook_secret_not_configured` | The server has no secret for this endpoint |

`/api/events/webhook` describes the same failures in words instead of tokens.

## KYC providers

`KYC_WEBHOOK_SECRET` is required for every provider, `mock` included. Without it the endpoint refuses all callbacks.

- **Persona** signs `<timestamp>.<body>` and sends `Persona-Signature: t=...,v1=...`, which is accepted as is. While Persona rotates a secret it sends two signatures in one header; that form is not supported, so update `KYC_WEBHOOK_SECRET` as part of the rotation.
- **Shufti** callbacks do not carry a signed timestamp. Send them through a relay that verifies the Shufti signature and signs the request again with the scheme above.
