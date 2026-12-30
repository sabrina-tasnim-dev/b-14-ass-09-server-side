// Webhook security and idempotency for POST /api/payments/webhook.
// Signatures are produced and verified with Stripe's own (offline) helpers;
// no network call to Stripe is made and no real payment is taken.
import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createFakeDb, createFakeStripe, startPaymentServer } from "./helpers/harness.js";

const WEBHOOK_SECRET = "whsec_test_fixture_secret";
const CUSTOMER = { email: "alice@example.com", name: "Alice" };

function seedBooking(overrides = {}) {
  return {
    _id: new ObjectId(),
    serviceTitle: "AC Repair",
    customerName: CUSTOMER.name,
    customerEmail: CUSTOMER.email,
    status: "completed",
    finalAmount: 125.5,
    paymentStatus: "unpaid",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function completedEvent(booking, overrides = {}) {
  return {
    id: "evt_test_completed_1",
    object: "event",
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: "cs_test_paid_1",
        object: "checkout.session",
        mode: "payment",
        payment_intent: "pi_test_1",
        amount_total: 12550,
        currency: "usd",
        customer_email: CUSTOMER.email,
        metadata: { bookingId: String(booking._id) },
        ...overrides,
      },
    },
  };
}

// Fake checkout API + real Stripe signature helpers, with every
// constructEvent call captured so the raw-body guarantee can be asserted.
function instrumentedStripe() {
  const fake = createFakeStripe();
  const captured = [];

  return {
    captured,
    stripe: {
      checkout: fake.checkout,
      webhooks: {
        constructEvent(payload, header, secret) {
          captured.push({ payload, header, secret });
          return fake.webhooks.constructEvent(payload, header, secret);
        },
        generateTestHeaderString:
          fake.webhooks.generateTestHeaderString.bind(fake.webhooks),
      },
    },
  };
}

async function setup({ bookings = [] } = {}) {
  const db = createFakeDb({ bookings });
  const { stripe, captured } = instrumentedStripe();

  const server = await startPaymentServer({
    db,
    stripe,
    webhookSecret: WEBHOOK_SECRET,
  });

  return { db, server, captured, stripe };
}

function sign(payload, stripe) {
  return stripe.webhooks.generateTestHeaderString({
    payload: JSON.stringify(payload),
    secret: WEBHOOK_SECRET,
  });
}

test("a valid signed checkout.session.completed marks the booking paid", async (t) => {
  const booking = seedBooking();
  const { db, server, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const payload = completedEvent(booking);
  const res = await server.postWebhook(payload, sign(payload, stripe));

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { received: true });

  const payment = await db
    .collection("payments")
    .findOne({ checkoutSessionId: "cs_test_paid_1" });
  assert.ok(payment, "payment document stored");
  assert.equal(payment.status, "succeeded");
  assert.equal(payment.amount, 125.5);
  assert.equal(payment.currency, "usd");
  assert.equal(payment.stripePaymentIntentId, "pi_test_1");
  assert.equal(String(payment.bookingId), String(booking._id));

  const updated = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(updated.paymentStatus, "paid");
});

test("constructEvent receives the untouched raw request body", async (t) => {
  const booking = seedBooking();
  const { server, stripe, captured } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const raw = JSON.stringify(completedEvent(booking));
  const signature = stripe.webhooks.generateTestHeaderString({
    payload: raw,
    secret: WEBHOOK_SECRET,
  });

  const res = await server.postWebhook(raw, signature);

  assert.equal(res.status, 200);
  assert.equal(captured.length, 1);
  assert.ok(Buffer.isBuffer(captured[0].payload), "body must be a Buffer");
  assert.equal(captured[0].payload.toString("utf8"), raw);
  assert.equal(captured[0].secret, WEBHOOK_SECRET);
});

test("a forged signature is rejected and nothing is written", async (t) => {
  const booking = seedBooking();
  const { db, server, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const payload = completedEvent(booking);
  const signature = stripe.webhooks.generateTestHeaderString({
    payload: JSON.stringify(payload),
    secret: "whsec_wrong_secret",
  });

  const res = await server.postWebhook(payload, signature);

  assert.equal(res.status, 400);
  assert.equal(await db.collection("payments").countDocuments(), 0);

  const updated = await db.collection("bookings").findOne({ _id: booking._id });
  assert.equal(updated.paymentStatus, "unpaid");
});

test("a missing Stripe-Signature header is rejected", async (t) => {
  const booking = seedBooking();
  const { db, server } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await server.postWebhook(completedEvent(booking), undefined);

  assert.equal(res.status, 400);
  assert.equal(await db.collection("payments").countDocuments(), 0);
});

test("replayed delivery does not duplicate the payment record", async (t) => {
  const booking = seedBooking();
  const { db, server, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const payload = completedEvent(booking);
  const signature = sign(payload, stripe);

  const first = await server.postWebhook(payload, signature);
  assert.equal(first.status, 200);

  const paidAfterFirst = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(paidAfterFirst.paymentStatus, "paid");
  assert.ok(paidAfterFirst.paidAt);

  const second = await server.postWebhook(payload, signature);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);

  assert.equal(await db.collection("payments").countDocuments(), 1);

  const paidAfterSecond = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(paidAfterSecond.paymentStatus, "paid");
  assert.deepEqual(paidAfterSecond.paidAt, paidAfterFirst.paidAt);
});

test("a webhook for an unknown booking is rejected", async (t) => {
  const booking = seedBooking();
  const { db, server, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const payload = completedEvent({ _id: new ObjectId() });
  const res = await server.postWebhook(payload, sign(payload, stripe));

  assert.equal(res.status, 400);
  assert.equal(await db.collection("payments").countDocuments(), 0);
});

test("unrelated Stripe event types are acknowledged and ignored", async (t) => {
  const booking = seedBooking();
  const { db, server, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const payload = {
    ...completedEvent(booking),
    id: "evt_test_other",
    type: "checkout.session.async_payment_failed",
  };
  const res = await server.postWebhook(payload, sign(payload, stripe));

  assert.equal(res.status, 200);
  assert.equal(res.body.ignored, true);
  assert.equal(await db.collection("payments").countDocuments(), 0);

  const updated = await db.collection("bookings").findOne({ _id: booking._id });
  assert.equal(updated.paymentStatus, "unpaid");
});

test("an already paid booking stays paid across replays", async (t) => {
  const booking = seedBooking({ paymentStatus: "paid", paidAt: new Date("2026-02-01T00:00:00Z") });
  const { db, server, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const payload = completedEvent(booking);
  const res = await server.postWebhook(payload, sign(payload, stripe));

  assert.equal(res.status, 200);

  const updated = await db.collection("bookings").findOne({ _id: booking._id });
  assert.equal(updated.paymentStatus, "paid");
  assert.deepEqual(updated.paidAt, new Date("2026-02-01T00:00:00Z"));
  assert.equal(await db.collection("payments").countDocuments(), 1);
});
