
import express from "express";
import { ObjectId } from "mongodb";
import { verifyToken } from "../middleware/verifyToken.js";
import { verifyCustomer, verifyTechnician } from "../middleware/verifyRole.js";

const router = express.Router();

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Local calendar date as YYYY-MM-DD (used to reject past preferred dates).
function todayIsoDate() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function asTrimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

// The final amount must be a positive, finite number. Numeric strings are
// accepted because JSON clients may send the field as text; anything else
// (missing, zero, negative, NaN) returns null.
function parseFinalAmount(value) {
  const amount = typeof value === "string" ? Number(value.trim()) : value;
  return typeof amount === "number" && Number.isFinite(amount) && amount > 0
    ? amount
    : null;
}

// Shared validation for the booking payload. Returns either
// `{ value }` with the cleaned fields or `{ message }` with a 400 message.
function validateBookingPayload(body = {}) {
  const serviceId = asTrimmedString(body.serviceId);
  const customerPhone = asTrimmedString(body.customerPhone);
  const address = asTrimmedString(body.address);
  const preferredDate = asTrimmedString(body.preferredDate);
  const problemDescription = asTrimmedString(body.problemDescription);

  if (
    !serviceId ||
    !customerPhone ||
    !address ||
    !preferredDate ||
    !problemDescription
  ) {
    return { message: "Please provide all required booking information." };
  }

  if (!ObjectId.isValid(serviceId)) {
    return { message: "Invalid service ID." };
  }

  if (
    !DATE_PATTERN.test(preferredDate) ||
    Number.isNaN(Date.parse(`${preferredDate}T00:00:00`))
  ) {
    return {
      message: "Preferred date must be a valid date in YYYY-MM-DD format.",
    };
  }

  if (preferredDate < todayIsoDate()) {
    return { message: "Preferred date cannot be in the past." };
  }

  if (customerPhone.length < 6) {
    return { message: "Please provide a valid contact phone number." };
  }

  if (problemDescription.length < 10) {
    return {
      message: "Please describe the problem in at least 10 characters.",
    };
  }

  return {
    value: { serviceId, customerPhone, address, preferredDate, problemDescription },
  };
}

// Create a new booking
router.post("/", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const validated = validateBookingPayload(req.body);
    if (validated.message) {
      return res.status(400).json({
        success: false,
        message: validated.message,
      });
    }

    const { serviceId, customerPhone, address, preferredDate, problemDescription } =
      validated.value;

    // Find an approved and available service
    const service = await db.collection("services").findOne({
      _id: new ObjectId(serviceId),
      approvalStatus: "approved",
      isAvailable: true,
    });

    if (!service) {
      return res.status(404).json({
        success: false,
        message: "Service not found or unavailable.",
      });
    }

    // A technician cannot book their own service
    if (service.technicianEmail === req.user.email) {
      return res.status(403).json({
        success: false,
        message: "You cannot book your own service.",
      });
    }

    // Prevent duplicate active bookings for the same service
    const existingBooking = await db.collection("bookings").findOne({
      serviceId: new ObjectId(serviceId),
      customerEmail: req.user.email,
      status: { $in: ["requested", "accepted", "in-progress"] },
    });

    if (existingBooking) {
      return res.status(409).json({
        success: false,
        message: "You already have an active booking for this service.",
      });
    }

    const booking = {
      serviceId: new ObjectId(serviceId),
      serviceTitle: service.title,
      serviceImage: service.image,
      category: service.category,
      basePrice: service.basePrice,

      technicianName: service.technicianName,
      technicianEmail: service.technicianEmail,

      customerName: req.user.name,
      customerEmail: req.user.email,
      customerPhone,

      address,
      preferredDate,
      problemDescription,

      status: "requested",
      finalAmount: null,
      paymentStatus: "unpaid",
      createdAt: new Date(),
    };

    const result = await db.collection("bookings").insertOne(booking);

    res.status(201).json({
      success: true,
      message: "Booking created successfully.",
      booking: {
        _id: result.insertedId,
        ...booking,
      },
    });
  } catch (error) {
    console.error("Booking creation failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to create booking.",
    });
  }
});

// All bookings that belong to the signed-in customer. Ownership comes from
// the verified JWT, never from the query string or request body.
router.get("/", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const bookings = await db
      .collection("bookings")
      .find({ customerEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      count: bookings.length,
      bookings,
    });
  } catch (error) {
    console.error("Failed to fetch bookings:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch bookings.",
    });
  }
});

// Every booking assigned to the signed-in technician, newest first. Ownership
// comes from the verified JWT, never from the query string or request body.
router.get("/technician", verifyToken, verifyTechnician, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const bookings = await db
      .collection("bookings")
      .find({ technicianEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      count: bookings.length,
      bookings,
    });
  } catch (error) {
    console.error("Failed to fetch technician bookings:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch your requests.",
    });
  }
});

