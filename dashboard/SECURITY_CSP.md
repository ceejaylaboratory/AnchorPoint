# Dashboard Content Security Policy

The dashboard ships with a baseline CSP via `dashboard/index.html`.

## Policy goals
- Load scripts/styles/assets only from trusted origins (`self`, required Google Fonts domains).
- Allow Stellar/Horizon/API/wallet network calls over HTTPS/WSS (`connect-src 'self' https: wss:`) while keeping deployment-specific tightening possible.
- Block object embeds and framing (`object-src 'none'`, `frame-ancestors 'none'`).
- Require HTTPS for remote images/assets (`img-src 'self' data: https:`) to prevent mixed content.

## Deployment notes
- For stricter production, replace `connect-src https: wss:` with explicit API/Horizon/Soroban/WebSocket origins.
- If hosting behind a reverse proxy/CDN, prefer the same CSP as an HTTP response header (stronger than meta).
- Avoid adding `unsafe-eval`; do not add remote script origins.
