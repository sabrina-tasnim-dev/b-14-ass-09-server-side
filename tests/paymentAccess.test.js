// Authorization and ownership for the protected payment GET endpoints:
// customer history (GET /api/payments) and admin transactions
// (GET /api/payments/transactions).
import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import {
  createFakeDb,
  createFakeStripe,
  signUserToken,
  startPaymentServer,
} from "./helpers/harness.js";

const ALICE = { email: "alice@example.com", name: "Alice" };
const MALLORY = { email: "mallory@example.com", name: "Mallory" };

function seedPayment(customerEmail, id, overrides = {}) {
  return {
    _id: new ObjectId(),
    bookingId: new ObjectId(),
    bookingTitle: "AC Repair",
    customerEmail,
    checkoutSessionId: id,
    stripePaymentIntentId: `pi_${id}`,
    status: "succeeded",
    amount: 100,
    currency: "usd",
    paidAt: new Date("2026-01-05T00:00:00Z"),
    createdAt: new Date("2026-01-05T00:00:00Z"),
    ...overrides,
  };
}

async function setup({ payments = [] } = {}) {
  const db = createFakeDb({ payments });
  const stripe = createFakeStripe();
  const server = await startPaymentServer({ db, stripe });

  const aliceToken = await signUserToken(ALICE);
  const malloryToken = await signUserToken(MALLORY);
  const adminToken = await signUserToken({
    email: "admin@example.com",
    role: "admin",
  });

  return { db, server, aliceToken, malloryToken, adminToken };
}

test("payment history requires a token", async (t) => {
  const { server } = await setup();
  t.after(() => server.close());

  const res = await server.request("/api/payments");
  assert.equal(res.status, 401);
});

test("payment history is customer-only", async (t) => {
  const { server, adminToken } = await setup();
  t.after(() => server.close());

  const res = await server.request("/api/payments", { token: adminToken });
  assert.equal(res.status, 403);
});

test("a customer only sees their own payments", async (t) => {
  const { server, aliceToken } = await setup({
    payments: [
      seedPayment(ALICE.email, "cs_test_alice_1"),
      seedPayment(ALICE.email, "cs_test_alice_2", { amount: 50 }),
      seedPayment(MALLORY.email, "cs_test_mallory_1"),
      seedPayment(MALLORY.email, "cs_test_pending", { status: "pending" }),
    ],
  });
  t.after(() => server.close());

  const res = await server.request("/api/payments", { token: aliceToken });

  assert.equal(res.status, 200);
  assert.equal(res.body.count, 2);
  assert.deepEqual(
    res.body.payments.map((p) => p.checkoutSessionId).sort(),
    ["cs_test_alice_1", "cs_test_alice_2"]
  );
});

test("admin transactions require a token", async (t) => {
  const { server } = await setup();
  t.after(() => server.close());

  const res = await server.request("/api/payments/transactions");
  assert.equal(res.status, 401);
});

test("admin transactions are admin-only", async (t) => {
  const { server, aliceToken } = await setup();
  t.after(() => server.close());

  const res = await server.request("/api/payments/transactions", {
    token: aliceToken,
  });
  assert.equal(res.status, 403);
});

test("admin sees every transaction across customers", async (t) => {
  const { server, adminToken } = await setup({
    payments: [
      seedPayment(ALICE.email, "cs_test_alice_1"),
      seedPayment(MALLORY.email, "cs_test_mallory_1"),
      seedPayment(ALICE.email, "cs_test_pending", { status: "pending" }),
    ],
  });
  t.after(() => server.close());

  const res = await server.request("/api/payments/transactions", {
    token: adminToken,
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.count, 3);
  assert.equal(res.body.transactions.length, 3);
});
