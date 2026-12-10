import { Injectable } from '@nestjs/common';
import type { PaymentsTransactionContext } from '../../../payments/application/ports/payments-unit-of-work.js';
import { BusinessAccessEvents } from '../ports/business-access-events.js';
import { SubscriptionsRepository } from '../ports/subscriptions.repository.js';

@Injectable()
export class RecordBusinessAccessService {
  constructor(
    private readonly subscriptionsRepository: SubscriptionsRepository,
    private readonly events: BusinessAccessEvents,
  ) {}

  /** Вызывать после изменений подписок, под lockByUserId и в той же транзакции. */
  async execute(userId: number, tx: PaymentsTransactionContext, now = new Date()): Promise<void> {
    const hasBusinessAccess = await this.subscriptionsRepository.hasBusinessAccessAt(userId, now, tx);
    await this.events.addSnapshot(userId, hasBusinessAccess, tx);
  }
}
