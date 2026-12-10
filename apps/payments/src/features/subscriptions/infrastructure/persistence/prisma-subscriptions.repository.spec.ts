import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../../database/prisma/generated/client.js';
import { PaymentProvider } from '../../../payments/domain/payment.entity.js';
import { AutoRenewalStatus } from '../../domain/enums/auto-renewal-status.enum.js';
import { SubscriptionStatus } from '../../domain/enums/subscription-status.enum.js';
import { AutoRenewalOperationStatus } from '../../domain/enums/auto-renewal-operation-status.enum.js';
import { AutoRenewalOperationType } from '../../domain/enums/auto-renewal-operation-type.enum.js';
import type {
  AutoRenewalOperation,
  BindProviderSubscriptionRepositoryParams,
  CreateSubscriptionRepositoryParams,
  RenewSubscriptionRepositoryParams,
} from '../../application/types/subscriptions.types.js';
import { PrismaSubscriptionsRepository } from './prisma-subscriptions.repository.js';

describe('PrismaSubscriptionsRepository.hasBusinessAccessAt', () => {
  it.each([
    [{ id: 'paid-subscription' }, true],
    [null, false],
  ] as const)('returns business access for a matching row of %j', async (row, expected) => {
    const { repository, tx } = fixture();
    const now = new Date('2026-11-03T12:00:00.000Z');
    tx.subscription.findFirst.mockResolvedValue(row);

    await expect(repository.hasBusinessAccessAt(42, now, tx)).resolves.toBe(expected);

    expect(tx.subscription.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        userId: 42,
        status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.PENDING] },
        startsAt: { lte: now },
        expiresAt: { gt: now },
      },
      select: { id: true },
    });
  });
});

