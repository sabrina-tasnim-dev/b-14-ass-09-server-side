// Shared test harness: an in-memory MongoDB stand-in, a fake Stripe client
// (real Stripe signature helpers), and a local JWKS server so the production
// verifyToken middleware can be exercised without a live auth provider.
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { after } from "node:test";
import express from "express";
import { SignJWT } from "jose";
import Stripe from "stripe";
import { ObjectId } from "mongodb";

const KEY_ID = "fixmate-test-key";

/* ------------------------------------------------------------------ */
/* Minimal in-memory Mongo                                            */
/* ------------------------------------------------------------------ */

function valuesEqual(a, b) {
  if (a instanceof ObjectId || b instanceof ObjectId) {
    return String(a) === String(b);
  }
  if (a instanceof Date || b instanceof Date) {
    const left = a instanceof Date ? a.getTime() : new Date(a).getTime();
    const right = b instanceof Date ? b.getTime() : new Date(b).getTime();
    return left === right;
  }
  return a === b;
}

function isOperatorCondition(condition) {
  return (
    condition !== null &&
    typeof condition === "object" &&
    !Array.isArray(condition) &&
    !(condition instanceof ObjectId) &&
    !(condition instanceof Date) &&
    Object.keys(condition).some((key) => key.startsWith("$"))
  );
}

function matchesFilter(doc, filter = {}) {
  return Object.entries(filter).every(([key, condition]) => {
    const value = doc[key];

    if (isOperatorCondition(condition)) {
      return Object.entries(condition).every(([op, operand]) => {
        switch (op) {
          case "$gt":
            return value > operand;
          case "$gte":
            return value >= operand;
          case "$lt":
            return value < operand;
          case "$lte":
            return value <= operand;
          case "$ne":
            return !valuesEqual(value, operand);
          case "$in":
            return operand.some((item) => valuesEqual(value, item));
          default:
            throw new Error(`fake db: unsupported operator ${op}`);
        }
      });
    }

    return valuesEqual(value, condition);
  });
}

class FakeCollection {
  constructor() {
    this.docs = [];
  }

  findOne(filter = {}) {
    const found = this.docs.find((doc) => matchesFilter(doc, filter));
    return found ? { ...found } : null;
  }

  find(filter = {}) {
    let results = this.docs.filter((doc) => matchesFilter(doc, filter));

    const cursor = {
      sort(spec = {}) {
        const fields = Object.entries(spec);
        results = [...results].sort((left, right) => {
          for (const [field, direction] of fields) {
            const a = left[field];
            const b = right[field];
            if (valuesEqual(a, b)) continue;
            const cmp = a > b ? 1 : -1;
            return direction < 0 ? -cmp : cmp;
          }
          return 0;
        });
        return cursor;
      },
      project() {
        return cursor;
      },
      async toArray() {
        return results.map((doc) => ({ ...doc }));
      },
    };

    return cursor;
  }

  async insertOne(doc) {
    const stored = { _id: new ObjectId(), ...doc };
    this.docs.push(stored);
    return { insertedId: stored._id };
  }

