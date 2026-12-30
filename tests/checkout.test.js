// Authorization, ownership, eligibility and duplicate-session behaviour for
// POST /api/payments/checkout. Stripe's checkout API is faked; the JWT
// middleware is the real one (local JWKS).
import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import {
  createFakeDb,
  createFakeStripe,
  signUserToken,
  startPaymentServer,
} from "./helpers/harness.js";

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

async function setup({ bookings = [] } = {}) {
  const db = createFakeDb({ bookings });
  const stripe = createFakeStripe();
  const server = await startPaymentServer({ db, stripe });

  const customerToken = await signUserToken(CUSTOMER);
  const otherToken = await signUserToken(OTHER_CUSTOMER);
  const technicianToken = await signUserToken({
    email: "tech@example.com",
    role: "technician",
  });

  return { db, stripe, server, customerToken, otherToken, technicianToken };
}

test("checkout requires a bearer token", async (t) => {
  const { server } = await setup({ bookings: [seedBooking()] });
  t.after(() => server.close());

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    body: { bookingId: "anything" },
  });

  assert.equal(res.status, 401);
});

test("checkout is customer-only", async (t) => {
  const booking = seedBooking();
  const { server, technicianToken } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token: technicianToken,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(res.status, 403);
});

test("a customer cannot start checkout for someone else's booking", async (t) => {
  const booking = seedBooking();
  const { server, otherToken, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token: otherToken,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(res.status, 404);
  assert.equal(stripe.createdSessions.length, 0);
});

test("only completed bookings are payable", async (t) => {
  const booking = seedBooking({ status: "in-progress" });
  const { server, customerToken, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token: customerToken,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(res.status, 409);
  assert.equal(stripe.createdSessions.length, 0);
});

test("an already paid booking cannot be checked out again", async (t) => {
  const booking = seedBooking({ paymentStatus: "paid" });
  const { server, customerToken, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token: customerToken,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(res.status, 409);
  assert.equal(stripe.createdSessions.length, 0);
});

test("a completed booking without a payable amount is rejected", async (t) => {
  const booking = seedBooking({ finalAmount: null });
  const { server, customerToken, stripe } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token: customerToken,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(res.status, 409);
  assert.equal(stripe.createdSessions.length, 0);
});

test("an invalid booking id is rejected", async (t) => {
  const { server, customerToken } = await setup();
  t.after(() => server.close());

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token: customerToken,
    body: { bookingId: "not-an-object-id" },
  });

  assert.equal(res.status, 400);
});

test("checkout charges the stored finalAmount, never a client-supplied amount", async (t) => {
  const booking = seedBooking({ finalAmount: 125.5 });
  const { db, stripe, server, customerToken } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token: customerToken,
    body: {
      bookingId: String(booking._id),
      amount: 1,
      finalAmount: 0.5,
      currency: "eur",
    },
  });

  assert.equal(res.status, 201);
  assert.ok(res.body.url, "returns a Stripe hosted URL");

  assert.equal(stripe.createdSessions.length, 1);
  const params = stripe.createdSessions[0];
  assert.equal(params.mode, "payment");
  assert.equal(params.line_items[0].price_data.unit_amount, 12550);
  assert.equal(params.line_items[0].price_data.currency, "usd");
  assert.equal(params.metadata.bookingId, String(booking._id));

  const stored = await db.collection("payments").findOne({
    bookingId: booking._id,
    status: "pending",
  });
  assert.ok(stored, "a pending payment record is stored");
  assert.equal(stored.amount, 125.5);
  assert.equal(stored.checkoutSessionId, res.body.sessionId);
});

test("repeat checkout reuses the still-open session instead of a duplicate", async (t) => {
  const booking = seedBooking();
  const { db, stripe, server, customerToken } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const first = await server.request("/api/payments/checkout", {
    method: "POST",
    token: customerToken,
    body: { bookingId: String(booking._id) },
  });
  assert.equal(first.status, 201);

  const second = await server.request("/api/payments/checkout", {
    method: "POST",
    token: customerToken,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(second.status, 200);
  assert.equal(second.body.reused, true);
  assert.equal(second.body.sessionId, first.body.sessionId);
  assert.equal(stripe.createdSessions.length, 1, "no second Stripe session");

  const pendingCount = await db
    .collection("payments")
    .countDocuments({ bookingId: booking._id, status: "pending" });
  assert.equal(pendingCount, 1);
});

test("a stale pending session is expired and replaced", async (t) => {
  const booking = seedBooking();
  const staleId = "cs_test_stale";
  const db = createFakeDb({
    bookings: [booking],
    payments: [
      {
        bookingId: booking._id,
        customerEmail: CUSTOMER.email,
        status: "pending",
        checkoutSessionId: staleId,
        checkoutExpiresAt: new Date(Date.now() - 60 * 1000),
        amount: 125.5,
        currency: "usd",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ],
  });
  const stripe = createFakeStripe();
  const server = await startPaymentServer({ db, stripe });
  t.after(() => server.close());

  const customerToken = await signUserToken(CUSTOMER);

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token: customerToken,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(res.status, 201);
  assert.equal(stripe.createdSessions.length, 1);

  const stale = await db
    .collection("payments")
    .findOne({ checkoutSessionId: staleId });
  assert.equal(stale.status, "expired");

  const active = await db
    .collection("payments")
    .findOne({ bookingId: booking._id, status: "pending" });
  assert.equal(active.checkoutSessionId, res.body.sessionId);
});
