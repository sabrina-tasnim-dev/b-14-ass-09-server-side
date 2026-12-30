// PATCH /api/bookings/:id/start — the assigned technician moves an accepted
// booking to in-progress. The JWT middleware is the real one (local JWKS);
// the database is the in-memory stand-in from the shared harness.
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
    status: "accepted",
    acceptedAt: new Date("2026-01-01T00:00:00Z"),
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

test("start requires a bearer token", async (t) => {
  const booking = seedBooking();
  const { server, request } = await setup({ bookings: [booking] });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/start`);

  assert.equal(res.status, 401);
});

test("start is technician-only", async (t) => {
  const booking = seedBooking();
  const { server, request, customerToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/start`, {
    token: customerToken,
  });

  assert.equal(res.status, 403);
});

test("start rejects an invalid booking id", async (t) => {
  const { server, request, techToken } = await setup();
  t.after(() => server.close());

  const res = await request("/api/bookings/not-an-object-id/start", {
    token: techToken,
  });

  assert.equal(res.status, 400);
});

test("start returns 404 for another technician's booking", async (t) => {
  const booking = seedBooking();
  const { db, server, request, otherTechToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/start`, {
    token: otherTechToken,
  });

  assert.equal(res.status, 404);

  const stored = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(stored.status, "accepted");
});

test("start refuses a booking that is not accepted", async (t) => {
  const booking = seedBooking({ status: "requested", acceptedAt: undefined });
  const { db, server, request, techToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/start`, {
    token: techToken,
  });

  assert.equal(res.status, 409);

  const stored = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(stored.status, "requested");
  assert.equal(stored.startedAt, undefined);
});

test("the assigned technician starts an accepted booking", async (t) => {
  const booking = seedBooking();
  const { db, server, request, techToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const res = await request(`/api/bookings/${booking._id}/start`, {
    token: techToken,
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.booking.status, "in-progress");
  assert.ok(res.body.booking.startedAt, "startedAt must be recorded");
  assert.ok(res.body.booking.acceptedAt, "acceptedAt must be kept");

  const stored = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(stored.status, "in-progress");
  assert.ok(stored.startedAt instanceof Date, "startedAt is stored as a Date");
});

test("a second start is refused with 409 and changes nothing", async (t) => {
  const booking = seedBooking();
  const { db, server, request, techToken } = await setup({
    bookings: [booking],
  });
  t.after(() => server.close());

  const first = await request(`/api/bookings/${booking._id}/start`, {
    token: techToken,
  });
  assert.equal(first.status, 200);

  const startedAt = (
    await db.collection("bookings").findOne({ _id: booking._id })
  ).startedAt;

  const repeat = await request(`/api/bookings/${booking._id}/start`, {
    token: techToken,
  });

  assert.equal(repeat.status, 409);

  const stored = await db
    .collection("bookings")
    .findOne({ _id: booking._id });
  assert.equal(stored.status, "in-progress");
  assert.deepEqual(stored.startedAt, startedAt, "startedAt is not overwritten");
});