describe('PrismaSubscriptionsRepository: payment application', () => {
  it('reconstructs the original result from the operation snapshot without reading subscription states', async () => {
    const { repository, tx } = fixture();
    const operation = transferOperation();
    operation.status = AutoRenewalOperationStatus.COMPLETED;
    operation.providerSubscriptionId = 'sub_new';
    tx.subscriptionPaymentApplication.findUnique.mockResolvedValue({
      paymentId: 'payment-id',
      payment: { userId: 42 },
      subscriptionId: 'new-subscription',
      action: 'SCHEDULED',
      paidPeriodEndsAt: new Date('2026-12-01T00:00:00.000Z'),
      autoRenewalOperation: operation,
    });

    await expect(repository.findPaymentApplication('payment-id', tx)).resolves.toEqual({
      paymentId: 'payment-id',
      userId: 42,
      autoRenewalOperation: operation,
      result: {
        subscriptionId: 'new-subscription',
        action: 'SCHEDULED',
        nextSubscriptionStartsAt: '2026-12-01T00:00:00.000Z',
        previousProviderSubscriptionId: 'sub_old',
      },
    });
    const [query] = tx.subscriptionPaymentApplication.findUnique.mock.calls[0];
    expect(query.where).toEqual({ paymentId: 'payment-id' });
    expect(query.select.autoRenewalOperation.select).toMatchObject({
      sourceProviderSubscriptionId: true,
      providerSubscriptionId: true,
      status: true,
    });
    expect(query.select.subscription).toBeUndefined();
    expect(query.select.autoRenewalOperation.select.subscription).toBeUndefined();
    expect(query.select.autoRenewalOperation.select.sourceSubscription).toBeUndefined();
  });

  it.each(['CREATED', 'RENEWED'])('reads %s without an auto-renewal operation', async (action) => {
    const { repository, tx } = fixture();
    tx.subscriptionPaymentApplication.findUnique.mockResolvedValue({
      paymentId: 'payment-id',
      payment: { userId: 42 },
      subscriptionId: 'new-subscription',
      action,
      paidPeriodEndsAt: new Date('2026-12-01T00:00:00.000Z'),
      autoRenewalOperation: null,
    });

    await expect(repository.findPaymentApplication('payment-id', tx)).resolves.toMatchObject({
      autoRenewalOperation: null,
      result: { action, previousProviderSubscriptionId: null },
    });
  });

  it('changes only lifecycle status when activating a paid period', async () => {
    const { repository, tx } = fixture();

    await repository.markActive(['next-subscription'], tx);

    expect(tx.subscription.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: ['next-subscription'] } },
      data: { status: SubscriptionStatus.ACTIVE },
    });
  });

  it('stores manual intent and only the prepared auto-renewal state through the supplied tx', async () => {
    const { repository, tx } = fixture();
    const operation = {
      ...transferOperation(), type: AutoRenewalOperationType.ENABLE, paymentId: null,
      status: AutoRenewalOperationStatus.ENABLE_PENDING,
      sourceSubscriptionId: null, sourceProviderSubscriptionId: null, providerSubscriptionId: 'sub_current',
    };
    await repository.createAutoRenewalOperation({ operation, autoRenewalStatus: AutoRenewalStatus.ENABLING }, tx);
    expect(tx.autoRenewalOperation.create).toHaveBeenCalledExactlyOnceWith({ data: operation });
    expect(tx.subscription.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: operation.subscriptionId }, data: { autoRenewalStatus: AutoRenewalStatus.ENABLING },
    });
  });

  it('atomically confirms the prepared manual result without changing bindings or dates', async () => {
    const { repository, tx } = fixture();
    await repository.completeAutoRenewalOperation({
      operationId: 'operation',
      autoRenewalStatus: AutoRenewalStatus.DISABLED,
    }, tx);
    expect(tx.autoRenewalOperation.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'operation' }, data: {
        status: AutoRenewalOperationStatus.COMPLETED,
        subscription: { update: { autoRenewalStatus: AutoRenewalStatus.DISABLED } },
      },
    });
  });

  it('propagates a write error so the caller can roll back manual intent', async () => {
    const { repository, tx } = fixture();
    const error = new Error('subscription update failed');
    tx.subscription.update.mockRejectedValue(error);
    await expect(repository.createAutoRenewalOperation({
      operation: transferOperation(), autoRenewalStatus: AutoRenewalStatus.DISABLING,
    }, tx)).rejects.toBe(error);
  });

  it('returns null for an unknown payment', async () => {
    const { repository, tx } = fixture();
    tx.subscriptionPaymentApplication.findUnique.mockResolvedValue(null);

    await expect(repository.findPaymentApplication('missing', tx)).resolves.toBeNull();
  });

  it('uses the common transaction-scoped user lock', async () => {
    const { repository, tx } = fixture();

    await repository.lockByUserId(42, tx);

    const [sql, key] = tx.$executeRaw.mock.calls[0];
    expect(sql.join('?')).toContain('pg_advisory_xact_lock(hashtextextended(?, 0))');
    expect(key).toBe('subscriptions:user:42');
  });

  it.each(['CREATED', 'SCHEDULED'] as const)(
    'creates %s and its required records in one nested write',
    async (action) => {
      const { repository, tx } = fixture();
      const params = creationParams();
      params.action = action;
      if (action === 'SCHEDULED') {
        params.autoRenewalTransfer = { operationId: 'operation-id', sourceSubscriptionId: 'old-subscription', sourceProviderSubscriptionId: 'sub_old' };
        params.providerSubscriptionId = null;
        params.autoRenewalStatus = AutoRenewalStatus.ENABLING;
      }

      await repository.createWithPaymentApplication(params, tx);

      expect(tx.subscription.create).toHaveBeenCalledTimes(1);
      const [query] = tx.subscription.create.mock.calls[0];
      const application = query.data.paymentApplications.create;
      expect(query.data.expiresAt).toEqual(params.expiresAt);
      expect(application).toEqual({
        paymentId: params.paymentId,
        action,
        paidPeriodEndsAt: params.expiresAt,
        autoRenewalOperation:
          action === 'SCHEDULED'
            ? {
                create: {
                  id: 'operation-id',
                  userId: 42,
                  type: AutoRenewalOperationType.TRANSFER,
                  status: AutoRenewalOperationStatus.DISABLE_PENDING,
                  subscriptionId: 'new-subscription',
                  provider: PaymentProvider.STRIPE,
                  providerSubscriptionId: null,
                  sourceSubscriptionId: 'old-subscription',
                  sourceProviderSubscriptionId: 'sub_old',
                },
              }
            : undefined,
      });
      expect(query.data).not.toHaveProperty('autoRenewalChangeId');
      expect(application).not.toHaveProperty('processingStatus');
      expect(tx.autoRenewalOperation.update).not.toHaveBeenCalled();
    },
  );

  it('records a renewal without an auto-renewal operation or changes to auto-renewal', async () => {
    const { repository, tx } = fixture();
    const params: RenewSubscriptionRepositoryParams = {
      paymentId: 'payment-id',
      subscriptionId: 'existing-subscription',
      expiresAt: new Date('2026-12-01T00:00:00.000Z'),
      status: SubscriptionStatus.ACTIVE,
    };

    await repository.renewWithPaymentApplication(params, tx);

    expect(tx.subscription.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: params.subscriptionId },
      data: {
        expiresAt: params.expiresAt,
        status: params.status,
        paymentApplications: {
          create: {
            paymentId: params.paymentId,
            action: 'RENEWED',
            paidPeriodEndsAt: params.expiresAt,
          },
        },
      },
    });
  });

  it('retires the old subscription and advances the operation in one nested write', async () => {
    const { repository, tx } = fixture();

    await repository.confirmAutoRenewalCancellation('operation-id', tx);

    expect(tx.autoRenewalOperation.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'operation-id' },
      data: {
        status: AutoRenewalOperationStatus.BINDING_PENDING,
        sourceSubscription: { update: { autoRenewalStatus: AutoRenewalStatus.RETIRED } },
      },
    });
    expect(tx.subscription.update).not.toHaveBeenCalled();
  });

  it('binds and completes in one nested write, preserving access dates and the source snapshot', async () => {
    const { repository, tx } = fixture();

    await repository.bindProviderSubscription(bindingParams(), tx);

    expect(tx.autoRenewalOperation.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'operation-id' },
      data: {
        status: AutoRenewalOperationStatus.COMPLETED,
        providerSubscriptionId: 'sub_new',
        subscription: {
          update: { providerSubscriptionId: 'sub_new', autoRenewalStatus: AutoRenewalStatus.ENABLED },
        },
      },
    });
    expect(tx.subscription.update).not.toHaveBeenCalled();
  });

  it('translates a duplicate provider binding into an application conflict', async () => {
    const { repository, tx } = fixture();
    tx.autoRenewalOperation.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('duplicate provider binding', {
        code: 'P2002',
        clientVersion: '7.8.0',
      }),
    );

    await expect(repository.bindProviderSubscription(bindingParams(), tx)).rejects.toMatchObject({
      name: 'SubscriptionBindingConflictError',
      paymentId: 'payment-id',
      reason: 'PROVIDER_SUBSCRIPTION_ALREADY_BOUND',
    });
  });

  it.each([
    new Error('database unavailable'),
    new Prisma.PrismaClientKnownRequestError('missing record', { code: 'P2025', clientVersion: '7.8.0' }),
  ])('propagates nested-write errors to the transaction owner: %s', async (error) => {
    const { repository, tx } = fixture();
    tx.autoRenewalOperation.update.mockRejectedValue(error);
    tx.subscription.create.mockRejectedValue(error);

    await expect(repository.bindProviderSubscription(bindingParams(), tx)).rejects.toBe(error);
    await expect(repository.confirmAutoRenewalCancellation('operation-id', tx)).rejects.toBe(error);
    const params = creationParams();
    params.autoRenewalTransfer = { operationId: 'operation-id', sourceSubscriptionId: 'old-subscription', sourceProviderSubscriptionId: 'sub_old' };
    params.action = 'SCHEDULED';
    await expect(repository.createWithPaymentApplication(params, tx)).rejects.toBe(error);
  });
});

