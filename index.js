import express from "express";
import cors from"cors";
import dotenv from "dotenv"
import { connectToMongoDB } from "./api/src/config/db.js";

dotenv.config();

const app=express();

const PORT=process.env.PORT||5000;

app.use(cors());
app.use(express.json());

app.get("/",(req,res)=>{
    res.send("FixMate Backend is Running!")
});

const startServer=async()=>{
    await connectToMongoDB();

app.listen(PORT,()=>{
  console.log(`Server is running on port ${PORT}`);  
})
};
startServer();


