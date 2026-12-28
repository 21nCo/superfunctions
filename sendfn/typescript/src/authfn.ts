import type { AuthFnDeliveryRequest } from 'authfn';
import type { DeliveryProvider, DeliveryResult } from '@superfunctions/delivery';
import {
  createSendFnDeliveryProvider,
  type SendFnDeliveryProviderOptions,
  type SendFnEmailClient
} from './delivery';

export type AuthFnOtpDeliveryOptions = Pick<
  SendFnDeliveryProviderOptions<AuthFnDeliveryRequest>,
  'render' | 'acceptPending'
>;

/**
 * Deliver AuthFn one-time codes through a SendFn client.
 *
 * `render` receives the AuthFn request, including its `purpose` and `code`.
 * Fields it leaves out keep the values AuthFn supplied.
 *
 * AuthFn fails the request with `AUTHFN_DELIVERY_FAILED` when a message is not
 * sent. A `failed` transaction is never sent. A `pending` one counts as sent
 * only with `acceptPending: true`.
 */
export function createAuthFnOtpDelivery(
  send: SendFnEmailClient,
  options: AuthFnOtpDeliveryOptions = {}
): DeliveryProvider<AuthFnDeliveryRequest, DeliveryResult> {
  return createSendFnDeliveryProvider<AuthFnDeliveryRequest>(send, options);
}
