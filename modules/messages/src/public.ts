/**
 * Public interface of the messages module: messages to customers about their jobs and to people
 * invited to join an organization (ADR 0028). The workers send them in reaction to events.
 */
export { sendJobMessage, sendInvitationEmail, listJobMessages, stillCurrent, type SendReport } from './app/send';
export { renderCustomerMessage, renderInvitation, windowText, type MessageFacts, type InvitationFacts, type Rendered } from './domain/templates';
export { TemporaryDeliveryError, type MessageChannels, type MessageLinks, type OutboundEmail, type OutboundSms, type Delivery } from './domain/channels';
