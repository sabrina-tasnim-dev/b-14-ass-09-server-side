import express from "express";
import { ObjectId } from "mongodb";
import { verifyToken } from "../middleware/verifyToken.js";
import { verifyCustomer, verifyAdmin } from "../middleware/verifyRole.js";
import { getStripe } from "../lib/stripe.js";

const CURRENCY = "usd";

// Stripe Checkout Sessions live for 30 minutes unless Stripe says otherwise.
const FALLBACK_SESSION_TTL_MS = 30 * 60 * 1000;

function toCents(amount) {
  return Math.round(amount * 100);
}

function isPayableAmount(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

// Marks the booking as paid exactly once. The `paymentStatus != "paid"`
// filter keeps the transition idempotent, so replayed webhook deliveries can
// never rewrite an already paid booking (or its paidAt timestamp).
async function markBookingPaid(db, bookingId, paidAt) {
  return db.collection("bookings").updateOne(
    { _id: bookingId, paymentStatus: { $ne: "paid" } },
    { $set: { paymentStatus: "paid", paidAt, updatedAt: paidAt } }
  );
}

// Every payment route lives on this factory so tests can inject a fake Stripe
// client. Production code uses the shared test-mode client from src/lib/stripe.
export function createPaymentRouter({ stripe } = {}) {
  const router = express.Router();
  const stripeClient = () => stripe ?? getStripe();

  // POST /api/payments/checkout — start a Stripe Checkout Session for one of
  // the signed-in customer's own completed, still-unpaid bookings. The charge
  // amount always comes from the stored booking.finalAmount; any amount in the
  // request body is ignored.
  router.post("/checkout", verifyToken, verifyCustomer, async (req, res) => {
    try {
      const db = req.app.locals.db;

      const bookingId =
        typeof req.body?.bookingId === "string" ? req.body.bookingId.trim() : "";

      if (!bookingId || !ObjectId.isValid(bookingId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid booking ID.",
        });
      }

      const _id = new ObjectId(bookingId);

      // Ownership: the booking must belong to the customer in the JWT.
      const booking = await db
        .collection("bookings")
        .findOne({ _id, customerEmail: req.user.email });

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: "Booking not found.",
        });
      }

      // A paid booking can never open another Checkout Session. Checked first
      // and tagged with its own code so callers can tell it apart from the
      // other eligibility rejections.
      if (booking.paymentStatus === "paid") {
        return res.status(409).json({
          success: false,
          code: "BOOKING_ALREADY_PAID",
          message: "This booking has already been paid.",
        });
      }

      // Eligibility: only completed work with a stored final amount can be paid.
      if (booking.status !== "completed") {
        return res.status(409).json({
          success: false,
          message: "Only completed bookings can be paid.",
        });
      }

      if (!isPayableAmount(booking.finalAmount)) {
        return res.status(409).json({
          success: false,
          message: "This booking has no payable amount.",
        });
      }

      const stripeApi = stripeClient();

      // Reuse an already-open Checkout Session instead of creating a second
      // active one for the same booking.
      const pending = await db
        .collection("payments")
        .findOne({ bookingId: _id, status: "pending" });

      if (pending?.checkoutSessionId) {
        const stillOpen =
          pending.checkoutExpiresAt instanceof Date &&
          pending.checkoutExpiresAt.getTime() > Date.now();

        if (stillOpen) {
          try {
            const existing = await stripeApi.checkout.sessions.retrieve(
              pending.checkoutSessionId
            );

            if (existing?.status === "open" && existing.url) {
              return res.status(200).json({
                success: true,
                message: "An existing checkout session is still open.",
                sessionId: existing.id,
                url: existing.url,
                reused: true,
              });
            }
          } catch {
            // Session is gone on Stripe's side; fall through and create a new one.
          }
        }

        await db.collection("payments").updateOne(
          { _id: pending._id, status: "pending" },
          { $set: { status: "expired", updatedAt: new Date() } }
        );
      }

      const clientUrl = process.env.CLIENT_URL || "http://localhost:3000";

      const session = await stripeApi.checkout.sessions.create({
        mode: "payment",
        customer_email: req.user.email,
        client_reference_id: bookingId,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: CURRENCY,
              unit_amount: toCents(booking.finalAmount),
              product_data: {
                name: booking.serviceTitle || "FixMate booking",
                description: `Booking ${bookingId}`,
              },
            },
          },
        ],
        success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/payment/cancel?booking_id=${bookingId}`,
        metadata: { bookingId },
      });

      const now = new Date();
      const expiresAt =
        typeof session.expires_at === "number"
          ? new Date(session.expires_at * 1000)
          : new Date(now.getTime() + FALLBACK_SESSION_TTL_MS);

      // One pending payment document per booking tracks the active session so
      // repeat checkout calls can reuse it rather than open a duplicate.
      await db.collection("payments").updateOne(
        { bookingId: _id, status: "pending" },
        {
          $set: {
            checkoutSessionId: session.id,
            checkoutExpiresAt: expiresAt,
            amount: booking.finalAmount,
            currency: CURRENCY,
            updatedAt: now,
          },
          $setOnInsert: {
            bookingId: _id,
            bookingTitle: booking.serviceTitle || "",
            customerEmail: req.user.email,
            status: "pending",
            createdAt: now,
          },
        },
        { upsert: true }
      );

      res.status(201).json({
        success: true,
        message: "Checkout session created.",
        sessionId: session.id,
        url: session.url,
      });
    } catch (error) {
      if (error?.code === "STRIPE_NOT_CONFIGURED") {
        return res.status(503).json({
          success: false,
          message: "Payments are not available right now.",
        });
      }

      console.error("Checkout creation failed:", error?.message || error);

      res.status(500).json({
        success: false,
        message: "Failed to start checkout.",
      });
    }
  });

  // POST /api/payments/webhook — Stripe webhook receiver. The raw body is
  // mounted ahead of express.json() in index.js, and the signature is checked
  // against that raw body before anything is written to MongoDB.
  router.post("/webhook", async (req, res) => {
    const signature = req.headers["stripe-signature"];

    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({
        success: false,
        message: "Webhook must receive the raw request body.",
      });
    }

    if (typeof signature !== "string" || signature.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Missing Stripe-Signature header.",
      });
    }

    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      return res.status(503).json({
        success: false,
        message: "Stripe webhook is not configured.",
      });
    }

    let event;
    try {
      event = stripeClient().webhooks.constructEvent(
        req.body,
        signature,
        webhookSecret
      );
    } catch {
      return res.status(400).json({
        success: false,
        message: "Webhook signature verification failed.",
      });
    }

    try {
      if (event.type !== "checkout.session.completed") {
        return res.status(200).json({ received: true, ignored: true });
      }

      const session = event.data?.object;
      const bookingId =
        session?.metadata?.bookingId || session?.client_reference_id;

      if (typeof bookingId !== "string" || !ObjectId.isValid(bookingId)) {
        return res.status(400).json({
          success: false,
          message: "Webhook payload is missing a valid booking id.",
        });
      }

      const db = req.app.locals.db;
      const _id = new ObjectId(bookingId);

      const booking = await db.collection("bookings").findOne({ _id });
      if (!booking) {
        return res.status(400).json({
          success: false,
          message: "Webhook references an unknown booking.",
        });
      }

      // A Checkout Session is permanently bound to the booking it was created
      // for. If a stored payment record already owns this session id, its
      // booking must be the one the event claims — otherwise a single session
      // (or payment record) could settle a second booking.
      const existing = await db
        .collection("payments")
        .findOne({ checkoutSessionId: session.id });

      if (existing && String(existing.bookingId) !== bookingId) {
        return res.status(409).json({
          success: false,
          code: "SESSION_BOOKING_MISMATCH",
          message: "Checkout session does not belong to this booking.",
        });
      }

      const now = new Date();
      const paidAt =
        typeof event.created === "number" ? new Date(event.created * 1000) : now;

      // Same Checkout Session seen again (Stripe retries / duplicate
      // delivery): never insert a second payment document for it.
      if (existing?.status === "succeeded") {
        await markBookingPaid(db, _id, paidAt);

        return res.status(200).json({ received: true, duplicate: true });
      }

      // Upsert keyed by the session id *and* the verified booking id: one
      // payment document per session, bound to exactly one booking, no matter
      // how many times the event is delivered.
      await db.collection("payments").updateOne(
        { checkoutSessionId: session.id, bookingId: _id },
        {
          $set: {
            status: "succeeded",
            stripePaymentIntentId:
              typeof session.payment_intent === "string"
                ? session.payment_intent
                : null,
            stripeEventId: event.id,
            amount:
              typeof session.amount_total === "number"
                ? session.amount_total / 100
                : null,
            currency:
              typeof session.currency === "string" ? session.currency : CURRENCY,
            paidAt,
            updatedAt: now,
          },
          $setOnInsert: {
            bookingId: _id,
            bookingTitle: booking.serviceTitle || "",
            customerEmail:
              session.customer_details?.email ||
              session.customer_email ||
              booking.customerEmail ||
              null,
            checkoutSessionId: session.id,
            createdAt: now,
          },
        },
        { upsert: true }
      );

      await markBookingPaid(db, _id, paidAt);

      res.status(200).json({ received: true });
    } catch (error) {
      console.error("Stripe webhook handling failed:", error?.message || error);

      res.status(500).json({
        success: false,
        message: "Webhook handling failed.",
      });
    }
  });

  // GET /api/payments — the signed-in customer's own payment history.
  router.get("/", verifyToken, verifyCustomer, async (req, res) => {
    try {
      const db = req.app.locals.db;

      const payments = await db
        .collection("payments")
        .find({ customerEmail: req.user.email, status: "succeeded" })
        .sort({ paidAt: -1, createdAt: -1 })
        .toArray();

      res.status(200).json({
        success: true,
        count: payments.length,
        payments,
      });
    } catch (error) {
      console.error("Failed to fetch payment history:", error?.message || error);

      res.status(500).json({
        success: false,
        message: "Failed to fetch payment history.",
      });
    }
  });

  // GET /api/payments/transactions — admin-only list of every transaction.
  router.get("/transactions", verifyToken, verifyAdmin, async (req, res) => {
    try {
      const db = req.app.locals.db;

      const payments = await db
        .collection("payments")
        .find({})
        .sort({ createdAt: -1 })
        .toArray();

      res.status(200).json({
        success: true,
        count: payments.length,
        transactions: payments,
      });
    } catch (error) {
      console.error("Failed to fetch transactions:", error?.message || error);

      res.status(500).json({
        success: false,
        message: "Failed to fetch transactions.",
      });
    }
  });

  return router;
}

export default createPaymentRouter();
