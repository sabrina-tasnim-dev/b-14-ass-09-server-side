// Hardening guarantees for the payment backend: a paid booking can never open
// another Checkout Session, one Stripe session can only ever settle the booking
// it was created for, duplicate webhook deliveries collapse into a single
// payment record, and ordinary payments keep working.
import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import {
  createFakeDb,
  createFakeStripe,
  signUserToken,
  startPaymentServer,
} from "./helpers/harness.js";

const WEBHOOK_SECRET = "whsec_test_fixture_secret";
const CUSTOMER = { email: "alice@example.com", name: "Alice" };
const OTHER_CUSTOMER = { email: "mallory@example.com", name: "Mallory" };

function seedBooking(overrides = {}) {
  return {
    _id: new ObjectId(),
    serviceTitle: "AC Repair",
    customerName: CUSTOMER.name,
    customerEmail: CUSTOMER.email,
    customerPhone: "0170000000",
    status: "completed",
    finalAmount: 125.5,
    paymentStatus: "unpaid",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function completedEvent(booking, sessionOverrides = {}, eventOverrides = {}) {
  return {
    id: "evt_test_hardening_1",
    object: "event",
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    ...eventOverrides,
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
        ...sessionOverrides,
      },
    },
  };
}

function sign(payload, stripe) {
  return stripe.webhooks.generateTestHeaderString({
    payload: JSON.stringify(payload),
    secret: WEBHOOK_SECRET,
  });
}

async function setup({ bookings = [], payments = [] } = {}) {
  const db = createFakeDb({ bookings, payments });
  const stripe = createFakeStripe();
  const server = await startPaymentServer({
    db,
    stripe,
    webhookSecret: WEBHOOK_SECRET,
  });
  const token = await signUserToken(CUSTOMER);

  return { db, stripe, server, token };
}

test("repeated checkout after a successful payment is rejected", async (t) => {
  const booking = seedBooking();
  const { db, stripe, server, token } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const first = await server.request("/api/payments/checkout", {
    method: "POST",
    token,
    body: { bookingId: String(booking._id) },
  });
  assert.equal(first.status, 201);

  const payload = completedEvent(booking, { id: first.body.sessionId });
  const webhook = await server.postWebhook(payload, sign(payload, stripe));
  assert.equal(webhook.status, 200);

  const paid = await db.collection("bookings").findOne({ _id: booking._id });
  assert.equal(paid.paymentStatus, "paid");

  const again = await server.request("/api/payments/checkout", {
    method: "POST",
    token,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(again.status, 409);
  assert.equal(again.body.code, "BOOKING_ALREADY_PAID");
  assert.match(again.body.message, /already been paid/i);
  assert.equal(stripe.createdSessions.length, 1, "no second Stripe session");
});

test("one checkout session cannot settle a different booking", async (t) => {
  const sessionOwner = seedBooking();
  const otherBooking = seedBooking({
    customerName: OTHER_CUSTOMER.name,
    customerEmail: OTHER_CUSTOMER.email,
  });
  const sessionId = "cs_test_bound_to_owner";

  const { db, stripe, server } = await setup({
    bookings: [sessionOwner, otherBooking],
    payments: [
      {
        bookingId: sessionOwner._id,
        bookingTitle: sessionOwner.serviceTitle,
        customerEmail: CUSTOMER.email,
        status: "pending",
        checkoutSessionId: sessionId,
        checkoutExpiresAt: new Date(Date.now() + 60 * 1000),
        amount: 125.5,
        currency: "usd",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ],
  });
  t.after(() => server.close());

  // The session belongs to `sessionOwner`, but the event claims it paid
  // `otherBooking`.
  const payload = completedEvent(otherBooking, { id: sessionId });
  const res = await server.postWebhook(payload, sign(payload, stripe));

  assert.equal(res.status, 409);
  assert.equal(res.body.code, "SESSION_BOOKING_MISMATCH");

  const ownerAfter = await db
    .collection("bookings")
    .findOne({ _id: sessionOwner._id });
  const otherAfter = await db
    .collection("bookings")
    .findOne({ _id: otherBooking._id });
  assert.equal(ownerAfter.paymentStatus, "unpaid");
  assert.equal(otherAfter.paymentStatus, "unpaid");

  assert.equal(await db.collection("payments").countDocuments(), 1);
  const payment = await db
    .collection("payments")
    .findOne({ checkoutSessionId: sessionId });
  assert.equal(payment.status, "pending");
  assert.equal(String(payment.bookingId), String(sessionOwner._id));
});

test("a duplicate webhook cannot create a second payment", async (t) => {
  const booking = seedBooking();
  const bystander = seedBooking();
  const { db, stripe, server } = await setup({
    bookings: [booking, bystander],
  });
  t.after(() => server.close());

  const payload = completedEvent(booking, { id: "cs_test_dup_1" }, {
    id: "evt_test_dup_1",
  });
  const signature = sign(payload, stripe);

  const first = await server.postWebhook(payload, signature);
  assert.equal(first.status, 200);

  const second = await server.postWebhook(payload, signature);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);

  assert.equal(await db.collection("payments").countDocuments(), 1);

  const paid = await db.collection("bookings").findOne({ _id: booking._id });
  assert.equal(paid.paymentStatus, "paid");
  assert.ok(paid.paidAt);

  const untouched = await db
    .collection("bookings")
    .findOne({ _id: bystander._id });
  assert.equal(untouched.paymentStatus, "unpaid");
});

test("an existing valid payment still succeeds", async (t) => {
  const first = seedBooking();
  const second = seedBooking();
  const { db, stripe, server, token } = await setup({
    bookings: [first, second],
  });
  t.after(() => server.close());

  const sessionIds = [];

  for (const [index, booking] of [first, second].entries()) {
    const checkout = await server.request("/api/payments/checkout", {
      method: "POST",
      token,
      body: { bookingId: String(booking._id) },
    });
    assert.equal(checkout.status, 201);
    sessionIds.push(checkout.body.sessionId);

    const payload = completedEvent(
      booking,
      { id: checkout.body.sessionId },
      { id: `evt_test_hardening_${index + 1}` }
    );
    const res = await server.postWebhook(payload, sign(payload, stripe));
    assert.equal(res.status, 200);
    assert.equal(res.body.received, true);

    const paid = await db
      .collection("bookings")
      .findOne({ _id: booking._id });
    assert.equal(paid.paymentStatus, "paid");

    const payment = await db
      .collection("payments")
      .findOne({ checkoutSessionId: checkout.body.sessionId });
    assert.equal(payment.status, "succeeded");
    assert.equal(String(payment.bookingId), String(booking._id));
  }

  assert.equal(await db.collection("payments").countDocuments(), 2);

  // A replay of the first delivery is still acknowledged, not rejected.
  const replayPayload = completedEvent(
    first,
    { id: sessionIds[0] },
    { id: "evt_test_hardening_1" }
  );
  const replay = await server.postWebhook(
    replayPayload,
    sign(replayPayload, stripe)
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal(await db.collection("payments").countDocuments(), 2);
});
