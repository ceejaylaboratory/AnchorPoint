# OpenAPI Documentation Guide

AnchorPoint generates and validates its OpenAPI 3.0 specification from JSDoc `@swagger` annotations in `backend/src/`.

## Adding or Updating Endpoints

1. Add a `@swagger` JSDoc block above your Express route handler in `backend/src/api/` or `backend/src/index.ts`.
2. Reference shared schemas from `backend/src/config/swagger.ts` (such as `#/components/schemas/Error` for error responses and `bearerAuth` for authenticated routes).
3. Regenerate the spec and verify no breaking changes:
   ```bash
   cd backend
   npm run generate:openapi
   npm run swagger:validate
   ```

## CI Validation

Both `.github/workflows/backend.yml` and `.github/workflows/api-docs.yml` run `npm run swagger:validate` on pull requests and pushes to `main`.
