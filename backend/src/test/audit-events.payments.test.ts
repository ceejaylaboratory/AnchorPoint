import type { Request, Response } from 'express';

/** Audit coverage for operations that move funds or approve moving them. */
const create = jest.fn();
const db = {
  adminConfigAuditLog: { create },
  adminUser: { findFirst: jest.fn() },
  transaction: { findMany: jest.fn(), update: jest.fn() },
};
const multisig: Record<string, jest.Mock> = {};
const relayer: Record<string, jest.Mock> = {};
const recurring: Record<string, jest.Mock> = {};
const sep31: Record<string, jest.Mock> = {};
const lookup = jest.fn();

/** Forwards calls lazily, since the mock factories run before the consts above. */
const forward = (target: () => Record<string, jest.Mock>) =>
  new Proxy({}, { get: (_t, name: string) => (...args: unknown[]) => target()[name](...args) });

jest.mock('../lib/prisma', () => ({ __esModule: true, default: db }));
jest.mock('../lib/socket', () => ({ emitTransactionStatusUpdate: jest.fn() }));
jest.mock('../lib/heartbeat', () => ({ pingHeartbeat: jest.fn() }));
jest.mock('../config/queue', () => ({}));
jest.mock('../services/sep31CallbackNotifier', () => ({ createCallbackNotifier: jest.fn() }));
jest.mock('../services/multisig.service', () => ({ __esModule: true, default: forward(() => multisig) }));
jest.mock('../services/relayer.service', () => ({ relayerService: forward(() => relayer) }));
jest.mock('../services/recurring-payments.service', () => ({
  RecurringPaymentsService: jest.fn(() => forward(() => recurring)),
}));
jest.mock('../services/sep31.service', () => ({ SEP31Service: jest.fn(() => forward(() => sep31)) }));
jest.mock('../services/stellar.service', () => ({
  stellarService: { getHorizonServer: () => ({ transactions: () => ({ transaction: () => ({ call: lookup }) }) }) },
}));

import express from 'express';
import request from 'supertest';
import multisigController from '../api/controllers/multisig.controller';
import * as recurringController from '../api/controllers/recurring-payments.controller';
import * as relayerController from '../api/controllers/relayer.controller';
import adminRouter from '../api/routes/admin.route';
import { signAccessToken } from '../services/auth.service';
import { transactionReconcileScheduler } from '../workers/transaction-reconcile.scheduler';

const invoke = async (handler: (req: any, res: any) => unknown, req: object) => {
  const res = { locals: {} } as unknown as Response;
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.send = jest.fn(() => res);
  const base = { headers: {}, body: {}, params: {}, user: { publicKey: 'G1' }, res };
  await handler({ ...base, ...req } as unknown as Request, res);
};
const entries = () => create.mock.calls.map(([{ data }]) => data);

