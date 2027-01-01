import { billingSavedCards } from '@crimfig/database/schema';

type SavedCard = typeof billingSavedCards.$inferSelect;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** A card works until the end of its expiry month, in the last time zone to reach it. */
export function cardExpired(card: Pick<SavedCard, 'expMonth' | 'expYear'>, now = Date.now()) {
  const month = Number(card.expMonth), year = Number(card.expYear);
  return !Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || Date.UTC(year, month, 1, 12) <= now;
}
/** Paystack only charges a saved card together with the email it was saved with. */
export const cardChargeable = (card: SavedCard | undefined): card is SavedCard & { billingEmail: string } =>
  !!card && card.provider === 'paystack' && /^AUTH_/.test(card.providerToken) && !!card.billingEmail?.trim();

/** Only Paystack's own hosted page. Anything else is refused. */
export function paystackPage(value: unknown): string {
  const url = new URL(String(value));
  if (url.origin !== 'https://checkout.paystack.com' || url.username || url.password || url.hash) throw new Error('Invalid checkout address');
  return url.href;
}
/** Plain words for the customer. The bank's own text is not shown or saved. */
export function declineMessage(gatewayResponse?: unknown) {
  return typeof gatewayResponse === 'string' && /insufficient|not sufficient/i.test(gatewayResponse)
    ? 'Your bank said there is not enough money on this card. Nothing was added to your wallet.'
    : 'Your bank did not accept this payment. Nothing was added to your wallet.';
}
/** Charged directly and not sent to a bank page, so a failed result is final. On a Paystack page the customer can try again. */
export const directCharge = (metadata: any) => isUuid(metadata?.initialization?.savedCardId) && metadata.initialization.state === 'started';
