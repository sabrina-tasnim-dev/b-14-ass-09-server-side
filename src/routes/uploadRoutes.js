import express from "express";
import multer from "multer";
import { verifyToken } from "../middleware/verifyToken.js";

const router = express.Router();

const allowedTypes = ["image/jpeg", "image/png", "image/webp"];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    if (!allowedTypes.includes(file.mimetype)) {
      return callback(new Error("Only JPG, PNG and WebP images are allowed."));
    }
    callback(null, true);
  },
});

router.post("/image", verifyToken, (req, res) => {
  upload.single("image")(req, res, async (error) => {
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.code === "LIMIT_FILE_SIZE"
          ? "Image size must not exceed 5MB."
          : error.message,
      });
    }

    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: "Please select an image.",
        });
      }

      if (!process.env.IMGBB_API_KEY) {
        return res.status(500).json({
          success: false,
          message: "Image upload is not configured.",
        });
      }

      const formData = new FormData();
      formData.append("image", req.file.buffer.toString("base64"));

      const response = await fetch(
        `https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`,
        { method: "POST", body: formData }
      );

      const result = await response.json();

      if (!response.ok || !result.success) {
        console.error("ImgBB upload failed:", result);
        return res.status(502).json({
          success: false,
          message: "Image upload failed. Please try again.",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Image uploaded successfully.",
        imageUrl: result.data.url,
      });
    } catch (error) {
      console.error("Image upload error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to upload image.",
      });
    }
  });
});

export default router;