describe('audit events for payments and approvals', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    create.mockResolvedValue({});
  });

  it.each([
    ['createTransaction', 'createTransaction', 'MULTISIG_TRANSACTION_CREATE', { id: 'm1', status: 'PENDING' }],
    ['addSignature', 'addSignature', 'MULTISIG_TRANSACTION_SIGN', { status: 'READY' }],
    ['submitTransaction', 'submitTransaction', 'MULTISIG_TRANSACTION_SUBMIT', { status: 'SUBMITTED' }],
    ['createAdminProposal', 'createAdminProposal', 'ADMIN_PROPOSAL_CREATE', { id: 'p1', status: 'PROPOSED' }],
    ['approveAdminProposal', 'approveAdminProposal', 'ADMIN_PROPOSAL_APPROVE', { status: 'APPROVED' }],
    ['rejectAdminProposal', 'rejectAdminProposal', 'ADMIN_PROPOSAL_REJECT', { status: 'REJECTED' }],
    ['executeAdminProposal', 'executeAdminProposal', 'ADMIN_PROPOSAL_EXECUTE', { proposal: { status: 'EXECUTED' } }],
  ] as const)('multisig %s', async (method, service, action, result) => {
    multisig[service] = jest.fn().mockResolvedValue(result);
    await invoke(multisigController[method].bind(multisigController), {
      params: { transactionId: 'm1', proposalId: 'p1' },
      body: { signature: 'sig-value', signedEnvelopeXdr: 'xdr-value', payload: { WEBHOOK_SECRET: 'whsec' } },
    });

    expect(entries()).toEqual([expect.objectContaining({ action, actorId: 'G1' })]);
    expect(entries()[0].targetEntity).toMatch(/:(m1|p1)$/);
    expect(JSON.stringify(entries())).not.toMatch(/sig-value|xdr-value|whsec/);
  });

  it('records rejected relayer submissions as failures', async () => {
    relayer.submitSignedTransaction = jest.fn().mockResolvedValue({ success: false, error: 'bad seq' });
    await invoke(relayerController.submitSignedTransaction, {
      body: { signedTransactionXdr: 'AAAA', networkPassphrase: 'net' },
    });
    expect(entries()).toEqual([expect.objectContaining({ action: 'PAYMENT_SUBMIT', result: 'failure' })]);
  });

  it('records recurring payment changes', async () => {
    recurring.createSchedule = jest.fn().mockResolvedValue({ id: 's1' });
    recurring.updateScheduleStatus = jest.fn().mockResolvedValue({});
    recurring.deleteSchedule = jest.fn().mockResolvedValue(undefined);
    const body = { destination: 'G2', assetCode: 'USDC', amount: '5', cron: '* * * * *' };

    await invoke(recurringController.createRecurringPaymentSchedule, { body });
    await invoke(recurringController.updateRecurringPaymentScheduleStatus, {
      params: { id: 's1' },
      body: { status: 'PAUSED' },
    });
    await invoke(recurringController.deleteRecurringPaymentSchedule, { params: { id: 's1' } });

    expect(entries().map((e) => [e.action, e.targetEntity])).toEqual([
      ['RECURRING_PAYMENT_CREATE', 'recurring_payment:s1'],
      ['RECURRING_PAYMENT_STATUS_UPDATE', 'recurring_payment:s1'],
      ['RECURRING_PAYMENT_DELETE', 'recurring_payment:s1'],
    ]);
  });

  it('records reconciled transactions under a system actor', async () => {
    db.transaction.findMany.mockResolvedValue([{ id: 't1', status: 'pending_stellar', stellarTxId: 'h' }]);
    db.transaction.update.mockResolvedValue({ id: 't1' });
    lookup.mockResolvedValue({ successful: true });

    await transactionReconcileScheduler.reconcile();

    expect(entries()).toEqual([
      expect.objectContaining({
        action: 'TRANSACTION_STATUS_UPDATE',
        actorId: 'system:transaction-reconcile',
        diff: JSON.stringify({ status: { before: 'pending_stellar', after: 'completed' } }),
      }),
    ]);
  });

  it('records only the fields an admin transaction override changed', async () => {
    db.adminUser.findFirst.mockResolvedValue({ id: 'admin-1', email: 'a@example.com', role: 'OPS' });
    sep31.getTransaction = jest.fn().mockResolvedValue({ status: 'pending_sender', amountFee: '1' });
    sep31.updateStatus = jest.fn().mockResolvedValue({});
    const app = express().use(express.json()).use('/admin', adminRouter);

    const res = await request(app)
      .patch('/admin/transactions/t1')
      .set('Authorization', `Bearer ${signAccessToken('admin-1')}`)
      .send({ status: 'completed' });

    expect(res.status).toBe(200);
    expect(entries()).toEqual([
      expect.objectContaining({
        actorId: 'admin-1',
        targetEntity: 'transaction:t1',
        diff: JSON.stringify({ status: { before: 'pending_sender', after: 'completed' } }),
      }),
    ]);
  });
});
