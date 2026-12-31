import { betterAuth } from "better-auth";
import { MongoClient } from "mongodb";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { APIError } from "better-auth/api";

const client = new MongoClient(process.env.MONGODB_URI);
const db = client.db("fixmate");

export const auth = betterAuth({
  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  plugins: [jwt()],

  database: mongodbAdapter(db, {
    client,
  }),

  emailAndPassword: {
    enabled: true,
  },

  user: {
    additionalFields: {
      role: {
        type: "string",
        required: true,
        defaultValue: "customer",
        input: true,
      },
      phone: {
        type: "string",
        required: false,
      },
      area: {
        type: "string",
        required: false,
      },
      bio: {
        type: "string",
        required: false,
      },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          console.log("BEFORE HOOK ROLE:", user.role);
          const role = user.role || "customer";

          if (!["customer", "technician"].includes(role)) {
            throw new APIError("BAD_REQUEST", {
              message: "Invalid signup role",
            });
          }
          console.log("SAVING ROLE:", role);
          return {
            data: {
              ...user,
              role,
            },
          };
        },
      },
    },
  },
});
