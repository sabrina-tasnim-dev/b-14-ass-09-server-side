// Configuration behaviour of the shared Stripe client: only test-mode keys
// are accepted, and checkout degrades to 503 when no key is present.
import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { getStripe } from "../src/lib/stripe.js";
import {
  createFakeDb,
  signUserToken,
  startPaymentServer,
} from "./helpers/harness.js";

// Order matters: getStripe caches a client only after a successful build, so
// the failure cases run first.
test("checkout answers 503 when STRIPE_SECRET_KEY is missing", async (t) => {
  delete process.env.STRIPE_SECRET_KEY;

  const booking = {
    _id: new ObjectId(),
    serviceTitle: "AC Repair",
    customerEmail: "alice@example.com",
    customerName: "Alice",
    status: "completed",
    finalAmount: 100,
    paymentStatus: "unpaid",
    createdAt: new Date("2026-01-01T00:00:00Z"),
  };

  const db = createFakeDb({ bookings: [booking] });
  const server = await startPaymentServer({ db, stripe: undefined });
  t.after(() => server.close());

  const token = await signUserToken({ email: "alice@example.com" });

  const res = await server.request("/api/payments/checkout", {
    method: "POST",
    token,
    body: { bookingId: String(booking._id) },
  });

  assert.equal(res.status, 503);
  assert.equal(await db.collection("payments").countDocuments(), 0);
});

test("a live-mode Stripe key is refused", () => {
  process.env.STRIPE_SECRET_KEY = "sk_live_must_not_be_used";

  assert.throws(() => getStripe(), (error) => {
    assert.equal(error.code, "STRIPE_NOT_CONFIGURED");
    return true;
  });
});

test("a test-mode Stripe key is accepted", () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy_key";

  const stripe = getStripe();
  assert.ok(stripe);
  assert.equal(typeof stripe.checkout.sessions.create, "function");
});
