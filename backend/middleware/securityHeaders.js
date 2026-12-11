import helmet from "helmet";
import { config } from "../config.js";

const FILE_ROUTE_PATTERN = /^\/(?:api\/)?files(?:\/|$)/;

function getAllowedFrameAncestors() {
  if (config.corsOrigin === "*") {
    return ["'self'", "https:", "http:", "tauri:"];
  }

  const configured = config.corsOrigin
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  const devOrigins = config.isProduction
    ? []
    : [
        "http://localhost:*",
        "http://127.0.0.1:*",
        "http://[::1]:*",
        "tauri:",
        "https://tauri.localhost",
        "http://tauri.localhost",
      ];

  return Array.from(new Set(["'self'", ...configured, ...devOrigins]));
}

/**
 * Builds Helmet middleware for JSON API responses and inline/downloadable
 * repository file responses without blocking cross-origin PDF iframes.
 */
export function securityHeaders() {
  const sharedOptions = {
    // Frontend may run on a separate origin (Vite port 1420, Tauri webview, or separate host).
    crossOriginResourcePolicy: { policy: "cross-origin" },
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: "no-referrer" },
    // Enable HSTS only in production so local HTTP/LAN development is never forced to HTTPS.
    strictTransportSecurity: config.isProduction
      ? { maxAge: 15_552_000, includeSubDomains: true }
      : false,
    xContentTypeOptions: true,
    xDnsPrefetchControl: { allow: false },
    xDownloadOptions: true,
    xPermittedCrossDomainPolicies: { permittedPolicies: "none" },
    xPoweredBy: true,
    originAgentCluster: true,
  };

  const apiHelmet = helmet({
    ...sharedOptions,
    xFrameOptions: { action: "deny" },
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
  });

  const fileHelmet = helmet({
    ...sharedOptions,
    // PDFViewer embeds repository files in an <iframe> from the frontend origin;
    // CSP frame-ancestors enforces which origins may embed them.
    xFrameOptions: false,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'none'"],
        objectSrc: ["'self'", "blob:"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: getAllowedFrameAncestors(),
      },
    },
  });

  return (req, res, next) => {
    const middleware = FILE_ROUTE_PATTERN.test(req.path) ? fileHelmet : apiHelmet;
    return middleware(req, res, next);
  };
}
