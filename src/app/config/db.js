import { MongoClient } from 'mongodb';
import 'dotenv/config'

const DB_NAME = "fixmate";

let client = null;
let dbInstance = null;
let connectionPromise = null;

export async function connectToMongoDB() {
  if (dbInstance) {
    return dbInstance;
  }

  if (!connectionPromise) {
    const uri = process.env.MONGODB_URI;
    if (!uri) {
      throw new Error("MONGODB_URI is not configured.");
    }

    client = new MongoClient(uri);
    connectionPromise = client
      .connect()
      .then(() => {
        console.log("You successfully connected to MongoDB!");
        dbInstance = client.db(DB_NAME);
        return dbInstance;
      })
      .catch(async (err) => {
        console.error("MongoDB connection failed:", err);
        connectionPromise = null;
        if (client) {
          await client.close().catch(() => {});
          client = null;
        }
        throw err;
      });
  }

  return connectionPromise;
}

// Call this only when your application terminates
export async function disconnectFromMongoDB() {
  if (client) {
    await client.close();
  }
  client = null;
  dbInstance = null;
  connectionPromise = null;
}