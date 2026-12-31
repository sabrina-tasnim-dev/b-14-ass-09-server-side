import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ObjectId } from "mongodb";
import { createFakeDb, getJwks, signUserToken } from "./helpers/harness.js";

const CANONICAL_CATEGORIES = [
  "smartphone",
  "laptop-pc",
  "ac",
  "refrigerator",
  "tv",
  "washing-machine",
  "electrical",
];

const LEGACY_CATEGORIES = [
  "air-conditioning",
  "plumbing",
  "appliance-repair",
  "painting",
  "home-maintenance",
];

function validServiceBody(overrides = {}) {
  return {
    title: "Test Repair Service",
    category: "smartphone",
    description:
      "Thorough diagnostic and repair service backed by a workmanship warranty.",
    image: "https://i.ibb.co/example/service.jpg",
    basePrice: 50,
    estimatedDuration: "1-2 hours",
    serviceMode: "home-visit",
    serviceArea: "Downtown",
    ...overrides,
  };
}

describe("serviceRoutes category allowlist validation", () => {
  let server;
  let baseUrl;
  let db;
  let techToken;
  let existingCanonicalId;
  let existingLegacyId;

  before(async () => {
    const jwks = await getJwks();
    process.env.BETTER_AUTH_URL = jwks.origin;

    const { default: serviceRoutes } = await import(
      "../src/routes/serviceRoutes.js"
    );

    existingCanonicalId = new ObjectId();
    existingLegacyId = new ObjectId();

    db = createFakeDb();
    db.collection("services").docs.push(
      {
        _id: existingCanonicalId,
        ...validServiceBody({ title: "AC Servicing", category: "ac" }),
        technicianName: "Tech One",
        technicianEmail: "tech@fixmate.test",
        approvalStatus: "approved",
        isAvailable: true,
        createdAt: new Date("2026-01-10"),
      },
      {
        _id: existingLegacyId,
        ...validServiceBody({ title: "Old Pipe Service", category: "plumbing" }),
        technicianName: "Tech One",
        technicianEmail: "tech@fixmate.test",
        approvalStatus: "approved",
        isAvailable: true,
        createdAt: new Date("2026-01-05"),
      }
    );

    const app = express();
    app.use(express.json());
    app.locals.db = db;
    app.use("/api/services", serviceRoutes);

    server = await new Promise((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    techToken = await signUserToken({
      email: "tech@fixmate.test",
      name: "Tech One",
      role: "technician",
    });
  });

  after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  });

  async function request(path, { method = "GET", token, body } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  }

  it("accepts all 7 canonical categories on POST /api/services", async () => {
    for (const category of CANONICAL_CATEGORIES) {
      const res = await request("/api/services", {
        method: "POST",
        token: techToken,
        body: validServiceBody({ category, title: `Service for ${category}` }),
      });
      assert.equal(res.status, 201, `expected 201 for ${category}`);
      assert.equal(res.body.service.category, category);
      assert.equal(res.body.service.approvalStatus, "pending");
    }
  });

  it("rejects legacy categories on POST /api/services with 400", async () => {
    for (const category of LEGACY_CATEGORIES) {
      const res = await request("/api/services", {
        method: "POST",
        token: techToken,
        body: validServiceBody({ category }),
      });
      assert.equal(res.status, 400, `expected 400 for legacy ${category}`);
      assert.match(res.body.message, /Category must be one of:/);
    }
  });

  it("rejects non-canonical casing and unknown categories on POST /api/services", async () => {
    for (const category of ["AC", "Smartphone", "Laptop & PC", "unknown", ""]) {
      const res = await request("/api/services", {
        method: "POST",
        token: techToken,
        body: validServiceBody({ category }),
      });
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(category)}`);
    }
  });

  it("rejects legacy/invalid categories on PATCH /api/services/:id and accepts canonical", async () => {
    const rejected = await request(`/api/services/${existingCanonicalId}`, {
      method: "PATCH",
      token: techToken,
      body: { category: "air-conditioning" },
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.message, /Category must be one of:/);

    const legacyEditWithoutFix = await request(`/api/services/${existingLegacyId}`, {
      method: "PATCH",
      token: techToken,
      body: { title: "Updated Old Service" },
    });
    assert.equal(legacyEditWithoutFix.status, 400);

    const accepted = await request(`/api/services/${existingCanonicalId}`, {
      method: "PATCH",
      token: techToken,
      body: { category: "laptop-pc" },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.service.category, "laptop-pc");
    assert.equal(accepted.body.service.approvalStatus, "pending");
  });

  it("still returns existing records from GET /api/services untouched", async () => {
    const res = await request("/api/services");
    assert.equal(res.status, 200);
    const ids = res.body.services.map((s) => String(s._id));
    assert.ok(ids.includes(String(existingLegacyId)));
    const legacyDoc = res.body.services.find(
      (s) => String(s._id) === String(existingLegacyId)
    );
    assert.equal(legacyDoc.category, "plumbing");
  });
});
