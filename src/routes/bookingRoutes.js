
import express from "express";
import { ObjectId } from "mongodb";
import { verifyToken } from "../middleware/verifyToken.js";
import { verifyCustomer } from "../middleware/verifyRole.js";

const router = express.Router();

// Create a new booking
router.post("/", verifyToken, verifyCustomer, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const {
      serviceId,
      customerPhone,
      address,
      preferredDate,
      problemDescription,
    } = req.body;

    if (
      !serviceId ||
      !customerPhone ||
      !address ||
      !preferredDate ||
      !problemDescription
    ) {
      return res.status(400).json({
        success: false,
        message: "Please provide all required booking information.",
      });
    }

    if (!ObjectId.isValid(serviceId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID.",
      });
    }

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

export default router;
