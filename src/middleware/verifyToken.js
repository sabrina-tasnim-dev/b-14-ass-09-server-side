
import { createRemoteJWKSet, jwtVerify } from "jose";

function normalizeAuthBaseURL(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

let cachedAuthBaseURL = null;
let cachedJWKS = null;

function getAuthConfig() {
  const authBaseURL = normalizeAuthBaseURL(process.env.BETTER_AUTH_URL);
  if (!authBaseURL) return null;

  if (authBaseURL !== cachedAuthBaseURL || !cachedJWKS) {
    cachedAuthBaseURL = authBaseURL;
    cachedJWKS = createRemoteJWKSet(new URL(`${authBaseURL}/api/auth/jwks`));
  }

  return { authBaseURL, jwks: cachedJWKS };
}

export const verifyToken = async (req, res, next) => {
  const authConfig = getAuthConfig();
  if (!authConfig) {
    return res.status(503).json({
      message: "Authentication service is not configured.",
    });
  }

  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).json({
      message: "Unauthorized: Token is required",
    });
  }

  const token = authHeader.split(" ")[1];

  try {
    const { payload } = await jwtVerify(token, authConfig.jwks, {
      issuer: authConfig.authBaseURL,
      audience: authConfig.authBaseURL,
    });

    req.user = {
      ...payload,
      id: payload.sub,
    };

    next();
  } catch (error) {
    return res.status(401).json({
      message: "Unauthorized: Invalid or expired token",
    });
  }
};
