import express from "express";
import { ObjectId } from "mongodb";
import { verifyToken } from "../middleware/verifyToken.js";
import { verifyTechnician } from "../middleware/verifyRole.js";

const router = express.Router();

// Canonical service categories enforced on both create and update.
export const ALLOWED_CATEGORIES = [
  "smartphone",
  "laptop-pc",
  "ac",
  "refrigerator",
  "tv",
  "washing-machine",
  "electrical",
];

// The service fields a technician may write. Approval and ownership fields
// (approvalStatus, isAvailable, technician*) are never taken from the body.
const SERVICE_FIELDS = [
  "title",
  "category",
  "description",
  "image",
  "basePrice",
  "estimatedDuration",
  "serviceMode",
  "serviceArea",
];

function asText(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

// Shared validation for the create/update payload. Returns either
// `{ value }` with the cleaned fields or `{ message }` with a 400 message.
function validateServicePayload(body = {}) {
  const value = {
    title: asText(body.title),
    category: asText(body.category),
    description: asText(body.description),
    image: asText(body.image),
    basePrice: asText(body.basePrice),
    estimatedDuration: asText(body.estimatedDuration),
    serviceMode: asText(body.serviceMode),
    serviceArea: asText(body.serviceArea),
  };

  if (
    !value.title ||
    !value.category ||
    !value.description ||
    !value.image ||
    !value.basePrice ||
    !value.estimatedDuration ||
    !value.serviceMode ||
    !value.serviceArea
  ) {
    return { message: "Please provide all required service information." };
  }

  if (!ALLOWED_CATEGORIES.includes(value.category)) {
    return {
      message: `Category must be one of: ${ALLOWED_CATEGORIES.join(", ")}.`,
    };
  }

  const price = Number(value.basePrice);
  const duration = Number(value.estimatedDuration);

  if (!Number.isFinite(price) || price <= 0) {
    return { message: "Price and duration must be greater than zero." };
  }

  // Durations are free text ("1-2 hours"); only reject a numeric value that
  // is explicitly zero or negative.
  if (Number.isFinite(duration) && duration <= 0) {
    return { message: "Price and duration must be greater than zero." };
  }

  return { value: { ...value, basePrice: price } };
}

// Ownership always comes from the verified JWT, never from the body or the
// query string, so a technician can only ever see their own listings.
function ownedServiceQuery(req) {
  return { technicianEmail: req.user.email };
}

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

// The signed-in technician's own listings — every approval status and both
// availability states, newest first. Registered before GET /:id so "mine"
// is never treated as an id.
router.get("/mine", verifyToken, verifyTechnician, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const services = await db
      .collection("services")
      .find(ownedServiceQuery(req))
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      count: services.length,
      services,
    });
  } catch (error) {
    console.error("Failed to fetch technician services:", error);

    res.status(500).json({
      success: false,
      message: "Failed to fetch your services.",
    });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const db = req.app.locals.db;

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

// Create a new service (Technician only). New listings always start as
// pending: only an admin can move them to approved.
router.post("/", verifyToken, verifyTechnician, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const validated = validateServicePayload(req.body);
    if (validated.message) {
      return res.status(400).json({
        success: false,
        message: validated.message,
      });
    }

    const service = {
      ...validated.value,

      technicianName: req.user.name,
      technicianEmail: req.user.email,

      approvalStatus: "pending",
      isAvailable: true,
      createdAt: new Date(),
    };

    const result = await db.collection("services").insertOne(service);

    res.status(201).json({
      success: true,
      message: "Service created successfully. Waiting for admin approval.",
      service: {
        _id: result.insertedId,
        ...service,
      },
    });
  } catch (error) {
    console.error("Service creation failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to create service.",
    });
  }
});

// Update a service's details (owner only). Any real change sends the
// listing back to "pending" so an admin re-approves it before customers
// can see it again.
router.patch("/:id", verifyToken, verifyTechnician, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID.",
      });
    }

    const _id = new ObjectId(id);
    const existing = await db
      .collection("services")
      .findOne({ _id, ...ownedServiceQuery(req) });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Service not found.",
      });
    }

    const updates = {};
    for (const field of SERVICE_FIELDS) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        success: false,
        message: "No service details provided.",
      });
    }

    const validated = validateServicePayload({ ...existing, ...updates });
    if (validated.message) {
      return res.status(400).json({
        success: false,
        message: validated.message,
      });
    }

    const next = validated.value;
    const changed = {};
    for (const [field, value] of Object.entries(next)) {
      if (existing[field] !== value) changed[field] = value;
    }

    if (Object.keys(changed).length === 0) {
      return res.status(200).json({
        success: true,
        message: "No changes to save.",
        service: existing,
      });
    }

    await db.collection("services").updateOne(
      { _id, ...ownedServiceQuery(req) },
      {
        $set: {
          ...changed,
          approvalStatus: "pending",
          updatedAt: new Date(),
        },
      }
    );

    const service = await db
      .collection("services")
      .findOne({ _id, ...ownedServiceQuery(req) });

    res.status(200).json({
      success: true,
      message: "Service updated. Waiting for admin approval.",
      service,
    });
  } catch (error) {
    console.error("Service update failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to update service.",
    });
  }
});

// Toggle availability (owner only). Availability is not a detail change, so
// the approval status is left untouched.
router.patch("/:id/availability", verifyToken, verifyTechnician, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID.",
      });
    }

    const isAvailable = req.body?.isAvailable;
    if (typeof isAvailable !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "isAvailable must be true or false.",
      });
    }

    const _id = new ObjectId(id);
    const existing = await db
      .collection("services")
      .findOne({ _id, ...ownedServiceQuery(req) });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Service not found.",
      });
    }

    await db.collection("services").updateOne(
      { _id, ...ownedServiceQuery(req) },
      { $set: { isAvailable, updatedAt: new Date() } }
    );

    const service = await db
      .collection("services")
      .findOne({ _id, ...ownedServiceQuery(req) });

    res.status(200).json({
      success: true,
      message: isAvailable
        ? "Service marked as available."
        : "Service marked as unavailable.",
      service,
    });
  } catch (error) {
    console.error("Service availability update failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to update availability.",
    });
  }
});

// Delete a service (owner only).
router.delete("/:id", verifyToken, verifyTechnician, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid service ID.",
      });
    }

    const _id = new ObjectId(id);
    const result = await db
      .collection("services")
      .deleteOne({ _id, ...ownedServiceQuery(req) });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Service not found.",
      });
    }

    res.status(200).json({
      success: true,
      message: "Service deleted.",
    });
  } catch (error) {
    console.error("Service deletion failed:", error);

    res.status(500).json({
      success: false,
      message: "Failed to delete service.",
    });
  }
});

export default router;
