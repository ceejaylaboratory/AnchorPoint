import { useCallback, useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { AlertCircle, CheckCircle2, Loader2, RotateCcw, Upload, X } from 'lucide-react';
import { PATTERNS } from '../lib/validation';
import { useTranslation } from '../i18n/config';

/** E.164: leading +, country code 1-9, 7–14 further digits. */
const PHONE_PATTERN = /^\+[1-9]\d{7,14}$/;
/** National identity documents are issued as alphanumeric strings, no separators. */
const ID_NUMBER_PATTERN = /^[A-Za-z0-9]+$/;
/** ICAO passport numbers are 6–9 alphanumeric characters. */
const PASSPORT_PATTERN = /^[A-Za-z0-9]{6,9}$/;

export const ID_TYPES = [
  { value: 'national_id', labelKey: 'kyc.idTypes.nationalId' },
  { value: 'passport', labelKey: 'kyc.idTypes.passport' },
  { value: 'drivers_license', labelKey: 'kyc.idTypes.driversLicense' },
] as const;

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

const buildKycSchema = (t: TranslateFn) =>
  z
    .object({
      firstName: z
        .string()
        .trim()
        .min(2, t('kyc.errors.firstNameMin'))
        .max(64, t('kyc.errors.firstNameMax')),
      lastName: z
        .string()
        .trim()
        .min(2, t('kyc.errors.lastNameMin'))
        .max(64, t('kyc.errors.lastNameMax')),
      emailAddress: z
        .string()
        .trim()
        .min(1, t('kyc.errors.emailRequired'))
        .max(254, t('kyc.errors.emailMax'))
        .regex(PATTERNS.EMAIL, t('kyc.errors.emailInvalid')),
      mobileNumber: z
        .string()
        .trim()
        .min(1, t('kyc.errors.mobileRequired'))
        .regex(
          PHONE_PATTERN,
          t('kyc.errors.mobileInvalid'),
        ),
      idType: z.enum(['national_id', 'passport', 'drivers_license']),
      idNumber: z
        .string()
        .trim()
        .min(1, t('kyc.errors.identityRequired'))
        .regex(ID_NUMBER_PATTERN, t('kyc.errors.identityAlphanumeric')),
    })
    // Length rules differ per document, so they run once the type is known.
    .superRefine((values, ctx) => {
      const { idType, idNumber } = values;

      if (idType === 'passport' && idNumber && !PASSPORT_PATTERN.test(idNumber)) {
        ctx.addIssue({
          code: 'custom',
          path: ['idNumber'],
          message: t('kyc.errors.passportInvalid'),
        });
        return;
      }

      if (idType !== 'passport' && idNumber && (idNumber.length < 5 || idNumber.length > 20)) {
        ctx.addIssue({
          code: 'custom',
          path: ['idNumber'],
          message: t('kyc.errors.identityLength'),
        });
      }
    });

export type KycFormValues = z.infer<ReturnType<typeof buildKycSchema>>;

export const EMPTY_KYC_VALUES: KycFormValues = {
  firstName: '',
  lastName: '',
  emailAddress: '',
  mobileNumber: '',
  idType: 'national_id',
  idNumber: '',
};

export const KYC_DRAFT_STORAGE_KEY = 'anchorpoint_kyc_draft';
export const KYC_SESSION_KEY_STORAGE = 'anchorpoint_kyc_session_key';

let inMemorySessionKey: string | null = null;

export const getKycSessionKey = (): string => {
  try {
    const stored = sessionStorage.getItem(KYC_SESSION_KEY_STORAGE);
    if (stored) return stored;
    const generated =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2) + Date.now().toString(36);
    sessionStorage.setItem(KYC_SESSION_KEY_STORAGE, generated);
    return generated;
  } catch {
    if (!inMemorySessionKey) {
      inMemorySessionKey = Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
    return inMemorySessionKey;
  }
};

export const encryptKycDraft = (draft: Partial<KycFormValues>): string => {
  const key = getKycSessionKey();
  const json = JSON.stringify(draft);
  let result = '';
  for (let i = 0; i < json.length; i++) {
    result += String.fromCharCode(json.charCodeAt(i) ^ key.charCodeAt(i % key.length));
  }
  return btoa(result);
};

export const decryptKycDraft = (ciphertext: string): Partial<KycFormValues> | null => {
  try {
    const key = getKycSessionKey();
    const raw = atob(ciphertext);
    let result = '';
    for (let i = 0; i < raw.length; i++) {
      result += String.fromCharCode(raw.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    }
    return JSON.parse(result) as Partial<KycFormValues>;
  } catch {
    return null;
  }
};

export const loadKycDraft = (): Partial<KycFormValues> | null => {
  try {
    const ciphertext = localStorage.getItem(KYC_DRAFT_STORAGE_KEY);
    if (!ciphertext) return null;
    return decryptKycDraft(ciphertext);
  } catch {
    return null;
  }
};

export const saveKycDraft = (draft: Partial<KycFormValues>): void => {
  try {
    const encrypted = encryptKycDraft(draft);
    localStorage.setItem(KYC_DRAFT_STORAGE_KEY, encrypted);
  } catch {
    // Ignore storage errors (quota exceeded, private browsing)
  }
};

export const clearKycDraft = (): void => {
  try {
    localStorage.removeItem(KYC_DRAFT_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
};

/** Backend upload rules mirrored on the client so invalid files are blocked early. */
export const KYC_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const KYC_UPLOAD_ACCEPTED_TYPES = [
  'image/jpeg',
  'image/png',
  'application/pdf',
] as const;

export type KycUploadStatus = 'idle' | 'uploading' | 'success' | 'error' | 'cancelled';

export interface KycUploadState {
  status: KycUploadStatus;
  progress: number;
  fileName?: string;
  error?: string;
}

export interface KycUploadContext {
  file: File;
  onProgress: (percent: number) => void;
  signal: AbortSignal;
}

export interface KycUploadResult {
  /** Optional server-side identifier for the uploaded document. */
  documentId?: string;
}

interface KycFormProps {
  /** Receives the parsed, valid payload for the SEP-12 PUT /customer call. */
  onSubmit?: (values: KycFormValues) => void | Promise<void>;
  /** Prefill for resubmission after a rejection. */
  defaultValues?: Partial<KycFormValues>;
  /**
   * Uploads a validated identity document. Receives an abort signal so the
   * upload can be cancelled without discarding the rest of the form.
   */
  onUpload?: (ctx: KycUploadContext) => Promise<KycUploadResult | void>;
  /** Called whenever the upload status changes (progress, success, error, cancel). */
  onUploadStatusChange?: (state: KycUploadState) => void;
}

/** Returns a human-readable reason when a file violates backend upload rules. */
export const validateKycFile = (
  file: File,
  t: TranslateFn,
): string | null => {
  const accepted = KYC_UPLOAD_ACCEPTED_TYPES as readonly string[];
  if (!accepted.includes(file.type)) {
    return t('kyc.upload.errors.type', {
      types: KYC_UPLOAD_ACCEPTED_TYPES.map((type) => type.split('/')[1]).join(', '),
    });
  }
  if (file.size > KYC_UPLOAD_MAX_BYTES) {
    return t('kyc.upload.errors.size', {
      max: Math.round(KYC_UPLOAD_MAX_BYTES / (1024 * 1024)),
    });
  }
  if (file.size === 0) {
    return t('kyc.upload.errors.empty');
  }
  return null;
};

/** Inline, screen-reader-announced error rendered beneath its field. */
const FieldError = ({ id, message }: { id: string; message?: string }) =>
  message ? (
    <p id={id} role="alert" className="mt-1.5 flex items-start gap-1.5 text-xs text-rose-400">
      <AlertCircle size={13} className="mt-px shrink-0" aria-hidden="true" />
      {message}
    </p>
  ) : null;

/**
 * SEP-12 customer creation form with real-time validation feedback
 * and encrypted draft persistence across tab reloads.
 */
export const KycForm = ({
  onSubmit,
  defaultValues,
  onUpload,
  onUploadStatusChange,
}: KycFormProps) => {
  const { t } = useTranslation();
  const kycSchema = buildKycSchema(t);

  const [savedDraft, setSavedDraft] = useState<Partial<KycFormValues> | null>(null);
  const [uploadState, setUploadState] = useState<KycUploadState>({
    status: 'idle',
    progress: 0,
  });
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastFileRef = useRef<File | null>(null);

  const updateUploadState = useCallback(
    (next: KycUploadState) => {
      setUploadState(next);
      onUploadStatusChange?.(next);
    },
    [onUploadStatusChange],
  );

  // Abort any in-flight upload when the form unmounts.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors, isSubmitting, isSubmitSuccessful },
  } = useForm<KycFormValues>({
    resolver: zodResolver(kycSchema),
    mode: 'onBlur',
    reValidateMode: 'onChange',
    defaultValues: {
      ...EMPTY_KYC_VALUES,
      ...defaultValues,
    },
  });

  // On form mount, detect existing draft and prompt user
  useEffect(() => {
    const draft = loadKycDraft();
    if (draft) {
      const hasContent = Object.entries(draft).some(([k, v]) => {
        if (k === 'idType') return v && v !== 'national_id';
        return typeof v === 'string' && v.trim().length > 0;
      });
      if (hasContent) {
        setSavedDraft(draft);
      }
    }
  }, []);

  // Automatically sync form state to encrypted local draft storage on change
  useEffect(() => {
    const subscription = watch((values) => {
      if (!isSubmitSuccessful) {
        const hasContent = Object.entries(values).some(([k, v]) => {
          if (k === 'idType') return v && v !== 'national_id';
          return typeof v === 'string' && v.trim().length > 0;
        });
        if (hasContent) {
          saveKycDraft(values);
        }
      }
    });
    return () => subscription.unsubscribe();
  }, [watch, isSubmitSuccessful]);

  // Clear submitted PII so returning to the form never shows stale data.
  useEffect(() => {
    if (isSubmitSuccessful) {
      clearKycDraft();
      setSavedDraft(null);
      reset(EMPTY_KYC_VALUES, { keepIsSubmitSuccessful: true });
    }
  }, [isSubmitSuccessful, reset]);

  const submitHandler = handleSubmit(async (values) => {
    clearKycDraft();
    setSavedDraft(null);
    await onSubmit?.(values);
    reset();
  });

  const startUpload = useCallback(
    async (file: File) => {
      if (!onUpload) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      lastFileRef.current = file;
      setSelectedFile(file);
      setFileError(null);
      updateUploadState({ status: 'uploading', progress: 0, fileName: file.name });

      try {
        await onUpload({
          file,
          signal: controller.signal,
          onProgress: (percent) => {
            if (controller.signal.aborted) return;
            const clamped = Math.max(0, Math.min(100, Math.round(percent)));
            updateUploadState({
              status: 'uploading',
              progress: clamped,
              fileName: file.name,
            });
          },
        });
        if (controller.signal.aborted) return;
        updateUploadState({ status: 'success', progress: 100, fileName: file.name });
      } catch (err) {
        if (controller.signal.aborted) {
          updateUploadState({
            status: 'cancelled',
            progress: 0,
            fileName: file.name,
          });
          return;
        }
        const message =
          err instanceof Error && err.message
            ? err.message
            : t('kyc.upload.errors.network');
        updateUploadState({
          status: 'error',
          progress: 0,
          fileName: file.name,
          error: message,
        });
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
      }
    },
    [onUpload, t, updateUploadState],
  );

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    if (!file) return;
    const validationError = validateKycFile(file, t);
    if (validationError) {
      setFileError(validationError);
      setSelectedFile(null);
      lastFileRef.current = null;
      updateUploadState({ status: 'idle', progress: 0 });
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    void startUpload(file);
  };

  const handleRetryUpload = () => {
    const file = lastFileRef.current;
    if (!file) return;
    void startUpload(file);
  };

  const handleCancelUpload = () => {
    abortRef.current?.abort();
    abortRef.current = null;
  };

  const handleClearFile = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    lastFileRef.current = null;
    setSelectedFile(null);
    setFileError(null);
    updateUploadState({ status: 'idle', progress: 0 });
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleResumeDraft = () => {
    if (savedDraft) {
      reset({
        ...EMPTY_KYC_VALUES,
        ...savedDraft,
      });
      setSavedDraft(null);
    }
  };

  const handleDiscardDraft = () => {
    clearKycDraft();
    setSavedDraft(null);
  };

  /** Wires a field to its error message for both sighted and AT users. */
  const fieldA11y = (name: keyof KycFormValues) => ({
    'aria-invalid': errors[name] ? (true as const) : (false as const),
    'aria-describedby': errors[name] ? `${name}-error` : undefined,
  });

  const inputClass = (name: keyof KycFormValues) =>
    `input-field w-full ${errors[name] ? 'border-rose-500 focus:ring-rose-500' : ''}`;

  return (
    <form onSubmit={submitHandler} noValidate className="glass-card space-y-5 p-6">
      <div>
        <h3 className="font-display text-xl font-bold text-slate-100">{t('kyc.title')}</h3>
        <p className="mt-1 text-sm text-slate-400">{t('kyc.subtitle')}</p>
      </div>

      {/* Resume saved draft prompt */}
      {savedDraft && (
        <div
          role="region"
          aria-label="Saved KYC submission draft prompt"
          className="flex flex-col gap-3 rounded-xl border border-primary/30 bg-primary/10 p-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-center gap-2">
            <AlertCircle size={18} className="text-primary-text shrink-0" aria-hidden="true" />
            <p className="text-sm font-medium text-slate-200">
              Resume saved KYC submission?
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleResumeDraft}
              className="rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-text transition-all"
            >
              Resume
            </button>
            <button
              type="button"
              onClick={handleDiscardDraft}
              className="rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 transition-all"
            >
              Discard
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor="kyc-first-name" className="mb-1.5 block text-sm font-medium text-slate-300">
            {t('kyc.firstName')}
          </label>
          <input
            id="kyc-first-name"
            type="text"
            autoComplete="given-name"
            placeholder={t('kyc.placeholders.firstName')}
            className={inputClass('firstName')}
            {...fieldA11y('firstName')}
            {...register('firstName')}
          />
          <FieldError id="firstName-error" message={errors.firstName?.message} />
        </div>

        <div>
          <label htmlFor="kyc-last-name" className="mb-1.5 block text-sm font-medium text-slate-300">
            {t('kyc.lastName')}
          </label>
          <input
            id="kyc-last-name"
            type="text"
            autoComplete="family-name"
            placeholder={t('kyc.placeholders.lastName')}
            className={inputClass('lastName')}
            {...fieldA11y('lastName')}
            {...register('lastName')}
          />
          <FieldError id="lastName-error" message={errors.lastName?.message} />
        </div>
      </div>

      <div>
        <label htmlFor="kyc-email" className="mb-1.5 block text-sm font-medium text-slate-300">
          {t('kyc.emailAddress')}
        </label>
        <input
          id="kyc-email"
          type="email"
          autoComplete="email"
          placeholder={t('kyc.placeholders.email')}
          className={inputClass('emailAddress')}
          {...fieldA11y('emailAddress')}
          {...register('emailAddress')}
        />
        <FieldError id="emailAddress-error" message={errors.emailAddress?.message} />
      </div>

      <div>
        <label htmlFor="kyc-mobile" className="mb-1.5 block text-sm font-medium text-slate-300">
          {t('kyc.mobileNumber')}
        </label>
        <input
          id="kyc-mobile"
          type="tel"
          autoComplete="tel"
          placeholder={t('kyc.placeholders.mobile')}
          className={inputClass('mobileNumber')}
          {...fieldA11y('mobileNumber')}
          {...register('mobileNumber')}
        />
        <FieldError id="mobileNumber-error" message={errors.mobileNumber?.message} />
        {!errors.mobileNumber && (
          <p className="mt-1.5 text-xs text-slate-500">{t('kyc.hints.mobile')}</p>
        )}
      </div>

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-[minmax(0,12rem)_1fr]">
        <div>
          <label htmlFor="kyc-id-type" className="mb-1.5 block text-sm font-medium text-slate-300">
            {t('kyc.identityDocument')}
          </label>
          <select
            id="kyc-id-type"
            className={inputClass('idType')}
            {...fieldA11y('idType')}
            {...register('idType')}
          >
            {ID_TYPES.map((type) => (
              <option key={type.value} value={type.value}>
                {t(type.labelKey)}
              </option>
            ))}
          </select>
          <FieldError id="idType-error" message={errors.idType?.message} />
        </div>

        <div>
          <label htmlFor="kyc-id-number" className="mb-1.5 block text-sm font-medium text-slate-300">
            {t('kyc.identityNumber')}
          </label>
          <input
            id="kyc-id-number"
            type="text"
            autoComplete="off"
            placeholder={t('kyc.placeholders.identityNumber')}
            className={`${inputClass('idNumber')} font-mono tracking-wide`}
            {...fieldA11y('idNumber')}
            {...register('idNumber')}
          />
          <FieldError id="idNumber-error" message={errors.idNumber?.message} />
        </div>
      </div>

      {onUpload && (
        <div className="space-y-3 rounded-xl border border-slate-700/70 bg-slate-900/40 p-4">
          <div>
            <label
              htmlFor="kyc-document-upload"
              className="mb-1.5 block text-sm font-medium text-slate-300"
            >
              {t('kyc.upload.label')}
            </label>
            <p className="mb-2 text-xs text-slate-500">
              {t('kyc.upload.hint', {
                max: Math.round(KYC_UPLOAD_MAX_BYTES / (1024 * 1024)),
              })}
            </p>
            <input
              ref={fileInputRef}
              id="kyc-document-upload"
              type="file"
              accept={KYC_UPLOAD_ACCEPTED_TYPES.join(',')}
              onChange={handleFileChange}
              disabled={uploadState.status === 'uploading'}
              aria-invalid={fileError ? (true as const) : (false as const)}
              aria-describedby={fileError ? 'kyc-upload-error' : undefined}
              className="block w-full cursor-pointer rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-sm text-slate-300 file:mr-3 file:rounded-md file:border-0 file:bg-primary file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-primary-foreground hover:file:brightness-110 disabled:cursor-not-allowed disabled:opacity-60"
            />
          </div>

          {fileError && (
            <p
              id="kyc-upload-error"
              role="alert"
              className="flex items-start gap-1.5 text-xs text-rose-400"
            >
              <AlertCircle size={13} className="mt-px shrink-0" aria-hidden="true" />
              {fileError}
            </p>
          )}

          {selectedFile && uploadState.status !== 'idle' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs text-slate-300">
                <span className="truncate font-medium">{selectedFile.name}</span>
                <span className="shrink-0 text-slate-400">
                  {uploadState.status === 'uploading' && `${uploadState.progress}%`}
                  {uploadState.status === 'success' && t('kyc.upload.status.success')}
                  {uploadState.status === 'error' && t('kyc.upload.status.error')}
                  {uploadState.status === 'cancelled' && t('kyc.upload.status.cancelled')}
                </span>
              </div>

              {uploadState.status === 'uploading' && (
                <div
                  role="progressbar"
                  aria-label={t('kyc.upload.progressLabel')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={uploadState.progress}
                  className="h-2 w-full overflow-hidden rounded-full bg-slate-800"
                >
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-200"
                    style={{ width: `${uploadState.progress}%` }}
                  />
                </div>
              )}

              {uploadState.status === 'error' && (
                <p role="alert" className="flex items-start gap-1.5 text-xs text-rose-400">
                  <AlertCircle size={13} className="mt-px shrink-0" aria-hidden="true" />
                  {uploadState.error ?? t('kyc.upload.errors.network')}
                </p>
              )}

              {uploadState.status === 'success' && (
                <p role="status" className="flex items-center gap-1.5 text-xs text-emerald-300">
                  <CheckCircle2 size={13} aria-hidden="true" />
                  {t('kyc.upload.status.success')}
                </p>
              )}

              {uploadState.status === 'cancelled' && (
                <p role="status" className="text-xs text-slate-400">
                  {t('kyc.upload.status.cancelled')}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {uploadState.status === 'uploading' && (
                  <button
                    type="button"
                    onClick={handleCancelUpload}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 transition-all"
                  >
                    <X size={13} aria-hidden="true" />
                    {t('kyc.upload.cancel')}
                  </button>
                )}

                {(uploadState.status === 'error' || uploadState.status === 'cancelled') && (
                  <button
                    type="button"
                    onClick={handleRetryUpload}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-text transition-all"
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    {t('kyc.upload.retry')}
                  </button>
                )}

                {uploadState.status !== 'uploading' && (
                  <button
                    type="button"
                    onClick={handleClearFile}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 transition-all"
                  >
                    <Upload size={13} aria-hidden="true" />
                    {t('kyc.upload.replace')}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {isSubmitSuccessful && (
        <p
          role="status"
          className="flex items-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300"
        >
          <CheckCircle2 size={16} aria-hidden="true" />
          {t('kyc.success')}
        </p>
      )}

      <button
        type="submit"
        disabled={isSubmitting}
        className="action-button btn-primary flex w-full items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-text sm:w-auto"
      >
        {isSubmitting && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
        {isSubmitting ? t('kyc.submitting') : t('kyc.submit')}
      </button>
    </form>
  );
};

export default KycForm;