  async updateOne(filter, update = {}, options = {}) {
    const index = this.docs.findIndex((doc) => matchesFilter(doc, filter));

    if (index === -1) {
      if (!options.upsert) {
        return { matchedCount: 0, modifiedCount: 0 };
      }

      const seed = {};
      for (const [key, value] of Object.entries(filter)) {
        if (isOperatorCondition(value)) continue;
        seed[key] = value;
      }

      const inserted = {
        _id: new ObjectId(),
        ...seed,
        ...(update.$setOnInsert || {}),
        ...(update.$set || {}),
      };
      this.docs.push(inserted);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    }

    Object.assign(this.docs[index], update.$set || {});
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async countDocuments(filter = {}) {
    return this.docs.filter((doc) => matchesFilter(doc, filter)).length;
  }
}

export function createFakeDb({ bookings = [], payments = [] } = {}) {
  const collections = new Map();

  const collection = (name) => {
    if (!collections.has(name)) collections.set(name, new FakeCollection());
    return collections.get(name);
  };

  collection("bookings").docs.push(...bookings);
  collection("payments").docs.push(...payments);

  return { collection };
}

/* ------------------------------------------------------------------ */
/* Fake Stripe                                                        */
/* ------------------------------------------------------------------ */

// The checkout API is faked; `webhooks` is the real Stripe implementation so
// signature verification is genuinely exercised (pure HMAC, no network).
export function createFakeStripe() {
  const real = new Stripe("sk_test_dummy_key_for_signature_helpers");
  const createdSessions = [];
  const sessions = new Map();

  return {
    createdSessions,
    checkout: {
      sessions: {
        async create(params) {
          createdSessions.push(params);
          const id = `cs_test_${createdSessions.length}`;
          const session = {
            id,
            object: "checkout.session",
            status: "open",
            url: `https://checkout.stripe.test/c/pay/${id}`,
            expires_at: Math.floor(Date.now() / 1000) + 1800,
            ...params,
          };
          sessions.set(id, session);
          return session;
        },
        async retrieve(id) {
          const session = sessions.get(id);
          if (!session) {
            const error = new Error("No such checkout.session");
            error.code = "resource_missing";
            throw error;
          }
          return session;
        },
      },
    },
    webhooks: real.webhooks,
    _sessions: sessions,
  };
}

/* ------------------------------------------------------------------ */
/* Local JWKS + tokens                                                */
/* ------------------------------------------------------------------ */

let jwksServerPromise = null;

async function startJwksServer() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: "jwk" });
  const jwks = { keys: [{ ...jwk, kid: KEY_ID, alg: "RS256", use: "sig" }] };

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jwks));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    server,
    origin: `http://127.0.0.1:${server.address().port}`,
    privateKey,
  };
}

// One JWKS server per test process: verifyToken captures BETTER_AUTH_URL when
// it is first imported, so the origin must not change between requests.
async function getJwks() {
  if (!jwksServerPromise) jwksServerPromise = startJwksServer();
  return jwksServerPromise;
}

export async function signUserToken({
  email,
  name = "Test User",
  role = "customer",
  sub,
}) {
  const { origin, privateKey } = await getJwks();

  return await new SignJWT({ email, name, role })
    .setProtectedHeader({ alg: "RS256", kid: KEY_ID })
    .setSubject(sub || email)
    .setIssuer(origin)
    .setAudience(origin)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
}

/* ------------------------------------------------------------------ */
/* App under test                                                     */
/* ------------------------------------------------------------------ */

export async function startPaymentServer({
  db,
  stripe,
  webhookSecret = "whsec_test_fixture_secret",
} = {}) {
  const jwks = await getJwks();

  // Must happen before paymentRoutes (and therefore verifyToken) is imported.
  process.env.BETTER_AUTH_URL = jwks.origin;
  process.env.STRIPE_WEBHOOK_SECRET = webhookSecret;

  const { createPaymentRouter } = await import("../../src/routes/paymentRoutes.js");

  const app = express();
  // Mirrors index.js: raw body for the webhook, JSON everywhere else.
  app.use("/api/payments/webhook", express.raw({ type: "application/json" }));
  app.use(express.json());
  app.locals.db = db;
  app.use("/api/payments", createPaymentRouter({ stripe }));

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const request = async (path, { method = "GET", token, body, headers = {} } = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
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

  const postWebhook = async (payload, signature, { secret = webhookSecret } = {}) => {
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
    const headers = { "content-type": "application/json" };
    if (signature !== undefined) headers["stripe-signature"] = signature;

    const response = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers,
      body: raw,
    });

    const text = await response.text();
    let json = text;
    try {
      json = JSON.parse(text);
    } catch {
      // keep raw text
    }

    return { status: response.status, body: json, raw, secret };
  };

  return {
    baseUrl,
    server,
    request,
    postWebhook,
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        // fetch() keeps idle keep-alive sockets open; drop them so close()
        // does not wait forever.
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    },
  };
}

// The shared JWKS server is process-wide (verifyToken caches its origin), so
// it has to be torn down when the test file finishes or the process would
// never exit.
after(async () => {
  if (!jwksServerPromise) return;
  const { server } = await jwksServerPromise;
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
});

export { getJwks };
