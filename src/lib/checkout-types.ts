import type { LineInput } from './order-policy';

export type PaymentAttemptStatusValue =
  | 'CREATING'
  | 'OPEN'
  | 'PAID'
  | 'EXPIRED'
  | 'FAILED'
  | 'CANCELLED';

export type CheckoutOrderItemRecord = {
  productId: string;
  variantId: string | null;
  quantity: number;
};

export type CheckoutOrderRecord = {
  id: string;
  orderNumber: string;
  userId: string;
  status: string;
  paymentStatus: string;
  currency: string;
  total: string;
  shippingAddress: unknown;
  paymentMethod: string;
  items: CheckoutOrderItemRecord[];
  needsReview: boolean;
  needsReviewReason: string | null;
};

export type CheckoutAttemptRecord = {
  id: string;
  orderId: string;
  userId: string;
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  status: PaymentAttemptStatusValue;
  stripeSessionId: string | null;
  stripeSessionUrl: string | null;
  expiresAt: Date | null;
  failureCode: string | null;
  lastError: string | null;
  needsReview: boolean;
  needsReviewReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  order: CheckoutOrderRecord;
};

export type CreateCheckoutAttemptInput = {
  userId: string;
  idempotencyKey: string;
  cartFingerprint: string;
  items: LineInput[];
  shippingAddress: Record<string, unknown>;
  paymentMethod: string;
  plannedExpiresAt: Date;
};

export type StripeCheckoutSession = {
  id: string;
  url: string | null;
  status: string | null;
  payment_status: string | null;
  expires_at: number | null;
  amount_total: number | null;
  currency: string | null;
  metadata: Record<string, string> | null;
  client_reference_id: string | null;
  payment_intent?: string | null;
  livemode?: boolean | null;
};

export interface StripeCheckoutAdapter {
  createSession(
    params: Record<string, unknown>,
    options: { idempotencyKey: string }
  ): Promise<StripeCheckoutSession>;
  retrieveSession(sessionId: string): Promise<StripeCheckoutSession>;
  findSessionsForAttempt(input: {
    attemptId: string;
    orderNumber: string;
    createdAt: Date;
    now: Date;
  }): Promise<StripeCheckoutSession[]>;
}

export type AtomicReleaseResult = {
  released: boolean;
  attemptUpdated: boolean;
};

export interface CheckoutRepository {
  findAttemptByKey(
    userId: string,
    idempotencyKey: string
  ): Promise<CheckoutAttemptRecord | null>;
  findAttemptById(attemptId: string): Promise<CheckoutAttemptRecord | null>;
  findActiveAttemptByCart(
    userId: string,
    cartFingerprint: string
  ): Promise<CheckoutAttemptRecord | null>;
  createAttemptWithOrder(
    input: CreateCheckoutAttemptInput
  ): Promise<CheckoutAttemptRecord>;
  promoteAttemptToOpen(
    attemptId: string,
    session: { id: string; url: string; expiresAt: Date | null }
  ): Promise<boolean>;
  recordAttemptError(
    attemptId: string,
    data: {
      lastError: string;
      needsReview?: boolean;
      needsReviewReason?: string | null;
    }
  ): Promise<void>;
  failAttemptAndReleaseOrder(
    attemptId: string,
    orderNumber: string,
    data: { failureCode: string; lastError: string }
  ): Promise<AtomicReleaseResult>;
  expireAttemptAndReleaseOrder(
    attemptId: string,
    orderNumber: string,
    expectedSessionId: string
  ): Promise<AtomicReleaseResult>;
  flagOrderNeedsReview(orderId: string, reason: string): Promise<void>;
}

export class IdempotencyKeyConflictError extends Error {
  code = 'P2002';

  constructor() {
    super('PaymentAttempt idempotency key already exists');
    this.name = 'IdempotencyKeyConflictError';
  }
}

export class ActiveCheckoutConflictError extends Error {
  code = 'P2002';

  constructor() {
    super('An active checkout already exists for this cart');
    this.name = 'ActiveCheckoutConflictError';
  }
}

export class CheckoutRequestError extends Error {
  constructor(
    message: string,
    public statusCode: number = 400,
    public code: string = 'BAD_REQUEST'
  ) {
    super(message);
    this.name = 'CheckoutRequestError';
  }
}

export type CheckoutLogger = {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
};

export type CheckoutResult =
  | {
      state: 'open';
      statusCode: 200;
      url: string;
      orderNumber: string;
      attemptId: string;
      reused: boolean;
    }
  | {
      state: 'paid';
      statusCode: 200;
      orderNumber: string;
      attemptId: string;
    }
  | {
      state: 'processing';
      statusCode: 202;
      orderNumber: string;
      attemptId: string;
      message: string;
    }
  | {
      state: 'creating';
      statusCode: 202 | 503;
      orderNumber: string;
      attemptId: string;
      retryable: boolean;
      code: string;
      message: string;
    }
  | {
      state: 'review';
      statusCode: 409;
      orderNumber: string;
      attemptId: string;
      code: 'needs_review';
      message: string;
      reason?: string;
    }
  | {
      state: 'terminal';
      statusCode: 409;
      orderNumber: string;
      attemptId: string;
      status: 'FAILED' | 'EXPIRED' | 'CANCELLED';
      code: string;
      message: string;
    }
  | {
      state: 'failed';
      statusCode: number;
      code: string;
      message: string;
      attemptId?: string;
      orderNumber?: string;
      retryable?: boolean;
    };

export type CheckoutInput = {
  userId: string;
  idempotencyKey: string;
  items: Array<{
    productId?: unknown;
    variantId?: unknown;
    quantity?: unknown;
  }>;
  shippingAddress: unknown;
  paymentMethod?: string;
};
