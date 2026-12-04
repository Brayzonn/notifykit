export interface EmailOptions {
  to: string;
  subject: string;
  html: string;
  from?: string;
}

export interface OtpEmailData {
  email: string;
  otp: string;
  expiresInMinutes: number;
}

export interface WelcomeEmailData {
  email: string;
  name: string;
}

export interface ResetPasswordEmailData {
  email: string;
  resetToken: string;
  resetUrl: string;
}

export interface EmailChangeVerificationData {
  email: string;
  name: string;
  verifyLink: string;
}

export interface EmailChangeConfirmationData {
  email: string;
  name: string;
  newEmail: string;
  confirmLink: string;
  cancelLink: string;
}

export interface EmailChangeCancelledData {
  email: string;
  newEmail: string;
}

export interface EmailChangeSuccessData {
  email: string;
}

export interface PaymentFailedEmailData {
  email: string;
  name: string;
  plan: string;
  amount: number;
  retryDate: Date | null;
}

export interface PlanDowngradedEmailData {
  email: string;
  name: string;
  previousPlan: string;
  reason: 'SUBSCRIPTION_EXPIRED' | 'PAYMENT_FAILED';
  resetDate: Date;
}

export interface PaystackCancelFailedAlertData {
  to: string;
  customerId: string;
  customerEmail: string | null;
  subscriptionCode: string;
  attempts: number;
  error: string;
}

export interface DomainProviderAddedEmailData {
  email: string;
  name: string;
  domain: string;
  provider: string;
  dnsRecords: Array<{ type: string; host: string; value: string }>;
}