// Cancel a booking. Only the owner may cancel, and only while it is still
// in the "requested" state.
router.patch("/:id/cancel", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID.",
      });
    }

    const booking = await db.collection("bookings").findOne({
      _id: new ObjectId(id),
      customerEmail: req.user.email,
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found.",
      });
    }

    if (booking.status !== "requested") {
      return res.status(409).json({
        success: false,
        message: "Only bookings that are still requested can be cancelled.",
      });
    }

    const result = await db.collection("bookings").updateOne(
      {
        _id: new ObjectId(id),
        customerEmail: req.user.email,
        status: "requested",
      },
      {
        $set: {
          status: "cancelled",
          cancelledAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(409).json({
        success: false,
        message: "Only bookings that are still requested can be cancelled.",
      });
    }

    const cancelled = await db
      .collection("bookings")
      .findOne({ _id: new ObjectId(id) });

    res.status(200).json({
      success: true,
      message: "Booking cancelled successfully.",
      booking: cancelled,
    });
  } catch (error) {
    console.error("Booking cancellation failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to cancel booking.",
    });
  }
});

// Technician decision on a request: accept or reject. Only the booking's
// assigned technician may decide, and only while it is still "requested".
async function decideBooking(req, res, action) {
  const db = req.app.locals.db;
  const { id } = req.params;

  const status = action === "accept" ? "accepted" : "rejected";

  if (!ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid booking ID.",
    });
  }

  const _id = new ObjectId(id);
  const booking = await db.collection("bookings").findOne({
    _id,
    technicianEmail: req.user.email,
  });

  if (!booking) {
    return res.status(404).json({
      success: false,
      message: "Booking not found.",
    });
  }

  if (booking.status !== "requested") {
    return res.status(409).json({
      success: false,
      message: `Only bookings that are still requested can be ${action}ed.`,
    });
  }

  const result = await db.collection("bookings").updateOne(
    {
      _id,
      technicianEmail: req.user.email,
      status: "requested",
    },
    {
      $set: {
        status,
        [status === "accepted" ? "acceptedAt" : "rejectedAt"]: new Date(),
      },
    }
  );

  if (result.matchedCount === 0) {
    return res.status(409).json({
      success: false,
      message: `Only bookings that are still requested can be ${action}ed.`,
    });
  }

  const updated = await db.collection("bookings").findOne({ _id });

  res.status(200).json({
    success: true,
    message:
      action === "accept"
        ? "Booking accepted successfully."
        : "Booking rejected successfully.",
    booking: updated,
  });
}

// Accept a request (assigned technician only, "requested" -> "accepted").
router.patch("/:id/accept", verifyToken, verifyTechnician, async (req, res) => {
  try {
    await decideBooking(req, res, "accept");
  } catch (error) {
    console.error("Booking accept failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to accept booking.",
    });
  }
});

// Reject a request (assigned technician only, "requested" -> "rejected").
router.patch("/:id/reject", verifyToken, verifyTechnician, async (req, res) => {
  try {
    await decideBooking(req, res, "reject");
  } catch (error) {
    console.error("Booking reject failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to reject booking.",
    });
  }
});

// Start work on a booking (assigned technician only, "accepted" ->
// "in-progress"). The status filter in the update keeps the transition
// atomic: a second concurrent request matches nothing and gets a 409.
router.patch("/:id/start", verifyToken, verifyTechnician, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID.",
      });
    }

    const _id = new ObjectId(id);
    const booking = await db.collection("bookings").findOne({
      _id,
      technicianEmail: req.user.email,
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found.",
      });
    }

    if (booking.status !== "accepted") {
      return res.status(409).json({
        success: false,
        message: "Only accepted bookings can be started.",
      });
    }

    const result = await db.collection("bookings").updateOne(
      {
        _id,
        technicianEmail: req.user.email,
        status: "accepted",
      },
      {
        $set: {
          status: "in-progress",
          startedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(409).json({
        success: false,
        message: "Only accepted bookings can be started.",
      });
    }

    const updated = await db.collection("bookings").findOne({ _id });

    res.status(200).json({
      success: true,
      message: "Work started successfully.",
      booking: updated,
    });
  } catch (error) {
    console.error("Booking start failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to start booking.",
    });
  }
});

// Complete a booking (assigned technician only, "in-progress" ->
// "completed"). The status filter in the update keeps the transition
// atomic: a second concurrent request matches nothing and gets a 409.
router.patch("/:id/complete", verifyToken, verifyTechnician, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking ID.",
      });
    }

    const finalAmount = parseFinalAmount(req.body?.finalAmount);
    if (finalAmount === null) {
      return res.status(400).json({
        success: false,
        message: "Final amount must be a positive number.",
      });
    }

    const _id = new ObjectId(id);
    const booking = await db.collection("bookings").findOne({
      _id,
      technicianEmail: req.user.email,
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found.",
      });
    }

    if (booking.status !== "in-progress") {
      return res.status(409).json({
        success: false,
        message: "Only in-progress bookings can be completed.",
      });
    }

    const result = await db.collection("bookings").updateOne(
      {
        _id,
        technicianEmail: req.user.email,
        status: "in-progress",
      },
      {
        $set: {
          status: "completed",
          finalAmount,
          completedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(409).json({
        success: false,
        message: "Only in-progress bookings can be completed.",
      });
    }

    const updated = await db.collection("bookings").findOne({ _id });

    res.status(200).json({
      success: true,
      message: "Booking completed successfully.",
      booking: updated,
    });
  } catch (error) {
    console.error("Booking completion failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to complete booking.",
    });
  }
});

export default router;
