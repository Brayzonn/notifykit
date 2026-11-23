import { QueueService } from './queue.service';
import { JOB_NAMES } from './queue.constants';

describe('QueueService payment tasks', () => {
  const paymentQueue = { add: jest.fn().mockResolvedValue({ id: 'job' }) };
  const service = new QueueService(
    {} as never,
    {} as never,
    {} as never,
    paymentQueue as never,
    {} as never,
    {} as never,
  );

  afterEach(() => jest.clearAllMocks());

  it('should schedule the link job with a custom id BullMQ accepts', async () => {
    await service.schedulePaystackSubscriptionLink({
      customerId: '6f1c2a9e-1b2c-4d3e-8f90-123456789abc',
      customerCode: 'CUS_abc',
      plan: 'INDIE',
    });

    const [name, , opts] = paymentQueue.add.mock.calls[0];
    expect(name).toBe(JOB_NAMES.LINK_PAYSTACK_SUBSCRIPTION);
    expect(opts.jobId).toBe('link-6f1c2a9e-1b2c-4d3e-8f90-123456789abc');
    expect(opts.jobId).not.toContain(':');
  });

  it('should schedule the cancel job with a custom id BullMQ accepts and retries', async () => {
    await service.schedulePaystackSubscriptionCancel({
      customerId: 'customer-123',
      subscriptionCode: 'SUB_old123',
    });

    const [name, data, opts] = paymentQueue.add.mock.calls[0];
    expect(name).toBe(JOB_NAMES.CANCEL_PAYSTACK_SUBSCRIPTION);
    expect(data).toEqual({
      customerId: 'customer-123',
      subscriptionCode: 'SUB_old123',
    });
    expect(opts.jobId).toBe('cancel-SUB_old123');
    expect(opts.jobId).not.toContain(':');
    expect(opts.attempts).toBe(5);
  });
});
