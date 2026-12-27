/** PUT /sep12/customer document upload hardening (#1741). */

import fs from 'fs';
import path from 'path';
import express, { Request, Response } from 'express';
import request from 'supertest';

const mockAccount = 'GCM5WPR4DDR24FSAX5LIEM4J7AI3KOWJYANSXEPKYXCSZOTAYXE75AFN';
const OTHER_ACCOUNT = 'GB7KUA47QKRI6Q6X7C3HOC2HEP6VJQRQWQYQF66VJPHJRVMEDJOVML6K';
let mockCaller = mockAccount;

jest.mock('../middleware/auth.middleware', () => ({
  authMiddleware: (req: any, _res: unknown, next: () => void) => {
    req.user = { publicKey: mockCaller };
    next();
  },
}));

jest.mock('../../config/env', () => {
  const actual = jest.requireActual('../../config/env');
  return { ...actual, config: { ...actual.config, SEP12_MAX_FILE_SIZE_MB: 1 } };
});

// Wrapping a data key is covered by the key-management tests.
jest.mock('../../lib/key-management.service', () => ({
  getKeyManagementService: () => ({
    encryptKey: async (key: string) => ({ ciphertext: key }),
    decryptKey: async (key: { ciphertext: string }) => key.ciphertext,
  }),
}));

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPutCustomer = jest.fn((_req: Request, res: Response) => res.status(202).json({ id: 'ok' }));
jest.mock('../controllers/sep12.controller', () => ({
  sep12Controller: {
    putCustomer: (req: Request, res: Response) => mockPutCustomer(req, res),
    getCustomer: jest.fn(),
    deleteCustomer: jest.fn(),
    getUploadUrl: (_req: Request, res: Response) => res.status(200).json({ upload_id: 'u1' }),
    confirmUpload: jest.fn(),
    handleWebhook: jest.fn(),
  },
}));

import { redis } from '../../lib/redis';
import logger from '../../utils/logger';
import * as uploadStoreService from '../../services/upload-store.service';
import { requestContextMiddleware } from '../middleware/request-context.middleware';
import sep12Router from './sep12.route';

const app = express();
app.use(requestContextMiddleware);
app.use(express.json());
app.use('/sep12', sep12Router);

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('document contents'),
]);

const writtenPaths: string[] = [];

