import express from "express";
import { verifyToken } from "../middleware/verifyToken.js";
import { verifyTechnician } from "../middleware/verifyRole.js";

const router = express.Router();

// Get all approved and available services
router.get("/", async (req, res) => {
  try {
    const db = req.app.locals.db;

    const services = await db
      .collection("services")
      .find({
        approvalStatus: "approved",
        isAvailable: true,
      })
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      count: services.length,
      services,
    });
  } catch (error) {
    console.error("Failed to fetch services:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch services.",
    });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { ObjectId } = await import("mongodb");

    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID",
      });
    }

    const service = await db.collection("services").findOne({
      _id: new ObjectId(req.params.id),
      approvalStatus: "approved",
      isAvailable: true,
    });

    if (!service) {
      return res.status(404).json({
        success: false,
        message: "Service not found",
      });
    }

    res.status(200).json({
      success: true,
      service,
    });
  } catch (error) {
    console.error("Failed to fetch service:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch service",
    });
  }
});

export default router;
