import { Response } from "express";
import { AuthRequest } from "../middleware/auth.middleware";
import { ApiKeyFormatError, ApiKeyService } from "../../services/api-key.service";
import { Tier } from "../../services/tier-config.service";
import prisma from "../../lib/prisma";
import adminAuditService from '../../services/admin-audit.service';

const VALID_TIERS: Tier[] = ["Free", "Pro", "Enterprise"];

async function getUserByPublicKey(publicKey: string) {
  return prisma.user.findUnique({ where: { publicKey } });
}

export const createKey =
  (apiKeyService: ApiKeyService) => async (req: AuthRequest, res: Response) => {
    const publicKey = req.user?.publicKey;
    if (!publicKey) return res.status(401).json({ error: "Unauthorized" });

    const user = await getUserByPublicKey(publicKey);
    if (!user) return res.status(404).json({ error: "User not found" });

    const { tier } = req.body;
    if (!VALID_TIERS.includes(tier)) {
      return res
        .status(400)
        .json({
          error: `Invalid tier. Must be one of: ${VALID_TIERS.join(", ")}`,
        });
    }

    try {
      const record = await apiKeyService.createKey(user.id, tier as Tier);
      await adminAuditService.recordRequest(req, {
        action: "API_KEY_CREATE",
        targetEntity: `api_key:${record.id}`,
        after: { tier: record.tier, isActive: record.isActive },
      });
      return res.status(201).json(record);
    } catch (err) {
      if (err instanceof ApiKeyFormatError) {
        return res.status(500).json({ error: "Failed to generate a valid API key" });
      }
      throw err;
    }
  };

export const listKeys =
  (apiKeyService: ApiKeyService) => async (req: AuthRequest, res: Response) => {
    const publicKey = req.user?.publicKey;
    if (!publicKey) return res.status(401).json({ error: "Unauthorized" });

    const user = await getUserByPublicKey(publicKey);
    if (!user) return res.status(404).json({ error: "User not found" });

    const keys = await apiKeyService.listKeys(user.id);
    return res.status(200).json(keys);
  };

export const revokeKey =
  (apiKeyService: ApiKeyService) => async (req: AuthRequest, res: Response) => {
    const publicKey = req.user?.publicKey;
    if (!publicKey) return res.status(401).json({ error: "Unauthorized" });

    const user = await getUserByPublicKey(publicKey);
    if (!user) return res.status(404).json({ error: "User not found" });

    const success = await apiKeyService.revokeKey(req.params.id, user.id);
    if (!success) return res.status(403).json({ error: "Forbidden" });

    await adminAuditService.recordRequest(req, {
      action: "API_KEY_REVOKE",
      targetEntity: `api_key:${req.params.id}`,
      after: { isActive: false },
    });

    return res.status(204).send();
  };

export const rotateKeyHandler =
  (apiKeyService: ApiKeyService) => async (req: AuthRequest, res: Response) => {
    const publicKey = req.user?.publicKey;
    if (!publicKey) return res.status(401).json({ error: "Unauthorized" });

    const user = await getUserByPublicKey(publicKey);
    if (!user) return res.status(404).json({ error: "User not found" });

    const { keyId, overlapDays } = req.body;
    if (!keyId) return res.status(400).json({ error: "keyId is required" });

    try {
      const result = await apiKeyService.rotateKey(user.id, keyId, overlapDays ?? 7);
      await adminAuditService.recordRequest(req, {
        action: "API_KEY_ROTATE",
        targetEntity: `api_key:${keyId}`,
        metadata: { newKeyId: result.newKey.id, oldKeyExpiresAt: result.oldKeyExpiresAt },
      });
      return res.status(200).json(result);
    } catch (err: any) {
      if (err instanceof ApiKeyFormatError) {
        return res.status(500).json({ error: "Failed to generate a valid API key" });
      }
      return res.status(400).json({ error: err.message || "Failed to rotate key" });
    }
  };

