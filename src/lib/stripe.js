import Stripe from "stripe";

// Only Stripe test-mode keys (sk_test_ / rk_test_) are accepted: this backend
// is a test-mode integration and must never be pointed at the live API.
const TEST_MODE_PREFIXES = ["sk_test_", "rk_test_"];

let client = null;

// Built lazily so that importing this module never requires the key to be
// present (the webhook/history routes still work without it) and so the
// "not configured" path stays testable.
export function getStripe() {
  if (client) return client;

  const key = process.env.STRIPE_SECRET_KEY;

  if (!key) {
    const error = new Error("STRIPE_SECRET_KEY is not configured.");
    error.code = "STRIPE_NOT_CONFIGURED";
    throw error;
  }

  if (!TEST_MODE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    const error = new Error(
      "STRIPE_SECRET_KEY must be a Stripe test-mode key (sk_test_ / rk_test_)."
    );
    error.code = "STRIPE_NOT_CONFIGURED";
    throw error;
  }

  client = new Stripe(key);
  return client;
}
