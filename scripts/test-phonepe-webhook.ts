/**
 * Regression tests for PhonePe webhook parsing and signature verification.
 *
 * History: the webhook handler unwrapped the callback body as `payload.data`,
 * but PhonePe Standard Checkout v2 sends `{ event, payload: { ... } }`. Every
 * real callback was therefore ignored, so a paid order stayed unfulfilled — no
 * ticket, no booking, no WhatsApp pass — whenever the customer's browser did not
 * return to the site. The signature check also only accepted one header/one key,
 * so genuine callbacks were rejected with 401.
 *
 * These tests pin the payload shapes and signing schemes the handler must keep
 * accepting, and that invalid input stays rejected (fail-closed).
 *
 * Run: tsx scripts/test-phonepe-webhook.ts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// CLIENT_SECRET is read at module load, so it must be set before the import.
process.env.PHONEPE_CLIENT_SECRET = 'legacy-client-secret';

const { parsePhonePeWebhook, verifyPhonePeWebhookRequest, isPhonePePaidState } = await import(
  '../src/lib/payment/phonepe'
);

const hmacHex = (secret: string, body: string) =>
  crypto.createHmac('sha256', secret).update(body).digest('hex');
const hmacBase64 = (secret: string, body: string) =>
  crypto.createHmac('sha256', secret).update(body).digest('base64');

// ---------------------------------------------------------------- parsing

// Documented PhonePe Standard Checkout v2 callback shape.
const v2Envelope = {
  event: 'checkout.order.completed',
  payload: {
    orderId: 'OMO2403282020198641071317',
    merchantId: 'merchant',
    merchantOrderId: 'm_1700000000000_a1b2c3d4',
    state: 'COMPLETED',
    amount: 149900,
    metaInfo: { udf1: 'ord_1700000000000_deadbeef' },
    paymentDetails: [
      { paymentMode: 'UPI_QR', transactionId: 'OM12334', state: 'COMPLETED' },
    ],
  },
};

const v2 = parsePhonePeWebhook(v2Envelope);
assert.equal(v2.merchantOrderId, 'm_1700000000000_a1b2c3d4', 'reads merchantOrderId from payload');
assert.equal(v2.state, 'COMPLETED', 'reads state from payload');
assert.equal(v2.amountMinor, 149900, 'reads amount from payload');
assert.equal(v2.transactionId, 'OM12334', 'prefers the payment transaction id');
assert.equal(isPhonePePaidState(v2.state), true, 'COMPLETED counts as paid');

// Older integrations send the order object at the top level.
const topLevel = parsePhonePeWebhook({
  merchantOrderId: 'm_legacy_1',
  state: 'COMPLETED',
  amount: 5000,
  transactionId: 'TX1',
});
assert.equal(topLevel.merchantOrderId, 'm_legacy_1', 'reads a top-level order object');
assert.equal(topLevel.amountMinor, 5000, 'reads a top-level amount');
assert.equal(topLevel.transactionId, 'TX1', 'reads a top-level transaction id');

// ...or wrap it in `data`.
const dataWrapped = parsePhonePeWebhook({
  data: { merchantOrderId: 'm_data_1', state: 'SUCCESS' },
});
assert.equal(dataWrapped.merchantOrderId, 'm_data_1', 'reads a data-wrapped order object');
assert.equal(dataWrapped.state, 'SUCCESS', 'reads a data-wrapped state');

// Event-only callbacks carry no `state`; the event type decides.
const eventOnly = parsePhonePeWebhook({
  event: 'checkout.order.completed',
  payload: { merchantOrderId: 'm_event_only' },
});
assert.equal(eventOnly.state, 'COMPLETED', 'infers COMPLETED from the event type');

// An event type that does not mean "paid" must never be treated as paid.
const pendingEvent = parsePhonePeWebhook({
  event: 'checkout.order.pending',
  payload: { merchantOrderId: 'm_pending' },
});
assert.equal(pendingEvent.state, '', 'does not invent a paid state from an unknown event');

// Explicit failure states stay failures.
const failed = parsePhonePeWebhook({
  event: 'checkout.order.failed',
  payload: { merchantOrderId: 'm_failed', state: 'FAILED', amount: 100 },
});
assert.equal(failed.state, 'FAILED', 'keeps an explicit FAILED state');
assert.equal(isPhonePePaidState(failed.state), false, 'FAILED is not paid');

// Merchant order id aliases used by other PhonePe integrations.
assert.equal(
  parsePhonePeWebhook({ payload: { originalMerchantOrderId: 'm_original', state: 'COMPLETED' } }).merchantOrderId,
  'm_original',
  'accepts originalMerchantOrderId'
);
assert.equal(
  parsePhonePeWebhook({ payload: { merchantTransactionId: 'm_txn', state: 'COMPLETED' } }).merchantOrderId,
  'm_txn',
  'accepts merchantTransactionId'
);

// Missing/invalid amount must not become NaN or 0-paise.
assert.equal(
  parsePhonePeWebhook({ payload: { merchantOrderId: 'm_no_amount', state: 'COMPLETED' } }).amountMinor,
  undefined,
  'omits amountMinor when the callback has no amount'
);
assert.equal(
  parsePhonePeWebhook({ payload: { merchantOrderId: 'm_zero', state: 'COMPLETED', amount: 0 } }).amountMinor,
  undefined,
  'ignores a zero amount'
);
assert.equal(
  parsePhonePeWebhook({ payload: { merchantOrderId: 'm_negative', state: 'COMPLETED', amount: -5 } }).amountMinor,
  undefined,
  'ignores a negative amount'
);

// Missing order reference must be an empty string, never undefined.
assert.equal(
  parsePhonePeWebhook({ event: 'checkout.order.completed' }).merchantOrderId,
  '',
  'missing merchantOrderId parses to an empty string'
);
assert.equal(parsePhonePeWebhook(null).merchantOrderId, '', 'handles an empty body');

// Paid-state helper covers every success spelling PhonePe uses.
for (const state of ['COMPLETED', 'SUCCESS', 'PAYMENT_SUCCESS', 'completed', 'Success']) {
  assert.equal(isPhonePePaidState(state), true, `isPhonePePaidState(${state})`);
}
for (const state of ['FAILED', 'PENDING', 'INITIALIZED', 'PAYMENT_INITIATED', '', null, undefined]) {
  assert.equal(isPhonePePaidState(state), false, `isPhonePePaidState(${String(state)})`);
}

// ---------------------------------------------------------------- signatures

process.env.PHONEPE_WEBHOOK_SECRET = 'checksum-secret';
process.env.PHONEPE_WEBHOOK_USERNAME = 'merchant_user';
process.env.PHONEPE_WEBHOOK_PASSWORD = 'merchant_pass';

const raw = JSON.stringify(v2Envelope);

// 1. Webhook checksum: HMAC-SHA256 of the raw body.
assert.equal(
  verifyPhonePeWebhookRequest(raw, { 'phonepe-checksum-signature': hmacHex('checksum-secret', raw) }).ok,
  true,
  'accepts the checksum HMAC as hex'
);
assert.equal(
  verifyPhonePeWebhookRequest(raw, { 'phonepe-checksum-signature': hmacBase64('checksum-secret', raw) }).ok,
  true,
  'accepts the checksum HMAC as base64'
);

// 2. Standard-checkout S2S callback: sha256(username:password).
const s2sAuth = crypto.createHash('sha256').update('merchant_user:merchant_pass').digest('hex');
assert.equal(
  verifyPhonePeWebhookRequest(raw, { authorization: s2sAuth }).ok,
  true,
  'accepts the S2S authorization hash'
);

// Header lookup is case-insensitive (Node lowercases, but proxies may not).
assert.equal(
  verifyPhonePeWebhookRequest(raw, { 'X-Verify': hmacHex('checksum-secret', raw) }).ok,
  true,
  'finds the signature header regardless of case'
);

// Surrounding whitespace in the header is tolerated.
assert.equal(
  verifyPhonePeWebhookRequest(raw, { authorization: `  ${s2sAuth}\n` }).ok,
  true,
  'trims whitespace around the signature'
);

// Fail-closed cases.
const missing = verifyPhonePeWebhookRequest(raw, {});
assert.equal(missing.ok, false, 'rejects a request with no signature');
assert.equal(missing.reason, 'missing-signature', 'reports the missing-signature reason');

assert.equal(
  verifyPhonePeWebhookRequest(raw.replace('149900', '1'), {
    'phonepe-checksum-signature': hmacHex('checksum-secret', raw),
  }).ok,
  false,
  'rejects a body that was tampered with after signing'
);
assert.equal(
  verifyPhonePeWebhookRequest(raw, { authorization: 'deadbeef' }).ok,
  false,
  'rejects a wrong signature'
);
assert.equal(
  verifyPhonePeWebhookRequest(raw, { 'phonepe-checksum-signature': hmacHex('wrong-secret', raw) }).ok,
  false,
  'rejects a signature made with the wrong key'
);
assert.equal(
  verifyPhonePeWebhookRequest(raw, { authorization: '' }).ok,
  false,
  'rejects an empty signature header'
);

// 3. Legacy scheme: HMAC with the OAuth client secret, used when no webhook
//    checksum secret is configured.
delete process.env.PHONEPE_WEBHOOK_SECRET;
assert.equal(
  verifyPhonePeWebhookRequest(raw, { 'x-verify': hmacHex('legacy-client-secret', raw) }).ok,
  true,
  'falls back to the client-secret HMAC'
);
assert.equal(
  verifyPhonePeWebhookRequest(raw, { 'x-verify': hmacHex('checksum-secret', raw) }).ok,
  false,
  'does not accept the removed checksum key'
);

console.log('PhonePe webhook parsing and signature checks passed');
