import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import { PaystackPaymentProvider } from './paystack-payment.provider';

const INDIE = 'PLN_indie';
const STARTUP = 'PLN_startup';

describe('PaystackPaymentProvider.findLiveSubscriptionCodes', () => {
  const http = { get: jest.fn(), post: jest.fn() };
  const config = {
    get: jest.fn(
      (key: string) =>
        ({
          PAYSTACK_SECRET_KEY: 'sk_test',
          PAYSTACK_INDIE_PLAN_ID: INDIE,
          PAYSTACK_STARTUP_PLAN_ID: STARTUP,
        })[key],
    ),
  };
  const provider = new PaystackPaymentProvider(
    config as unknown as ConfigService,
    http as unknown as HttpService,
  );

  afterEach(() => http.get.mockReset());

  it('should return only live NotifyKit subscriptions for the customer', async () => {
    http.get
      .mockReturnValueOnce(of({ data: { data: { id: 42 } } }))
      .mockReturnValueOnce(
        of({
          data: {
            data: [
              {
                subscription_code: 'SUB_a',
                status: 'active',
                plan: { plan_code: STARTUP },
              },
              {
                subscription_code: 'SUB_b',
                status: 'attention',
                plan: { plan_code: INDIE },
              },
              {
                subscription_code: 'SUB_c',
                status: 'non-renewing',
                plan: { plan_code: INDIE },
              },
              {
                subscription_code: 'SUB_d',
                status: 'cancelled',
                plan: { plan_code: INDIE },
              },
              {
                subscription_code: 'SUB_e',
                status: 'active',
                plan: { plan_code: 'PLN_other_product' },
              },
            ],
          },
        }),
      );

    const codes = await provider.findLiveSubscriptionCodes('CUS_abc');

    expect(codes).toEqual(['SUB_a', 'SUB_b']);
    expect(http.get).toHaveBeenNthCalledWith(
      1,
      'https://api.paystack.co/customer/CUS_abc',
      expect.anything(),
    );
    expect(http.get).toHaveBeenNthCalledWith(
      2,
      'https://api.paystack.co/subscription?customer=42&perPage=100',
      expect.anything(),
    );
  });

  it('should throw instead of returning an empty list when Paystack errors', async () => {
    http.get.mockReturnValueOnce(
      throwError(() => ({ response: { status: 503, data: {} } })),
    );

    await expect(provider.findLiveSubscriptionCodes('CUS_abc')).rejects.toThrow(
      'Failed to look up subscriptions with payment provider',
    );
  });

  it('should throw when the customer lookup returns no id', async () => {
    http.get.mockReturnValueOnce(of({ data: { data: {} } }));

    await expect(provider.findLiveSubscriptionCodes('CUS_abc')).rejects.toThrow(
      'Failed to look up subscriptions with payment provider',
    );
  });
});
