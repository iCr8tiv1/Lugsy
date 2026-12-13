import { z } from 'zod';
import { CurrencyCode } from './money';

/** The envelope every LUGSY event travels in. Payload schemas are per event type and version. */
export const EventEnvelope = z.object({
  id: z.string().uuid(),
  type: z.string().regex(/^[a-z]+\.[a-z_]+$/), // module.thing_happened
  version: z.number().int().positive(),
  orgId: z.string().uuid(),
  aggregate: z.object({ type: z.string(), id: z.string().uuid() }),
  actor: z.object({ kind: z.enum(['user', 'system', 'ai', 'integration']), id: z.string().uuid().optional() }),
  correlationId: z.string().uuid().optional(),
  occurredAt: z.string().datetime(),
  payload: z.record(z.string(), z.unknown()),
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;

export const JobStatus = z.enum([
  'draft', 'booked', 'tires_ordered', 'tires_received', 'assigned', 'en_route', 'on_site',
  'installed', 'paid', 'closed', 'on_hold', 'rescheduled', 'cancelled', 'failed',
]);
export type JobStatus = z.infer<typeof JobStatus>;

/** job.status_changed, version 1. `from` is present on events written since migration 0011. */
export const JobStatusChangedV1 = z.object({
  from: JobStatus.optional(),
  to: JobStatus,
  version: z.number().int().positive(),
  reason: z.object({ code: z.string() }).partial().optional(),
});
export type JobStatusChangedV1 = z.infer<typeof JobStatusChangedV1>;

/**
 * Event payloads carry ids, counts and coarse facts, never personal details. The event log is
 * append-only and cannot be edited, so a name, email, phone, VIN, plate or exact address written
 * there could never be erased on request. Consumers look those up through the owning module.
 */
const uuid = z.string().uuid();

/** customer.created, version 1 */
export const CustomerCreatedV1 = z.object({ customerId: uuid, hasEmail: z.boolean(), hasPhone: z.boolean(), marketingOk: z.boolean(), textsOk: z.boolean().optional() });
/** customer.updated, version 1: which fields changed, not their values */
export const CustomerUpdatedV1 = z.object({
  customerId: uuid,
  version: z.number().int().positive(),
  changed: z.array(z.enum(['name', 'email', 'phone', 'marketingOk', 'textsOk'])).min(1),
});
/** vehicle.added, version 1 */
export const VehicleAddedV1 = z.object({
  customerId: uuid,
  vehicleId: uuid,
  year: z.number().int().nullable(),
  make: z.string().nullable(),
  model: z.string().nullable(),
  hasTireSize: z.boolean(),
});
/** location.added, version 1: H3 resolution 7 (about 5 km²) for demand maps, not the exact spot */
export const LocationAddedV1 = z.object({ customerId: uuid.nullable(), locationId: uuid, h3r7: z.string() });

const VEHICLE_FIELDS = ['year', 'make', 'model', 'trim', 'vin', 'plate', 'plateRegion', 'frontTireSize', 'rearTireSize'] as const;
/** vehicle.updated, version 1 */
export const VehicleUpdatedV1 = z.object({ customerId: uuid, vehicleId: uuid, version: z.number().int().positive(), changed: z.array(z.enum(VEHICLE_FIELDS)).min(1) });
/** vehicle.removed, version 1 */
export const VehicleRemovedV1 = z.object({ customerId: uuid, vehicleId: uuid });
/** location.updated, version 1. h3r7 is present when the location moved. */
export const LocationUpdatedV1 = z.object({
  customerId: uuid.nullable(),
  locationId: uuid,
  version: z.number().int().positive(),
  changed: z.array(z.enum(['label', 'siteNotes', 'place'])).min(1),
  h3r7: z.string().optional(),
});
/** location.removed, version 1 */
export const LocationRemovedV1 = z.object({ customerId: uuid.nullable(), locationId: uuid });
/** customer.erased, version 1: personal details were removed on request; counts say what was scrubbed */
export const CustomerErasedV1 = z.object({ customerId: uuid, vehicles: z.number().int().min(0), locations: z.number().int().min(0) });

/** pricing.draft_saved, version 1 */
export const PricingDraftSavedV1 = z.object({ ruleSetId: uuid, number: z.number().int().positive(), version: z.number().int().positive() });
/** pricing.published, version 1 */
export const PricingPublishedV1 = z.object({ ruleSetId: uuid, number: z.number().int().positive(), retiredRuleSetId: uuid.nullable() });
/** quote.created, version 1: money and ids only */
export const QuoteCreatedV1 = z.object({
  quoteId: uuid,
  customerId: uuid,
  vehicleId: uuid.nullable(),
  ruleSetId: uuid,
  engineVersion: z.string(),
  currency: CurrencyCode,
  totalCents: z.number().int(),
  tireCount: z.number().int().positive(),
});
/** quote.accepted / quote.voided, version 1 */
export const QuoteDecidedV1 = z.object({ quoteId: uuid, customerId: uuid, version: z.number().int().positive() });

/** job.created, version 1 */
export const JobCreatedV1 = z.object({
  jobId: uuid,
  quoteId: uuid,
  customerId: uuid,
  windowStart: z.string().datetime(),
  windowEnd: z.string().datetime(),
  currency: CurrencyCode,
  totalCents: z.number().int(),
});
/** job.assigned, version 1 */
export const JobAssignedV1 = z.object({
  jobId: uuid,
  userId: uuid,
  previousUserId: uuid.nullable(),
  /** The van of the shift that covers the job, when known. */
  vanId: uuid.nullable().optional(),
  version: z.number().int().positive(),
});
/** job.rescheduled, version 1 */
export const JobRescheduledV1 = z.object({ jobId: uuid, windowStart: z.string().datetime(), windowEnd: z.string().datetime(), version: z.number().int().positive() });

/** van.created / van.updated, version 1 */
export const VanChangedV1 = z.object({ vanId: uuid, status: z.enum(['active', 'maintenance', 'retired']), version: z.number().int().positive() });
/** shift.created, version 1: when and who, no location */
export const ShiftCreatedV1 = z.object({ shiftId: uuid, userId: uuid, vanId: uuid.nullable(), start: z.string().datetime(), end: z.string().datetime() });
/** shift.updated, version 1 */
export const ShiftUpdatedV1 = z.object({
  shiftId: uuid,
  userId: uuid,
  vanId: uuid.nullable(),
  start: z.string().datetime(),
  end: z.string().datetime(),
  version: z.number().int().positive(),
});
/** shift.cancelled / shift.clocked_in / shift.clocked_out, version 1 */
export const ShiftChangedV1 = z.object({ shiftId: uuid, userId: uuid, version: z.number().int().positive() });

/** dispatch.plan_built, version 1 */
export const DispatchPlanBuiltV1 = z.object({ planId: uuid, serviceDate: z.iso.date(), number: z.number().int(), trigger: z.enum(['manual', 'scheduled']), routes: z.number().int(), stops: z.number().int(), unplaced: z.number().int(), assigned: z.number().int() });
/** dispatch.settings_updated, version 1 */
export const DispatchSettingsUpdatedV1 = z.object({ autoPlan: z.boolean(), autoAssign: z.boolean(), version: z.number().int() });

/** supply.account_added, version 1 */
export const SupplyAccountAddedV1 = z.object({ accountId: uuid, distributorKey: z.string(), isDefault: z.boolean() });
/** supply.location_added, version 1 */
export const SupplyLocationAddedV1 = z.object({ locationId: uuid, kind: z.string(), isDefaultHub: z.boolean() });
/** supply.order_placed, version 1 */
export const SupplyOrderPlacedV1 = z.object({ orderId: uuid, jobId: uuid.nullable(), distributorKey: z.string(), status: z.string(), confirmBy: z.iso.datetime().nullable(), receiveBy: z.iso.datetime().nullable() });
/** supply.order_confirmed, version 1 */
export const SupplyOrderConfirmedV1 = z.object({ orderId: uuid, jobId: uuid.nullable(), promisedAt: z.iso.datetime().nullable(), totalCents: z.number().int() });
/** supply.order_late, version 1: a deadline passed (stage says which). */
export const SupplyOrderLateV1 = z.object({ orderId: uuid, jobId: uuid.nullable(), stage: z.enum(['confirm', 'receive']) });
/** supply.order_received, version 1 */
export const SupplyOrderReceivedV1 = z.object({ orderId: uuid, jobId: uuid.nullable(), complete: z.boolean() });
/** supply.order_cancelled, version 1 */
export const SupplyOrderCancelledV1 = z.object({ orderId: uuid, jobId: uuid.nullable(), reason: z.string() });
/** job.exception_opened and job.exception_resolved, version 1 */
export const JobExceptionChangedV1 = z.object({ exceptionId: uuid, jobId: uuid, code: z.string(), status: z.string() });

/** organization.created, version 1 */
export const OrganizationCreatedV1 = z.object({ orgId: uuid, kind: z.string(), planKey: z.string() });
/** organization.updated, version 1: which settings changed, not their values. */
export const OrganizationUpdatedV1 = z.object({ orgId: uuid, changed: z.array(z.enum(['name', 'time_zone'])) });
/** member.invited, version 1. The address stays in the invitation record, out of the log. */
export const MemberInvitedV1 = z.object({ invitationId: uuid, roleKeys: z.array(z.string()) });
/** member.joined, version 1 */
export const MemberJoinedV1 = z.object({ userId: uuid, roleKeys: z.array(z.string()), invitationId: uuid });
/** member.updated, version 1 */
export const MemberUpdatedV1 = z.object({ userId: uuid, roleKeys: z.array(z.string()), status: z.string(), version: z.number().int() });
/** invitation.revoked and invitation.declined, version 1 */
export const InvitationClosedV1 = z.object({ invitationId: uuid });

/** tire.offer_created and tire.offer_updated, version 1 */
export const TireOfferChangedV1 = z.object({ offerId: uuid, unitPriceCents: z.number().int(), active: z.boolean() });
/** booking.page_updated, version 1 */
export const BookingPageUpdatedV1 = z.object({ slug: z.string(), enabled: z.boolean() });
/** booking.requested, version 1: a window is held while the customer saves a card. No contact details. */
export const OnlineBookingRequestedV1 = z.object({ bookingId: uuid, windowStart: z.iso.datetime(), windowEnd: z.iso.datetime(), totalCents: z.number().int(), currency: CurrencyCode });
/** booking.confirmed, version 1 */
export const OnlineBookingConfirmedV1 = z.object({ bookingId: uuid, jobId: uuid, customerId: uuid });
/** booking.failed, version 1: the card was saved too late, the window filled, or prices changed. */
export const OnlineBookingFailedV1 = z.object({ bookingId: uuid, failureCode: z.string() });
/** card.saved, version 1 */
export const CardSavedV1 = z.object({ cardSetupId: uuid, bookingId: uuid });

/** payment.created, version 1 */
export const PaymentCreatedV1 = z.object({ paymentId: uuid, jobId: uuid, amountCents: z.number().int(), currency: CurrencyCode });
/** payment.captured, version 1 */
export const PaymentCapturedV1 = z.object({ paymentId: uuid, jobId: uuid, amountCents: z.number().int(), currency: CurrencyCode, ledgerTxnId: uuid });
/** payment.failed, version 1 */
export const PaymentFailedV1 = z.object({ paymentId: uuid, jobId: uuid, failureCode: z.string().nullable() });
/** refund.requested, version 1 */
export const RefundRequestedV1 = z.object({ refundId: uuid, paymentId: uuid, jobId: uuid, amountCents: z.number().int(), currency: CurrencyCode });
/** refund.succeeded, version 1 */
export const RefundSucceededV1 = z.object({ refundId: uuid, paymentId: uuid, jobId: uuid, amountCents: z.number().int(), ledgerTxnId: uuid });
/** refund.failed, version 1 */
export const RefundFailedV1 = z.object({ refundId: uuid, paymentId: uuid, jobId: uuid, failureCode: z.string().nullable() });
/** payment.account_connected, version 1 */
export const PaymentAccountConnectedV1 = z.object({ provider: z.string(), chargesEnabled: z.boolean() });

/** job.step_recorded, version 1: a checklist step was recorded (values stay in the jobs module). */
export const JobStepRecordedV1 = z.object({ jobId: uuid, stepKey: z.string(), kind: z.enum(['confirm', 'measure', 'photo', 'signature']), version: z.number().int().positive() });
/** job.media_added, version 1: a photo or signature finished uploading to private storage. */
export const JobMediaAddedV1 = z.object({ jobId: uuid, mediaId: uuid, kind: z.string() });
/** job.media_erased, version 1: a customer's job photos and signatures were deleted on request. */
export const JobMediaErasedV1 = z.object({ jobId: uuid, count: z.number().int().min(0) });
/** supply.stock_loaded, version 1: tires moved between two of the organization's locations. */
export const SupplyStockLoadedV1 = z.object({ fromLocationId: uuid, toLocationId: uuid, units: z.number().int().positive(), lines: z.number().int().positive() });
/** supply.stock_installed, version 1: a job's tires left the van's stock when the job was installed. */
export const SupplyStockInstalledV1 = z.object({ jobId: uuid, fromLocationId: uuid, units: z.number().int().positive() });

/** job.tracking_link_created, version 1: the customer's link to follow the job exists (the token stays in the jobs module). */
export const JobTrackingLinkCreatedV1 = z.object({ jobId: uuid });
/** message.sent and message.not_sent, version 1: what kind of message went out on which channel. No recipient, no words. */
export const MessageRecordedV1 = z.object({
  messageId: uuid,
  kind: z.string(),
  channel: z.enum(['email', 'sms']),
  status: z.enum(['sent', 'failed', 'skipped']),
  jobId: uuid.nullable(),
  reason: z.string().nullable(),
});

/** suggestion.created, .updated, .accepted, .rejected and .expired, version 1: Intelligence v0 (ADR 0029). Ids only. */
export const SuggestionChangedV1 = z.object({
  suggestionId: uuid,
  kind: z.string(),
  subjectType: z.string(),
  subjectId: uuid,
  status: z.enum(['proposed', 'accepted', 'rejected', 'expired']),
});

/** Every event type, its current version and payload schema. core.emit validates against this. */
export const EVENTS = {
  'customer.created': { version: 1, payload: CustomerCreatedV1 },
  'customer.updated': { version: 1, payload: CustomerUpdatedV1 },
  'vehicle.added': { version: 1, payload: VehicleAddedV1 },
  'customer.erased': { version: 1, payload: CustomerErasedV1 },
  'vehicle.updated': { version: 1, payload: VehicleUpdatedV1 },
  'vehicle.removed': { version: 1, payload: VehicleRemovedV1 },
  'location.added': { version: 1, payload: LocationAddedV1 },
  'location.updated': { version: 1, payload: LocationUpdatedV1 },
  'location.removed': { version: 1, payload: LocationRemovedV1 },
  'pricing.draft_saved': { version: 1, payload: PricingDraftSavedV1 },
  'pricing.published': { version: 1, payload: PricingPublishedV1 },
  'quote.created': { version: 1, payload: QuoteCreatedV1 },
  'quote.accepted': { version: 1, payload: QuoteDecidedV1 },
  'quote.voided': { version: 1, payload: QuoteDecidedV1 },
  'job.created': { version: 1, payload: JobCreatedV1 },
  'job.assigned': { version: 1, payload: JobAssignedV1 },
  'job.rescheduled': { version: 1, payload: JobRescheduledV1 },
  'job.status_changed': { version: 1, payload: JobStatusChangedV1 },
  'dispatch.plan_built': { version: 1, payload: DispatchPlanBuiltV1 },
  'dispatch.settings_updated': { version: 1, payload: DispatchSettingsUpdatedV1 },
  'supply.account_added': { version: 1, payload: SupplyAccountAddedV1 },
  'supply.location_added': { version: 1, payload: SupplyLocationAddedV1 },
  'supply.order_placed': { version: 1, payload: SupplyOrderPlacedV1 },
  'supply.order_confirmed': { version: 1, payload: SupplyOrderConfirmedV1 },
  'supply.order_late': { version: 1, payload: SupplyOrderLateV1 },
  'supply.order_received': { version: 1, payload: SupplyOrderReceivedV1 },
  'supply.order_cancelled': { version: 1, payload: SupplyOrderCancelledV1 },
  'job.exception_opened': { version: 1, payload: JobExceptionChangedV1 },
  'job.exception_resolved': { version: 1, payload: JobExceptionChangedV1 },
  'organization.created': { version: 1, payload: OrganizationCreatedV1 },
  'organization.updated': { version: 1, payload: OrganizationUpdatedV1 },
  'member.invited': { version: 1, payload: MemberInvitedV1 },
  'member.joined': { version: 1, payload: MemberJoinedV1 },
  'member.updated': { version: 1, payload: MemberUpdatedV1 },
  'invitation.revoked': { version: 1, payload: InvitationClosedV1 },
  'invitation.declined': { version: 1, payload: InvitationClosedV1 },
  'tire.offer_created': { version: 1, payload: TireOfferChangedV1 },
  'tire.offer_updated': { version: 1, payload: TireOfferChangedV1 },
  'booking.page_updated': { version: 1, payload: BookingPageUpdatedV1 },
  'booking.requested': { version: 1, payload: OnlineBookingRequestedV1 },
  'booking.confirmed': { version: 1, payload: OnlineBookingConfirmedV1 },
  'booking.failed': { version: 1, payload: OnlineBookingFailedV1 },
  'card.saved': { version: 1, payload: CardSavedV1 },
  'payment.created': { version: 1, payload: PaymentCreatedV1 },
  'payment.captured': { version: 1, payload: PaymentCapturedV1 },
  'payment.failed': { version: 1, payload: PaymentFailedV1 },
  'payment.account_connected': { version: 1, payload: PaymentAccountConnectedV1 },
  'refund.requested': { version: 1, payload: RefundRequestedV1 },
  'refund.succeeded': { version: 1, payload: RefundSucceededV1 },
  'refund.failed': { version: 1, payload: RefundFailedV1 },
  'van.created': { version: 1, payload: VanChangedV1 },
  'van.updated': { version: 1, payload: VanChangedV1 },
  'shift.created': { version: 1, payload: ShiftCreatedV1 },
  'shift.updated': { version: 1, payload: ShiftUpdatedV1 },
  'shift.cancelled': { version: 1, payload: ShiftChangedV1 },
  'shift.clocked_in': { version: 1, payload: ShiftChangedV1 },
  'shift.clocked_out': { version: 1, payload: ShiftChangedV1 },
  'job.step_recorded': { version: 1, payload: JobStepRecordedV1 },
  'job.media_added': { version: 1, payload: JobMediaAddedV1 },
  'job.media_erased': { version: 1, payload: JobMediaErasedV1 },
  'supply.stock_loaded': { version: 1, payload: SupplyStockLoadedV1 },
  'supply.stock_installed': { version: 1, payload: SupplyStockInstalledV1 },
  'job.tracking_link_created': { version: 1, payload: JobTrackingLinkCreatedV1 },
  'message.sent': { version: 1, payload: MessageRecordedV1 },
  'suggestion.created': { version: 1, payload: SuggestionChangedV1 },
  'suggestion.updated': { version: 1, payload: SuggestionChangedV1 },
  'suggestion.accepted': { version: 1, payload: SuggestionChangedV1 },
  'suggestion.rejected': { version: 1, payload: SuggestionChangedV1 },
  'suggestion.expired': { version: 1, payload: SuggestionChangedV1 },
  'message.not_sent': { version: 1, payload: MessageRecordedV1 },
} as const;
export type EventType = keyof typeof EVENTS;
export type EventPayload<T extends EventType> = z.input<(typeof EVENTS)[T]['payload']>;
