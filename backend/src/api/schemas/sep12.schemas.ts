import { z } from 'zod';
import { httpsUrl, languageTag, memoType, optionalString, stellarPublicKey } from './common.schemas';

/** SEP-12 KYC request schemas. */

const UPLOAD_ID_SUFFIX = '_upload_id';

/** Name of a KYC document field; also used to build storage keys. */
export const DOCUMENT_FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/;

const documentFieldName = z
  .string({ error: 'field_name is required' })
  .regex(DOCUMENT_FIELD_NAME, 'field_name must be lowercase letters, digits and underscores');

/**
 * SEP-9 fields accepted as text. Payment-card fields (`card.*`) are left out on
 * purpose: card numbers and CVCs must not be stored by this service.
 */
const SEP9_TEXT_FIELDS = [
  // Natural person
  'first_name', 'last_name', 'given_name', 'family_name', 'additional_name',
  'address', 'city', 'state_or_province', 'postal_code', 'address_country_code', 'country_code',
  'mobile_number', 'mobile_number_format', 'birth_date', 'birth_place', 'birth_country_code',
  'tax_id', 'tax_id_name', 'occupation', 'employer_name', 'employer_address', 'language_code',
  'id_type', 'id_country_code', 'id_issue_date', 'id_expiration_date', 'id_number',
  'photo_id_type', 'photo_id_number', 'ip_address', 'sex', 'referral_id',
  // Financial account
  'bank_name', 'bank_account_type', 'bank_account_number', 'bank_number', 'bank_phone_number',
  'bank_branch_number', 'external_transfer_memo', 'clabe_number', 'cbu_number', 'cbu_alias',
  'mobile_money_number', 'mobile_money_provider', 'crypto_address', 'crypto_memo',
  // Organization
  'organization.name', 'organization.VAT_number', 'organization.registration_number',
  'organization.registration_date', 'organization.registered_address',
  'organization.number_of_shareholders', 'organization.shareholder_name',
  'organization.address_country_code', 'organization.state_or_province', 'organization.city',
  'organization.postal_code', 'organization.director_name', 'organization.website',
  'organization.email', 'organization.phone',
] as const;

const sep9TextFields = Object.fromEntries(
  SEP9_TEXT_FIELDS.map((field) => [field, optionalString(field, 1024)]),
) as Record<(typeof SEP9_TEXT_FIELDS)[number], ReturnType<typeof optionalString>>;

/** GET /customer — query params */
export const getCustomerQuerySchema = z.object({
  account: stellarPublicKey('account'),
  memo: optionalString('memo', 88),
  memo_type: memoType.optional(),
  type: optionalString('type', 64),
  lang: languageTag.optional(),
});

/**
 * PUT /customer — JSON body, or the text fields of a multipart body.
 *
 * Unknown members are refused rather than stored. Documents uploaded through a
 * pre-signed URL are referenced as `<document field>_upload_id`.
 */
export const putCustomerBodySchema = z
  .object({
    ...sep9TextFields,
    account: stellarPublicKey('account'),
    id: optionalString('id', 128),
    type: optionalString('type', 64),
    transaction_id: optionalString('transaction_id', 128),
    memo: optionalString('memo', 88),
    memo_type: memoType.optional(),
    lang: languageTag.optional(),
    callback: httpsUrl('callback').optional(),
    first_name: z.string().min(1, 'first_name cannot be empty').max(256).optional(),
    last_name: z.string().min(1, 'last_name cannot be empty').max(256).optional(),
    email_address: z.email('email_address must be a valid email').max(254).optional(),
  })
  .catchall(z.unknown())
  .superRefine((body, ctx) => {
    for (const [key, value] of Object.entries(body)) {
      if (Object.hasOwn(putCustomerFields, key)) continue;
      const isUploadReference =
        key.endsWith(UPLOAD_ID_SUFFIX) &&
        DOCUMENT_FIELD_NAME.test(key.slice(0, -UPLOAD_ID_SUFFIX.length));
      if (!isUploadReference) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Unrecognized field' });
      } else if (!z.uuid().safeParse(value).success) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} must be a valid upload id` });
      }
    }
  });

const putCustomerFields: Record<string, unknown> = putCustomerBodySchema.shape;

/** DELETE /customer/:account — path params */
export const deleteCustomerParamsSchema = z.object({ account: stellarPublicKey('account') });

/** POST /customer/upload-url. Type and size limits are applied by the controller. */
export const uploadUrlBodySchema = z.strictObject({
  account: stellarPublicKey('account'),
  field_name: documentFieldName,
  content_type: z
    .string({ error: 'content_type is required' })
    .min(1, 'content_type is required')
    .max(128),
  /** Sent as a string by the dashboard and as a number by other clients. */
  file_size: z
    .union([z.string(), z.number()], 'file_size is required')
    .refine((value) => /^[1-9]\d{0,15}$/.test(String(value)), {
      message: 'file_size must be a positive integer number of bytes',
    }),
});

export const uploadConfirmBodySchema = z.strictObject({
  upload_id: z.uuid('upload_id must be a valid upload id'),
  account: stellarPublicKey('account'),
});
