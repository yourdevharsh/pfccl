import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, "..");

dotenv.config();
dotenv.config({ path: path.join(__dirname, ".env") });

function numberEnv(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseTrustProxy(value) {
  if (value === undefined || value === "") return false;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "false" || normalized === "0") return false;
  if (normalized === "true") return true;
  const numeric = Number(value);
  if (Number.isInteger(numeric) && numeric >= 0) return numeric;
  return String(value).trim();
}

export const config = {
  port: numberEnv(process.env.PORT, 3000),
  host: process.env.HOST || "0.0.0.0",
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  corsOrigin: process.env.CORS_ORIGIN || "http://localhost:1420,http://127.0.0.1:1420,http://localhost:5173,http://127.0.0.1:5173,tauri://localhost,https://tauri.localhost",
  maxFileSize: numberEnv(process.env.MAX_FILE_SIZE_MB, 50) * 1024 * 1024,
  storageRoot: path.resolve(backendRoot, process.env.STORAGE_ROOT || "./storage"),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, ""),
  databaseUrl: process.env.DATABASE_URL || "",
  jwtSecret: (process.env.JWT_SECRET || "").trim(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || "8h",
  jwtCookieMaxAgeMs: numberEnv(process.env.JWT_COOKIE_MAX_AGE_MS, 8 * 60 * 60 * 1000),
  jwtIssuer: process.env.JWT_ISSUER || "pfccl-repository",
  jwtAudience: process.env.JWT_AUDIENCE || "pfccl-web",
  isProduction: process.env.NODE_ENV === "production",
  groqApiKey: process.env.GROQ_API_KEY || "",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
  geminiModel: process.env.GEMINI_MODEL || "gemini-4-hydrogen",
  aiSystemPromptTokenLimit: numberEnv(process.env.AI_SYSTEM_PROMPT_TOKEN_LIMIT, 24000),
  aiMaxPdfCharsPerFile: numberEnv(process.env.AI_MAX_PDF_CHARS_PER_FILE, 80000),
  aiMaxElementChars: numberEnv(process.env.AI_MAX_ELEMENT_CHARS, 12000),
  aiMaxSelections: numberEnv(process.env.AI_MAX_SELECTIONS, 20),
  aiMaxMessages: numberEnv(process.env.AI_MAX_MESSAGES, 20),
  aiMaxMessageChars: numberEnv(process.env.AI_MAX_MESSAGE_CHARS, 12000),
};