describe('PUT /sep12/customer uploads', () => {
  let writeFile: jest.SpyInstance;

  const submit = (file: Buffer, options: { contentType?: string; field?: string } = {}) =>
    request(app)
      .put('/sep12/customer')
      .field('account', mockAccount)
      .attach(options.field ?? 'photo_id_front', file, {
        filename: '../../evil.png',
        contentType: options.contentType ?? 'image/png',
      });

  beforeEach(() => {
    jest.clearAllMocks();
    mockCaller = mockAccount;
    writeFile = jest.spyOn(fs.promises, 'writeFile');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await uploadStoreService.discardStoredDocuments(writtenPaths.splice(0));
  });

  const expectNothingStored = () => {
    expect(writeFile).not.toHaveBeenCalled();
    expect(mockPutCustomer).not.toHaveBeenCalled();
  };

  it('stores an accepted document encrypted, under a server-generated name', async () => {
    const res = await submit(PNG);

    expect(res.status).toBe(202);
    const files = (mockPutCustomer.mock.calls[0][0] as any).files;
    const storedPath: string = files.photo_id_front[0].path;
    writtenPaths.push(storedPath);

    expect(path.dirname(storedPath)).toBe(uploadStoreService.KYC_UPLOAD_DIR);
    expect(path.basename(storedPath)).toMatch(/^photo_id_front-[0-9a-f-]{36}\.png$/);
    const onDisk = await fs.promises.readFile(storedPath);
    expect(onDisk.includes('document contents')).toBe(false);
    await expect(uploadStoreService.readStoredDocument(storedPath)).resolves.toEqual(PNG);
    // Plain text never touches the disk, not even in a temporary file.
    for (const [, data] of writeFile.mock.calls) {
      expect(Buffer.from(data).includes('document contents')).toBe(false);
    }
  });

  it('rejects a file over the size limit with 413', async () => {
    const res = await submit(Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]));

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', requestId: expect.any(String) });
    expectNothingStored();
  });

  it('accepts a file of exactly the size limit', async () => {
    const res = await submit(Buffer.concat([PNG, Buffer.alloc(1024 * 1024 - PNG.length)]));

    expect(res.status).toBe(202);
    writtenPaths.push((mockPutCustomer.mock.calls[0][0] as any).files.photo_id_front[0].path);
  });

  it.each([
    ['a type outside the allowlist', PNG, 'image/svg+xml'],
    ['an executable declared as PNG', Buffer.from('MZ\x90\x00 executable'), 'image/png'],
    ['a PNG declared as PDF', PNG, 'application/pdf'],
    ['an empty file', Buffer.alloc(0), 'image/png'],
  ])('rejects %s with 415', async (_name, file, contentType) => {
    const res = await submit(file, { contentType });

    expect(res.status).toBe(415);
    expect(res.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expectNothingStored();
  });

  it('rejects more files than allowed', async () => {
    const res = await submit(PNG)
      .attach('photo_id_back', PNG, { filename: 'b.png', contentType: 'image/png' })
      .attach('proof_of_income', PNG, { filename: 'c.png', contentType: 'image/png' });

    expect(res.status).toBe(400);
    expectNothingStored();
  });

  it('rejects field names that are not plain document names', async () => {
    const res = await submit(PNG, { field: '../../etc/passwd' });

    expect(res.status).toBe(400);
    expectNothingStored();
  });

  it('validates the other fields before storing the document', async () => {
    const res = await request(app)
      .put('/sep12/customer')
      .field('account', mockAccount)
      .field('is_admin', 'true')
      .attach('photo_id_front', PNG, { filename: 'a.png', contentType: 'image/png' });

    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([
      { field: 'is_admin', path: ['is_admin'], message: 'Unrecognized field' },
    ]);
    expectNothingStored();
  });

  it('rejects a submission for another account before storing the document', async () => {
    mockCaller = OTHER_ACCOUNT;
    const res = await submit(PNG);

    expect(res.status).toBe(403);
    expectNothingStored();
  });

  it('answers a failed storage write with a safe 500 and logs the cause', async () => {
    const cause = `EACCES: permission denied, open '${uploadStoreService.KYC_UPLOAD_DIR}/secret'`;
    writeFile.mockRejectedValue(new Error(cause));

    const res = await submit(PNG);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      code: 'STORAGE_PROVIDER_ERROR',
      error: 'storage_provider_error',
      requestId: expect.any(String),
    });
    expect(JSON.stringify(res.body)).not.toContain('EACCES');
    expect(logger.error).toHaveBeenCalledWith(
      'SEP-12 document storage failed',
      expect.objectContaining({ error: expect.stringContaining('EACCES') }),
    );
    expect(mockPutCustomer).not.toHaveBeenCalled();
  });

  it('removes stored documents when the submission fails afterwards', async () => {
    let storedPath = '';
    mockPutCustomer.mockImplementationOnce((req, res) => {
      storedPath = (req as any).files.photo_id_front[0].path;
      return res.status(500).json({ error: 'Internal Server Error' });
    });

    const res = await submit(PNG);
    expect(res.status).toBe(500);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(storedPath).not.toBe('');
    expect(fs.existsSync(storedPath)).toBe(false);
  });
});

describe('POST /sep12/customer/upload-url', () => {
  const body = {
    account: mockAccount,
    field_name: 'photo_id_front',
    content_type: 'image/png',
    file_size: '1024',
  };

  const { call } = redis as any;

  beforeEach(() => {
    mockCaller = mockAccount;
  });

  afterEach(() => {
    (redis as any).call = call;
  });

  it.each([
    ['a negative size', { file_size: '-1' }],
    ['a non-numeric size', { file_size: 'big' }],
    ['a path as the field name', { field_name: '../secrets' }],
    ['an unknown member', { bucket: 'other' }],
  ])('rejects %s', async (_name, change) => {
    const res = await request(app).post('/sep12/customer/upload-url').send({ ...body, ...change });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('limits requests per account, not per IP address', async () => {
    // The Redis stub used in tests does not count; fall back to the memory store.
    (redis as any).call = () => Promise.reject(new Error('redis unavailable'));
    mockCaller = 'GRATELIMITEDCALLER';
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      statuses.push((await request(app).post('/sep12/customer/upload-url').send(body)).status);
    }
    expect(statuses.slice(0, 30)).not.toContain(429);
    expect(statuses[30]).toBe(429);

    mockCaller = mockAccount;
    const other = await request(app).post('/sep12/customer/upload-url').send(body);
    expect(other.status).toBe(200);
  });
});
