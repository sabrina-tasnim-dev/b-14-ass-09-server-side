import express from "express";
import cors from"cors";
import dotenv from "dotenv"
import { connectToMongoDB } from "./src/app/config/db.js";
import serviceRoutes from "./src/routes/serviceRoutes.js";
import bookingRoutes from "./src/routes/bookingRoutes.js";
import adminRoutes from "./src/routes/adminRoutes.js";
import paymentRoutes from "./src/routes/paymentRoutes.js";
import uploadRoutes from "./src/routes/uploadRoutes.js";


dotenv.config();

const app=express();
const PORT=process.env.PORT||5000;

app.use(cors(
  {
    origin: "http://localhost:3000",
    credentials: true,
  }
));

// Stripe verifies webhooks against the exact raw bytes that were sent, so this
// path is parsed as a Buffer before express.json() runs. It must stay above
// express.json(): body-parser skips a request whose body is already read.
app.use("/api/payments/webhook", express.raw({ type: "application/json" }));
app.use(express.json());

app.use("/api/bookings", bookingRoutes);

app.use("/api/services",serviceRoutes)

app.use("/api/admin", adminRoutes);

app.use("/api/uploads", uploadRoutes);

app.use("/api/payments", paymentRoutes);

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
startServer();


