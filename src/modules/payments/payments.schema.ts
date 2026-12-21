import { z } from 'zod';

/** Validation for the payment module (SPEC.md §10, §15). */

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid identifier');

const moneyField = z
  .union([z.string().trim(), z.number()])
  .transform((value) => (typeof value === 'number' ? value.toFixed(2) : value))
  .pipe(z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter a valid amount, up to 2 decimals'));

const offlineMethods = ['CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'OTHER'] as const;

export const listPaymentsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['PENDING', 'PAID', 'PARTIALLY_PAID', 'FAILED', 'REFUNDED']).optional(),
  method: z.enum([...offlineMethods, 'RAZORPAY']).optional(),
  studentId: uuid.optional(),
  bookingId: uuid.optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  search: z.string().trim().max(120).optional(),
});

/**
 * Recording a payment against a booking or a membership.
 *
 * Exactly one target is required: money has to attach to something, otherwise the
 * dues report cannot tell what was settled (§10 "Booking/Membership Reference").
 */
export const recordPaymentSchema = z
  .object({
    amount: moneyField,
    method: z.enum(offlineMethods).default('CASH'),
    bookingId: uuid.optional(),
    membershipId: uuid.optional(),
    studentId: uuid.optional(),
    transactionNumber: z.string().trim().max(80).optional(),
    paidAt: z.coerce.date().optional(),
    remarks: z.string().trim().max(300).optional(),
    status: z.enum(['PAID', 'PENDING', 'PARTIALLY_PAID']).default('PAID'),
  })
  .refine((value) => Boolean(value.bookingId) !== Boolean(value.membershipId), {
    message: 'Record a payment against either a booking or a membership',
    path: ['bookingId'],
  })
  .refine((value) => Number.parseFloat(value.amount) > 0, {
    message: 'Enter an amount greater than zero',
    path: ['amount'],
  });

export const refundSchema = z
  .object({
    amount: moneyField.optional(),
    reason: z.string().trim().max(300).optional(),
  })
  .refine((value) => !value.amount || Number.parseFloat(value.amount) > 0, {
    message: 'Enter an amount greater than zero',
    path: ['amount'],
  });

export const razorpayOrderSchema = z
  .object({
    amount: moneyField,
    bookingId: uuid.optional(),
    membershipId: uuid.optional(),
    studentId: uuid,
  })
  .refine((value) => Boolean(value.bookingId) !== Boolean(value.membershipId), {
    message: 'Online payment needs a booking or membership to settle',
    path: ['bookingId'],
  });

export const razorpayVerifySchema = z.object({
  razorpayOrderId: z.string().trim().min(1).max(80),
  razorpayPaymentId: z.string().trim().min(1).max(80),
  razorpaySignature: z.string().trim().min(16).max(200),
});

export const paymentIdParams = z.object({ id: uuid });

export type ListPaymentsQuery = z.infer<typeof listPaymentsQuery>;
export type RecordPaymentInput = z.infer<typeof recordPaymentSchema>;
export type RefundInput = z.infer<typeof refundSchema>;
export type RazorpayOrderInput = z.infer<typeof razorpayOrderSchema>;
export type RazorpayVerifyInput = z.infer<typeof razorpayVerifySchema>;
