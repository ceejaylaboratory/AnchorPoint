import { Router } from 'express';
import { sep12Controller } from '../controllers/sep12.controller';
import { authMiddleware } from '../middleware/auth.middleware';
import {
  kycUploadLimiter,
  parseKycUpload,
  persistKycDocuments,
  requireOwnKycAccount,
  validateKycDocuments,
} from '../middleware/kyc-upload.middleware';
import { kycWebhookSignatureMiddleware } from '../middleware/kyc-webhook.middleware';
import { validate } from '../middleware/validate.middleware';
import {
  deleteCustomerParamsSchema,
  getCustomerQuerySchema,
  putCustomerBodySchema,
  uploadConfirmBodySchema,
  uploadUrlBodySchema,
} from '../schemas/sep12.schemas';

const router = Router();

/**
 * @swagger
 * /sep12/customer:
 *   put:
 *     summary: Upload customer information and documents
 *     description: Submits KYC fields (JSON or multipart form) and optional JPEG/PNG/PDF documents to the KYC provider.
 *     tags: [SEP-12]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - account
 *             properties:
 *               account:
 *                 type: string
 *                 description: Stellar account (G...)
 *               memo_type:
 *                 type: string
 *                 enum:
 *                   - id
 *                   - text
 *                   - hash
 *               email_address:
 *                 type: string
 *                 format: email
 *               memo:
 *                 type: string
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               mobile_number:
 *                 type: string
 *               birth_date:
 *                 type: string
 *               bank_account_number:
 *                 type: string
 *               bank_number:
 *                 type: string
 *               bank_phone_number:
 *                 type: string
 *               tax_id:
 *                 type: string
 *               tax_id_name:
 *                 type: string
 *               address:
 *                 type: string
 *               city:
 *                 type: string
 *               state_or_province:
 *                 type: string
 *               postal_code:
 *                 type: string
 *               country_code:
 *                 type: string
 *               ip_address:
 *                 type: string
 *               photo_id_type:
 *                 type: string
 *               photo_id_number:
 *                 type: string
 *             additionalProperties: true
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - account
 *             properties:
 *               account:
 *                 type: string
 *                 description: Stellar account (G...)
 *               memo_type:
 *                 type: string
 *                 enum:
 *                   - id
 *                   - text
 *                   - hash
 *               email_address:
 *                 type: string
 *                 format: email
 *               memo:
 *                 type: string
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               mobile_number:
 *                 type: string
 *               birth_date:
 *                 type: string
 *               bank_account_number:
 *                 type: string
 *               bank_number:
 *                 type: string
 *               bank_phone_number:
 *                 type: string
 *               tax_id:
 *                 type: string
 *               tax_id_name:
 *                 type: string
 *               address:
 *                 type: string
 *               city:
 *                 type: string
 *               state_or_province:
 *                 type: string
 *               postal_code:
 *                 type: string
 *               country_code:
 *                 type: string
 *               ip_address:
 *                 type: string
 *               photo_id_type:
 *                 type: string
 *               photo_id_number:
 *                 type: string
 *             additionalProperties:
 *               type: string
 *               format: binary
 *     responses:
 *       202:
 *         description: Customer information accepted
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                 status:
 *                   type: string
 *                   enum:
 *                     - ACCEPTED
 *                     - PROCESSING
 *                     - NEEDS_INFO
 *                     - REJECTED
 *       400:
 *         description: Invalid fields or uploaded file
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       401:
 *         description: Missing or invalid SEP-10 JWT
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       403:
 *         description: Authenticated account does not match request account
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       413:
 *         description: File or form field too large
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       415:
 *         description: File is not a JPEG, PNG or PDF, or does not match its declared type
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       429:
 *         description: Too many KYC submissions for this account
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 */
router.put(
  '/customer',
  authMiddleware,
  kycUploadLimiter,
  parseKycUpload,
  validateKycDocuments,
  validate({ body: putCustomerBodySchema }),
  requireOwnKycAccount,
  persistKycDocuments,
  sep12Controller.putCustomer.bind(sep12Controller)
);

/**
 * @swagger
 * /sep12/customer:
 *   get:
 *     summary: Get customer KYC status
 *     tags: [SEP-12]
 *     parameters:
 *       - in: query
 *         name: account
 *         required: true
 *         schema:
 *           type: string
 *         description: Stellar account (G...)
 *       - in: query
 *         name: memo
 *         schema:
 *           type: string
 *         description: Memo identifying a shared-account customer
 *       - in: query
 *         name: memo_type
 *         schema:
 *           type: string
 *           enum:
 *             - id
 *             - text
 *             - hash
 *         description: Memo type
 *       - in: query
 *         name: type
 *         schema:
 *           type: string
 *         description: KYC type of the customer
 *       - in: query
 *         name: lang
 *         schema:
 *           type: string
 *         description: Language code for field descriptions
 *     responses:
 *       200:
 *         description: Customer KYC status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                 status:
 *                   type: string
 *                 provided_fields:
 *                   type: object
 *                 fields:
 *                   type: object
 *       400:
 *         description: Invalid query parameters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       404:
 *         description: Customer not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 */
