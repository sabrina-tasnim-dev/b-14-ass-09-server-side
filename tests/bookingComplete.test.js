// PATCH /api/bookings/:id/complete — the assigned technician moves an
// in-progress booking to completed and stores the final amount. The JWT
// middleware is the real one (local JWKS); the database is the in-memory
// stand-in from the shared harness.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ObjectId } from "mongodb";
import { createFakeDb, getJwks, signUserToken } from "./helpers/harness.js";

const TECH = { email: "tech@example.com", name: "Ada" };
const OTHER_TECH = { email: "other-tech@example.com", name: "Ben" };
const CUSTOMER = { email: "customer@example.com", name: "Cara" };

function seedBooking(overrides = {}) {
  return {
    _id: new ObjectId(),
    serviceTitle: "Screen Replacement",
    technicianEmail: TECH.email,
    customerEmail: CUSTOMER.email,
    status: "in-progress",
    finalAmount: null,
    acceptedAt: new Date("2026-01-01T00:00:00Z"),
    startedAt: new Date("2026-01-02T00:00:00Z"),
    createdAt: new Date("2025-12-31T00:00:00Z"),
    ...overrides,
  };
}

async function setup({ bookings = [] } = {}) {
  const jwks = await getJwks();

  // Must happen before bookingRoutes (and therefore verifyToken) is imported.
  process.env.BETTER_AUTH_URL = jwks.origin;

  const { default: bookingRoutes } = await import(
    "../src/routes/bookingRoutes.js"
  );

  const db = createFakeDb({ bookings });

  const app = express();
  app.use(express.json());
  app.locals.db = db;
  app.use("/api/bookings", bookingRoutes);

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const request = async (path, { method = "PATCH", token, body } = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const text = await response.text();
    let json = text;
    try {
      json = JSON.parse(text);
    } catch {
      // keep raw text
    }

    return { status: response.status, body: json };
  };

  const techToken = await signUserToken({
    email: TECH.email,
    name: TECH.name,
    role: "technician",
  });
  const otherTechToken = await signUserToken({
    email: OTHER_TECH.email,
    name: OTHER_TECH.name,
    role: "technician",
  });
  const customerToken = await signUserToken({
    email: CUSTOMER.email,
    name: CUSTOMER.name,
    role: "customer",
  });

  return { db, server, request, techToken, otherTechToken, customerToken };
}

test("complete requires a bearer token", async (t) => {
  const booking = seedBooking();
  const { server, request } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/complete`, {
    body: { finalAmount: 50 },
  });

  assert.equal(res.status, 401);
});

test("complete is technician-only", async (t) => {
  const booking = seedBooking();
  const { server, request, customerToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/complete`, {
    token: customerToken,
    body: { finalAmount: 50 },
  });

  assert.equal(res.status, 403);
});

test("complete rejects an invalid booking id", async (t) => {
  const { server, request, techToken } = await setup();
  t.after(() => server.close());

  const res = await request("/api/bookings/not-an-object-id/complete", {
    token: techToken,
    body: { finalAmount: 50 },
  });

  assert.equal(res.status, 400);
});

test("complete rejects a final amount that is not a positive number", async (t) => {
  const cases = [undefined, 0, -5, "abc", null];
  const bookings = cases.map(() => seedBooking());
  const { db, server, request, techToken } = await setup({ bookings });
  t.after(() => server.close());

  for (const [index, finalAmount] of cases.entries()) {
    const booking = bookings[index];
    const res = await request(`/api/bookings/${booking._id}/complete`, {
      token: techToken,
      body: finalAmount === undefined ? {} : { finalAmount },
    });

    assert.equal(
      res.status,
      400,
      `finalAmount ${String(finalAmount)} must be rejected with 400`
    );

    const stored = await db
      .collection("bookings")
      .findOne({ _id: booking._id });
    assert.equal(stored.status, "in-progress");
    assert.equal(stored.finalAmount, null);
    assert.equal(stored.completedAt, undefined);
  }
});

test("complete returns 404 for another technician's booking", async (t) => {
  const booking = seedBooking();
  const { db, server, request, otherTechToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/complete`, {
    token: otherTechToken,
    body: { finalAmount: 50 },
  });

  assert.equal(res.status, 404);

  const stored = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(stored.status, "in-progress");
  assert.equal(stored.finalAmount, null);
});

test("complete refuses a booking that is not in progress", async (t) => {
  const booking = seedBooking({ status: "accepted", startedAt: undefined });
  const { db, server, request, techToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/complete`, {
    token: techToken,
    body: { finalAmount: 50 },
  });

  assert.equal(res.status, 409);

  const stored = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(stored.status, "accepted");
  assert.equal(stored.finalAmount, null);
  assert.equal(stored.completedAt, undefined);
});

test("the assigned technician completes an in-progress booking", async (t) => {
  const booking = seedBooking();
  const { db, server, request, techToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/complete`, {
    token: techToken,
    body: { finalAmount: "79.5" },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.booking.status, "completed");
  assert.equal(res.body.booking.finalAmount, 79.5);
  assert.ok(res.body.booking.completedAt, "completedAt must be recorded");
  assert.ok(res.body.booking.startedAt, "startedAt must be kept");
  assert.ok(res.body.booking.acceptedAt, "acceptedAt must be kept");

  const stored = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(stored.status, "completed");
  assert.equal(stored.finalAmount, 79.5);
  assert.ok(stored.completedAt instanceof Date, "completedAt is stored as a Date");
});

test("a second completion is refused with 409 and changes nothing", async (t) => {
  const booking = seedBooking();
  const { db, server, request, techToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const first = await request(`/api/bookings/${booking._id}/complete`, {
    token: techToken,
    body: { finalAmount: 120 },
  });
  assert.equal(first.status, 200);

  const completedAt = (
    await db.collection("bookings").findOne({ _id: booking._id })
  ).completedAt;

  const repeat = await request(`/api/bookings/${booking._id}/complete`, {
    token: techToken,
    body: { finalAmount: 999 },
  });

  assert.equal(repeat.status, 409);

  const stored = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(stored.status, "completed");
  assert.equal(stored.finalAmount, 120, "finalAmount is not overwritten");
  assert.deepEqual(stored.completedAt, completedAt, "completedAt is not overwritten");
});
