const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export const paystackCancelFailedAlertTemplate = (data: {
  customerId: string;
  customerEmail: string | null;
  subscriptionCode: string;
  attempts: number;
  error: string;
}): string => `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="margin: 0; padding: 24px; font-family: Arial, sans-serif; color: #333333;">
      <h2 style="margin: 0 0 16px;">Paystack subscription was not cancelled</h2>
      <p style="margin: 0 0 16px; line-height: 1.5;">
        A customer upgraded, but the replaced Paystack subscription could not be disabled after ${data.attempts} attempts. It may still be charging them.
      </p>
      <table cellpadding="6" cellspacing="0" border="0" style="border-collapse: collapse; font-size: 14px;">
        <tr><td><strong>Customer</strong></td><td>${escapeHtml(data.customerEmail ?? '-')}</td></tr>
        <tr><td><strong>Customer ID</strong></td><td>${escapeHtml(data.customerId)}</td></tr>
        <tr><td><strong>Subscription code</strong></td><td>${escapeHtml(data.subscriptionCode)}</td></tr>
        <tr><td><strong>Last error</strong></td><td>${escapeHtml(data.error)}</td></tr>
      </table>
      <p style="margin: 16px 0 0; line-height: 1.5;">
        Disable this subscription in the Paystack dashboard and refund any overlapping charge.
      </p>
    </body>
    </html>
`;
