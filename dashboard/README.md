
## Environment configuration

Copy .env.example to .env and set required values:

- VITE_API_BASE_URL (required for non-local deployments): base URL for the AnchorPoint API (e.g. https://api.example.com).

The app validates this value at startup (src/lib/env.ts) and logs a clear warning when it is missing/invalid.