router.get(
  '/customer',
  validate({ query: getCustomerQuerySchema }),
  sep12Controller.getCustomer.bind(sep12Controller)
);

/**
 * @swagger
 * /sep12/customer/{account}:
 *   delete:
 *     summary: Delete customer PII
 *     description: Soft-deletes the customer KYC record; it is permanently purged after the retention period.
 *     tags: [SEP-12]
 *     parameters:
 *       - in: path
 *         name: account
 *         required: true
 *         schema:
 *           type: string
 *         description: Stellar account (G...)
 *     responses:
 *       200:
 *         description: Customer deleted
 *       400:
 *         description: Invalid account
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       404:
 *         description: Customer not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 */
router.delete(
  '/customer/:account',
  authMiddleware,
  validate({ params: deleteCustomerParamsSchema }),
  sep12Controller.deleteCustomer.bind(sep12Controller)
);

/**
 * @swagger
 * /sep12/customer/{account}:
 *   delete:
 *     summary: Delete customer PII (Right to be Forgotten)
 *     description: Soft-deletes the customer KYC record and queues document purging. PII is anonymized while transaction records are retained for accounting compliance.
 *     tags: [SEP-12]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: account
 *         required: true
 *         schema:
 *           type: string
 *         description: Stellar account (G...)
 *     responses:
 *       200:
 *         description: Customer deleted successfully
 *       400:
 *         description: Invalid account
 *       401:
 *         description: Missing or invalid SEP-10 JWT
 *       403:
 *         description: Authenticated account does not match request account
 *       404:
 *         description: Customer not found
 *       500:
 *         description: Internal server error
 */

/**
 * @swagger
 * /sep12/customer/upload-url:
 *   post:
 *     summary: Request a pre-signed URL for direct file upload
 *     tags: [SEP-12]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - account
 *               - field_name
 *               - content_type
 *               - file_size
 *             properties:
 *               account:
 *                 type: string
 *               field_name:
 *                 type: string
 *                 description: SEP-9 field the file is for, e.g. photo_id_front
 *               content_type:
 *                 type: string
 *                 enum:
 *                   - image/jpeg
 *                   - image/png
 *                   - application/pdf
 *               file_size:
 *                 type: integer
 *                 description: File size in bytes
 *     responses:
 *       200:
 *         description: Pre-signed upload URL
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 upload_id:
 *                   type: string
 *                 url:
 *                   type: string
 *                   format: uri
 *                 expires_at:
 *                   type: string
 *                   format: date-time
 *       400:
 *         description: Missing fields, disallowed content type or file too large
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       401:
 *         description: Missing or invalid SEP-10 JWT
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 */
router.post(
  '/customer/upload-url',
  authMiddleware,
  kycUploadLimiter,
  validate({ body: uploadUrlBodySchema }),
  requireOwnKycAccount,
  sep12Controller.getUploadUrl.bind(sep12Controller)
);

/**
 * @swagger
 * /sep12/customer/upload-confirm:
 *   post:
 *     summary: Confirm a direct file upload was completed
 *     tags: [SEP-12]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - upload_id
 *               - account
 *             properties:
 *               upload_id:
 *                 type: string
 *               account:
 *                 type: string
 *     responses:
 *       200:
 *         description: Upload confirmed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 upload_id:
 *                   type: string
 *                 status:
 *                   type: string
 *                   enum:
 *                     - COMPLETED
 *       400:
 *         description: upload_id and account are required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       401:
 *         description: Missing or invalid SEP-10 JWT
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       403:
 *         description: Account does not match session or upload record
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       404:
 *         description: Upload record not found or expired
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       422:
 *         description: File not found in storage
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 */
router.post(
  '/customer/upload-confirm',
  authMiddleware,
  kycUploadLimiter,
  validate({ body: uploadConfirmBodySchema }),
  sep12Controller.confirmUpload.bind(sep12Controller)
);

/**
 * @swagger
 * /sep12/webhook:
 *   post:
 *     summary: Webhook for 3rd party KYC provider updates
 *     tags: [SEP-12]
 *     parameters:
 *       - in: header
 *         name: x-kyc-signature
 *         schema:
 *           type: string
 *         description: "`sha256=<hex>` HMAC-SHA256 of `<timestamp>.<raw body>` keyed with KYC_WEBHOOK_SECRET. `t=<timestamp>,v1=<hex>` is also accepted, in this header or in Persona-Signature."
 *       - in: header
 *         name: x-kyc-timestamp
 *         schema:
 *           type: string
 *         description: Unix time in seconds. Must be within five minutes of the server clock.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: Provider-specific webhook payload
 *     responses:
 *       200:
 *         description: Webhook processed
 *       400:
 *         description: Invalid webhook payload
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       401:
 *         description: Missing, invalid or expired signature
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       404:
 *         description: Customer not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 */
router.post('/webhook', kycWebhookSignatureMiddleware, sep12Controller.handleWebhook.bind(sep12Controller));

export default router;
