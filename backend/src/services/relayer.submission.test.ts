import { Account, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { TokenApprovalRequest } from '../types/relayer.types';
import { RelayerService } from './relayer.service';
import { stellarService } from './stellar.service';
import { AccountLockError, stellarSubmissionService } from './stellar-submission.service';

jest.mock('../lib/redis', () => ({ redis: {}, redlock: undefined }));
// The real module needs KMS, encryption and database configuration to load.
jest.mock('./stellar.service', () => ({
  stellarService: {
    getNetwork: () => 'testnet',
    getPassphrase: () => 'Test SDF Network ; September 2015',
    getHorizonServer: () => ({}),
  },
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('RelayerService approval submission', () => {
  const relayerKeypair = Keypair.random();
  const relayer = new RelayerService({
    relayerSecretKey: relayerKeypair.secret(),
    relayerPublicKey: relayerKeypair.publicKey(),
  });
  const approval = {
    userPublicKey: Keypair.random().publicKey(),
    assetCode: 'USDC',
    assetIssuer: relayerKeypair.publicKey(),
  } as TokenApprovalRequest;

  beforeEach(() => {
    jest.spyOn(relayer, 'verifySignature').mockResolvedValue({ valid: true });
    jest.spyOn(relayer, 'getFeeEstimate').mockResolvedValue({ recommendedFee: 250 } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('signs with the account loaded under the relayer submission lock', async () => {
    const submitBuilt = jest
      .spyOn(stellarSubmissionService, 'submitBuilt')
      .mockImplementation(async ({ build }) => {
        const transaction = build(new Account(relayerKeypair.publicKey(), '41') as never);
        return { transaction, response: { hash: 'h' } as never };
      });

    await expect(relayer.processApprovalRequest(approval)).resolves.toEqual({
      success: true,
      transactionHash: 'h',
    });

    expect(submitBuilt.mock.calls[0][0].accountId).toBe(relayerKeypair.publicKey());
    const { transaction } = await submitBuilt.mock.results[0].value;
    expect(transaction).toMatchObject({ sequence: '42', fee: '250' });
    expect(transaction.signatures).toHaveLength(1);
  });

  it('fee-bumps the transaction that was rejected for an insufficient fee', async () => {
    jest.spyOn(stellarSubmissionService, 'submitBuilt').mockImplementation(async ({ build }) => {
      build(new Account(relayerKeypair.publicKey(), '41') as never);
      throw Object.assign(new Error('rejected'), {
        response: { data: { extras: { result_codes: { transaction: 'tx_insufficient_fee' } } } },
      });
    });
    const submitFeeBump = jest
      .spyOn(relayer, 'submitFeeBump')
      .mockResolvedValue({ success: true, transactionHash: 'bumped' });

    await expect(relayer.processApprovalRequest(approval)).resolves.toEqual({
      success: true,
      transactionHash: 'bumped',
    });

    const inner = TransactionBuilder.fromXDR(
      submitFeeBump.mock.calls[0][0].transactionXdr,
      stellarService.getPassphrase()
    );
    expect(inner).toMatchObject({ sequence: '42' });
  });

  it('reports a busy relayer account as a failure', async () => {
    jest
      .spyOn(stellarSubmissionService, 'submitBuilt')
      .mockRejectedValue(new AccountLockError('timeout', relayerKeypair.publicKey()));
    const result = await relayer.processApprovalRequest(approval);
    expect(result.success).toBe(false);
    expect(result.error).toContain('nothing was submitted');
  });
});
