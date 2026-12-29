import express from "express";
import { ObjectId } from "mongodb";
import { verifyToken } from "../middleware/verifyToken.js";
import { verifyAdmin } from "../middleware/verifyRole.js";

const router = express.Router();

// The only roles an admin may assign, matching the roles the platform
// (and the Manage Users page) supports.
const ALLOWED_ROLES = ["customer", "technician", "admin"];

// The review decisions the Manage Services page can request, mapped to the
// approval status stored on the service document.
const APPROVAL_ACTIONS = new Map([
  ["approve", "approved"],
  ["reject", "rejected"],
]);

// The user fields the Manage Users table renders. Anything else stored on
// the account document stays private to the server.
function toPublicUser(user) {
  if (!user) return null;

  return {
    id: String(user._id),
    name: user.name ?? "",
    email: user.email ?? "",
    phone: user.phone ?? "",
    role: ALLOWED_ROLES.includes(user.role) ? user.role : "customer",
    area: user.area ?? "",
    image: user.image ?? null,
    joinedAt: user.createdAt ?? null,
  };
}

// GET /api/admin/stats — admin-only overview statistics. Every value is
// computed from the live collections on each request, so the dashboard
// never shows cached or hardcoded numbers.
router.get("/stats", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const [
      totalUsers,
      totalTechnicians,
      pendingServices,
      totalBookings,
      completedBookings,
      paidBookings,
    ] = await Promise.all([
      db.collection("user").countDocuments(),
      db.collection("user").countDocuments({ role: "technician" }),
      db.collection("services").countDocuments({ approvalStatus: "pending" }),
      db.collection("bookings").countDocuments(),
      db.collection("bookings").countDocuments({ status: "completed" }),
      db
        .collection("bookings")
        .find({ paymentStatus: "paid" })
        .project({ finalAmount: 1 })
        .toArray(),
    ]);

    // Revenue only counts successful payments: bookings explicitly marked
    // as paid. Bookings without a numeric finalAmount contribute nothing.
    const totalRevenue = paidBookings.reduce((sum, booking) => {
      const amount = booking.finalAmount;
      return typeof amount === "number" && Number.isFinite(amount)
        ? sum + amount
        : sum;
    }, 0);

    res.status(200).json({
      success: true,
      stats: {
        totalUsers,
        totalTechnicians,
        pendingServices,
        totalBookings,
        completedBookings,
        totalRevenue,
      },
    });
  } catch (error) {
    console.error("Failed to fetch admin statistics:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch dashboard statistics.",
    });
  }
});

// GET /api/admin/users — the full account list for the Manage Users page.
// Only the fields the admin UI renders are exposed; credentials never leave
// the server.
router.get("/users", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const users = await db
      .collection("user")
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      count: users.length,
      users: users.map(toPublicUser),
    });
  } catch (error) {
    console.error("Failed to fetch users:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch users.",
    });
  }
});

// PATCH /api/admin/users/:id — switch another account's role. The id comes
// from the URL and the acting admin from the verified JWT, so a caller can
// only ever change someone else's role, never their own.
router.patch("/users/:id", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID.",
      });
    }

    const role = typeof req.body?.role === "string" ? req.body.role.trim() : "";

    if (!ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({
        success: false,
        message: "Role must be customer, technician or admin.",
      });
    }

    if (String(req.user.id) === id) {
      return res.status(403).json({
        success: false,
        message: "You cannot change your own role.",
      });
    }

    const _id = new ObjectId(id);
    const existing = await db.collection("user").findOne({ _id });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    await db.collection("user").updateOne({ _id }, { $set: { role } });
    const user = await db.collection("user").findOne({ _id });

    res.status(200).json({
      success: true,
      message: `Role updated to ${role}.`,
      user: toPublicUser(user),
    });
  } catch (error) {
    console.error("Failed to update user role:", error);

    res.status(500).json({
      success: false,
      message: "Failed to update user role.",
    });
  }
});

// GET /api/admin/services — the full review queue for the Manage Services
// page: every listing regardless of approval status or availability, newest
// first. Ownership and approval fields are returned untouched.
router.get("/services", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const services = await db
      .collection("services")
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      count: services.length,
      services,
    });
  } catch (error) {
    console.error("Failed to fetch services for review:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch services.",
    });
  }
});

// PATCH /api/admin/services/:id/approval — record an approve/reject
// decision. Only the approval status is written: the listing keeps its
// technician ownership and availability, and the usual approval rules
// (approved + available is what customers see) still apply.
router.patch(
  "/services/:id/approval",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const { id } = req.params;

      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid service ID.",
        });
      }

      const action =
        typeof req.body?.action === "string" ? req.body.action.trim() : "";

      if (!APPROVAL_ACTIONS.has(action)) {
        return res.status(400).json({
          success: false,
          message: "Action must be approve or reject.",
        });
      }

      const _id = new ObjectId(id);
      const existing = await db.collection("services").findOne({ _id });

      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Service not found.",
        });
      }

      const approvalStatus = APPROVAL_ACTIONS.get(action);

      await db
        .collection("services")
        .updateOne(
          { _id },
          { $set: { approvalStatus, updatedAt: new Date() } }
        );

      const service = await db.collection("services").findOne({ _id });

      res.status(200).json({
        success: true,
        message:
          action === "approve"
            ? "Service approved."
            : "Service rejected.",
        service,
      });
    } catch (error) {
      console.error("Failed to update service approval:", error);

      res.status(500).json({
        success: false,
        message: "Failed to update service approval.",
      });
    }
  }
);

export default router;
