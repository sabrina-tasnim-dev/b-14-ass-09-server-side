import express from "express";
import cors from"cors";
import dotenv from "dotenv"
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectToMongoDB } from "./src/app/config/db.js";
import serviceRoutes from "./src/routes/serviceRoutes.js";
import bookingRoutes from "./src/routes/bookingRoutes.js";
import adminRoutes from "./src/routes/adminRoutes.js";
import paymentRoutes from "./src/routes/paymentRoutes.js";
import uploadRoutes from "./src/routes/uploadRoutes.js";


dotenv.config();

const app=express();
const PORT=process.env.PORT||5000;

const normalizeOrigin = (value) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
};

const allowedOrigins = new Set(["http://localhost:3000"]);
const configuredClientUrl = normalizeOrigin(process.env.CLIENT_URL);
if (configuredClientUrl) {
  allowedOrigins.add(configuredClientUrl);
}

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const normalized = normalizeOrigin(origin);
      if (normalized && allowedOrigins.has(normalized)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
  })
);

// Stripe verifies webhooks against the exact raw bytes that were sent, so this
// path is parsed as a Buffer before express.json() runs. It must stay above
// express.json(): body-parser skips a request whose body is already read.
app.use("/api/payments/webhook", express.raw({ type: "application/json" }));
app.use(express.json());

// Ensure MongoDB is connected before handling DB-backed routes (cold starts on Vercel).
const ensureDatabase = async (req, res, next) => {
  try {
    if (!app.locals.db) {
      app.locals.db = await connectToMongoDB();
    }
    next();
  } catch (error) {
    console.error("Database connection unavailable:", error?.message || error);
    res.status(503).json({
      success: false,
      message: "Database connection unavailable.",
    });
  }
};

app.use("/api/bookings", ensureDatabase, bookingRoutes);

app.use("/api/services", ensureDatabase, serviceRoutes);

app.use("/api/admin", ensureDatabase, adminRoutes);

app.use("/api/uploads", uploadRoutes);

app.use("/api/payments", ensureDatabase, paymentRoutes);

app.get("/",(req,res)=>{
    res.send("FixMate Backend is Running!")
});

const startServer=async()=>{
 try{
    const db= await connectToMongoDB();

   app.locals.db=db;

app.listen(PORT,()=>{
  console.log(`Server is running on port ${PORT}`);  
})
 }
catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
};

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (!process.env.VERCEL && isDirectRun) {
  startServer();
}

export default app;


