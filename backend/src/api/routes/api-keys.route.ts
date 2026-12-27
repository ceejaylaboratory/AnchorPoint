import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { validate } from "../middleware/validate.middleware";
import { idParams } from "../schemas/common.schemas";
import { createApiKeyBodySchema, rotateApiKeyBodySchema } from "../schemas/payments.schemas";
import { ApiKeyService } from "../../services/api-key.service";
import {
  createKey,
  listKeys,
  revokeKey,
  rotateKeyHandler,
} from "../controllers/api-keys.controller";

export function createApiKeysRouter(apiKeyService: ApiKeyService): Router {
  const router = Router();
  router.post("/", authMiddleware, validate({ body: createApiKeyBodySchema }), createKey(apiKeyService));
  router.post("/rotate", authMiddleware, validate({ body: rotateApiKeyBodySchema }), rotateKeyHandler(apiKeyService));
  router.get("/", authMiddleware, listKeys(apiKeyService));
  router.delete("/:id", authMiddleware, validate({ params: idParams() }), revokeKey(apiKeyService));
  return router;
}