function fixture() {
  const tx = {
    $executeRaw: vi.fn<(sql: TemplateStringsArray, key: string) => Promise<number>>().mockResolvedValue(1),
    subscription: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() },
    subscriptionPaymentApplication: { findUnique: vi.fn() },
    autoRenewalOperation: { update: vi.fn(), create: vi.fn() },
  };
  // Репозиторий получает Prisma client только через переданный tx.
  return { tx, repository: new PrismaSubscriptionsRepository() };
}

function bindingParams(): BindProviderSubscriptionRepositoryParams {
  return {
    operationId: 'operation-id',
    paymentId: 'payment-id',
    providerSubscriptionId: 'sub_new',
  };
}

function transferOperation(): AutoRenewalOperation {
  return {
    id: 'operation-id',
    userId: 42,
    type: AutoRenewalOperationType.TRANSFER,
    status: AutoRenewalOperationStatus.DISABLE_PENDING,
    paymentId: 'payment-id',
    subscriptionId: 'new-subscription',
    provider: PaymentProvider.STRIPE,
    providerSubscriptionId: null,
    sourceSubscriptionId: 'old-subscription',
    sourceProviderSubscriptionId: 'sub_old',
  };
}

function creationParams(): CreateSubscriptionRepositoryParams {
  return {
    paymentId: 'payment-id',
    userId: 42,
    planId: 7,
    startsAt: new Date('2026-11-01T00:00:00.000Z'),
    expiresAt: new Date('2026-12-01T00:00:00.000Z'),
    status: SubscriptionStatus.ACTIVE,
    provider: PaymentProvider.STRIPE,
    providerSubscriptionId: 'sub_initial',
    autoRenewalStatus: AutoRenewalStatus.ENABLED,
    autoRenewalTransfer: null,
    subscriptionId: 'new-subscription',
    action: 'CREATED',
  };
}
