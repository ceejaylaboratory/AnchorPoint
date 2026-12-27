# API Versioning and Deprecation Policy

## Versioning Strategy

AnchorPoint mounts versioned backend APIs under `/api/v1/*` (and `/v1/*`). Responses from versioned endpoints include `X-API-Version: v1`.

SEP protocol endpoints (`/sep6`, `/sep10`, `/sep12`, `/sep24`, `/sep31`, `/sep38`, `/sep40`, `/auth`, `/.well-known/stellar.toml`) remain at their standard Stellar SEP discovery paths.

## Deprecation and Sunset Policy

Legacy unversioned `/api/*` routes remain mounted as backward-compatible aliases during the transition period and emit standard deprecation headers:

- `Deprecation: true`
- `Sunset: Wed, 30 Jun 2027 00:00:00 GMT`
- `Link: </api/v1/...>; rel="successor-version"`
- `X-API-Version: v1`

Breaking changes are introduced only in a new major path prefix (`/api/v2`) with at least 6 months of overlap and `Sunset` notice on the prior version.
