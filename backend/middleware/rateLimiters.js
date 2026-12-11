import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { sendError } from "../utils/http.js";

const ONE_MINUTE_MS = 60 * 1000;
const FIFTEEN_MINUTES_MS = 15 * ONE_MINUTE_MS;

function ipKey(req) {
  return ipKeyGenerator(req.ip || req.socket?.remoteAddress || "0.0.0.0");
}

function userOrIpKey(scope) {
  return (req) =>
    req.user?.id ? `${scope}:user:${req.user.id}` : `${scope}:ip:${ipKey(req)}`;
}

/**
 * Builds the composite key used to track failed sign-in attempts per IP and username,
 * preventing one user's typos from locking out colleagues behind a shared office NAT.
 */
export function getLoginFailedKey(req) {
  const username =
    String(req.body?.username || "")
      .trim()
      .toLowerCase()
      .slice(0, 64) || "anonymous";
  return `login-fail:${ipKey(req)}:${username}`;
}

function createLimiter({
  windowMs,
  limit,
  identifier,
  message,
  keyGenerator,
  skip,
  skipSuccessfulRequests = false,
}) {
  return rateLimit({
    windowMs,
    limit,
    identifier,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    passOnStoreError: true,
    skipSuccessfulRequests,
    keyGenerator,
    skip: (req) => req.method === "OPTIONS" || Boolean(skip?.(req)),
    handler: (_req, res) => sendError(res, 429, message),
  });
}

// Health check probes (Docker / Kubernetes / load balancers)
export const healthLimiter = createLimiter({
  windowMs: ONE_MINUTE_MS,
  limit: 120,
  identifier: "health",
  keyGenerator: (req) => `health:${ipKey(req)}`,
  message: "Too many health check requests. Please slow down.",
});

// Pre-auth IP safety net: caps unauthenticated floods, 404 scans, and token-lookup spam
// while remaining high enough for multiple users behind a shared corporate NAT.
export const globalIpLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 1500,
  identifier: "global-ip",
  keyGenerator: (req) => `global:${ipKey(req)}`,
  skip: (req) => req.path === "/api/health",
  message: "Too many requests from this network. Please wait a moment and try again.",
});

// Auth endpoints
export const loginBurstLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 40,
  identifier: "login-burst",
  keyGenerator: (req) => `login-burst:${ipKey(req)}`,
  message: "Too many sign-in requests from this network. Please try again in 15 minutes.",
});

export const loginFailedLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 8,
  identifier: "login-failed",
  skipSuccessfulRequests: true,
  keyGenerator: getLoginFailedKey,
  message: "Too many sign-in attempts. Please try again in 15 minutes.",
});

export const logoutLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 60,
  identifier: "logout",
  keyGenerator: (req) => `logout:${ipKey(req)}`,
  message: "Too many sign-out requests. Please try again later.",
});

export const adminWriteLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 30,
  identifier: "admin-write",
  keyGenerator: userOrIpKey("admin-write"),
  message: "Too many administrator account changes. Please wait before trying again.",
});

// Authenticated API reads (covers initial hydration, navigation, and 60s dashboard polling)
export const readLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 600,
  identifier: "api-read",
  keyGenerator: userOrIpKey("read"),
  message: "Too many read requests. Please wait a moment and try again.",
});

// Authenticated API writes (sized for multi-operation Save Changes batches)
export const writeLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 120,
  identifier: "api-write",
  keyGenerator: userOrIpKey("write"),
  message: "Too many update requests. Please wait a moment before saving again.",
});

// Destructive or filesystem-tree company creation/deletion
export const companyLifecycleLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 30,
  identifier: "company-lifecycle",
  keyGenerator: userOrIpKey("company-lifecycle"),
  message: "Too many company creation or deletion requests. Please try again later.",
});

// Multipart uploads (runs before Multer memory buffering)
export const fileUploadLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 40,
  identifier: "file-upload",
  keyGenerator: userOrIpKey("file-upload"),
  message: "Too many file upload requests. Please wait a moment and try again.",
});

// File serving (separate bucket from JSON reads so PDF HEAD/GET/Range requests never starve UI data)
export const fileReadLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 600,
  identifier: "file-read",
  keyGenerator: userOrIpKey("file-read"),
  message: "Too many file requests. Please wait a moment and try again.",
});

// AI endpoints (external LLM cost + PDF parsing + DB/DOCX generation)
export const aiChatBurstLimiter = createLimiter({
  windowMs: ONE_MINUTE_MS,
  limit: 10,
  identifier: "ai-chat-burst",
  keyGenerator: userOrIpKey("ai-chat-burst"),
  message: "You are sending AI questions too quickly. Please wait a minute and try again.",
});

export const aiChatSustainedLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 40,
  identifier: "ai-chat",
  keyGenerator: userOrIpKey("ai-chat"),
  message: "AI chat rate limit reached. Please wait a few minutes before sending more questions.",
});

export const aiReportBurstLimiter = createLimiter({
  windowMs: ONE_MINUTE_MS,
  limit: 5,
  identifier: "ai-report-burst",
  keyGenerator: userOrIpKey("ai-report-burst"),
  message: "You are generating Word reports too quickly. Please wait a minute and try again.",
});

export const aiReportSustainedLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 15,
  identifier: "ai-report",
  keyGenerator: userOrIpKey("ai-report"),
  message: "AI report generation limit reached. Please try again in a few minutes.",
});
