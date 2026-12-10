import { describe, expect, it, vi } from 'vitest';
import type { BusinessAccessEvents } from '../ports/business-access-events.js';
import type { SubscriptionsRepository } from '../ports/subscriptions.repository.js';
import { RecordBusinessAccessService } from './record-business-access.service.js';

const now = new Date('2026-11-03T12:00:00.000Z');

describe('RecordBusinessAccessService', () => {
  it.each([true, false])('records access %s in the same transaction', async (hasAccess) => {
    const { service, repository, events, tx } = fixture();
    repository.hasBusinessAccessAt.mockResolvedValue(hasAccess);

    await service.execute(42, tx, now);

    expect(repository.hasBusinessAccessAt).toHaveBeenCalledExactlyOnceWith(42, now, tx);
    expect(events.addSnapshot).toHaveBeenCalledExactlyOnceWith(42, hasAccess, tx);
  });

  it('propagates outbox failures to the owning transaction', async () => {
    const { service, events, tx } = fixture();
    const failure = new Error('outbox unavailable');
    events.addSnapshot.mockRejectedValue(failure);
    await expect(service.execute(42, tx, now)).rejects.toBe(failure);
  });
});

function fixture() {
  const repository = {
    hasBusinessAccessAt: vi.fn<SubscriptionsRepository['hasBusinessAccessAt']>().mockResolvedValue(false),
  };
  const events = { addSnapshot: vi.fn<BusinessAccessEvents['addSnapshot']>().mockResolvedValue() };
  return {
    repository,
    events,
    tx: {},
    service: new RecordBusinessAccessService(repository as unknown as SubscriptionsRepository, events),
  };
}
