import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, loadEnv } from "vite";
import jalvinPlugin from "@jalvin/vite-plugin";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const env = loadEnv("development", repoRoot, "");
const port = Number(process.env.ADMIN_PORT || env.ADMIN_PORT || 3002);

function findServiceAccountPath() {
  const envPath = (process.env.FIREBASE_SERVICE_ACCOUNT_PATH || env.FIREBASE_SERVICE_ACCOUNT_PATH || "").trim();
  if (envPath) {
    const resolved = path.isAbsolute(envPath) ? envPath : path.resolve(repoRoot, envPath);
    if (fs.existsSync(resolved)) return resolved;
  }

  const fixedCandidates = [
    path.join(repoRoot, "admin", "service-account.json"),
    path.join(repoRoot, "service-account.json"),
  ];
  for (const candidate of fixedCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  for (const dir of [path.join(repoRoot, "admin"), repoRoot]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.includes("firebase-adminsdk") && name.endsWith(".json")) {
        return path.join(dir, name);
      }
    }
  }
  return null;
}

let cachedToken = null;
let cachedTokenExpMs = 0;

function base64UrlEncode(input) {
  return Buffer.from(input).toString("base64url");
}

async function getGoogleAccessToken(serviceAccount) {
  const nowMs = Date.now();
  if (cachedToken && nowMs < cachedTokenExpMs - 60_000) {
    return cachedToken;
  }

  const tokenUri = serviceAccount.token_uri || "https://oauth2.googleapis.com/token";
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signature = crypto
    .createSign("RSA-SHA256")
    .update(signingInput)
    .sign(serviceAccount.private_key, "base64url");

  const assertion = `${signingInput}.${signature}`;
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google OAuth token exchange failed (${res.status}): ${errText}`);
  }

  const json = await res.json();
  cachedToken = json.access_token;
  cachedTokenExpMs = nowMs + (Number(json.expires_in || 3600) * 1000);
  return cachedToken;
}

function resolveDatabaseUrl(serviceAccount, requestedBaseUrl) {
  if (requestedBaseUrl && requestedBaseUrl.trim()) {
    return requestedBaseUrl.trim().replace(/\/+$/, "");
  }
  const freshEnv = loadEnv("development", repoRoot, "");
  const explicit = (
    freshEnv.VITE_FIREBASE_DATABASE_URL ||
    freshEnv.VITE_FIREBASE_RTDB_URL ||
    ""
  ).trim();
  if (explicit) return explicit.replace(/\/+$/, "");

  const projectId = (freshEnv.VITE_FIREBASE_PROJECT_ID || serviceAccount?.project_id || "").trim();
  if (projectId && !projectId.includes("YOUR_PROJECT_ID")) {
    return `https://${projectId}-default-rtdb.firebaseio.com`;
  }
  return "";
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(data));
}

function adminApiPlugin() {
  return {
    name: "wedding-admin-firebase-proxy",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url || "";
        if (!rawUrl.startsWith("/__admin_api/")) {
          next();
          return;
        }

        const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
        const pathname = parsedUrl.pathname;

        const keyPath = findServiceAccountPath();
        if (pathname === "/__admin_api/status" && req.method === "GET") {
          let email = "";
          if (keyPath) {
            try {
              const sa = JSON.parse(fs.readFileSync(keyPath, "utf8"));
              email = sa.client_email || "";
            } catch {}
          }
          sendJson(res, 200, {
            hasServiceAccount: Boolean(keyPath),
            serviceAccountFile: keyPath ? path.relative(repoRoot, keyPath) : "",
            serviceAccountEmail: email,
          });
          return;
        }

        if (!keyPath) {
          sendJson(res, 503, {
            code: "NO_SERVICE_ACCOUNT",
            error: "No Firebase Admin SDK service account JSON found in repo root or admin/.",
          });
          return;
        }

        try {
          const serviceAccount = JSON.parse(fs.readFileSync(keyPath, "utf8"));
          const requestedBase = parsedUrl.searchParams.get("baseUrl") || "";
          const dbUrl = resolveDatabaseUrl(serviceAccount, requestedBase);
          if (!dbUrl) {
            sendJson(res, 400, { error: "Firebase Realtime Database URL is not configured." });
            return;
          }

          const accessToken = await getGoogleAccessToken(serviceAccount);

          if (pathname === "/__admin_api/rsvps" && req.method === "GET") {
            const fbRes = await fetch(`${dbUrl}/rsvps.json`, {
              headers: { Authorization: `Bearer ${accessToken}` },
            });
            const text = await fbRes.text();
            res.statusCode = fbRes.status;
            res.setHeader("Content-Type", "application/json");
            res.end(text);
            return;
          }

          if (pathname.startsWith("/__admin_api/rsvps/") && req.method === "DELETE") {
            const id = pathname.slice("/__admin_api/rsvps/".length);
            const fbRes = await fetch(`${dbUrl}/rsvps/${encodeURIComponent(decodeURIComponent(id))}.json`, {
              method: "DELETE",
              headers: { Authorization: `Bearer ${accessToken}` },
            });
            const text = await fbRes.text();
            res.statusCode = fbRes.status;
            res.setHeader("Content-Type", "application/json");
            res.end(text || "null");
            return;
          }

          sendJson(res, 404, { error: "Unknown admin API route" });
        } catch (err) {
          sendJson(res, 500, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },
  };
}

const server = await createServer({
  configFile: false,
  root: repoRoot,
  server: {
    host: "127.0.0.1",
    port,
  },
  plugins: [
    adminApiPlugin(),
    jalvinPlugin({
      entry: {
        file: "admin/src/main.jalvin",
        component: "RsvpAdminApp",
        title: "Nao & Calvin — RSVP Dashboard (Local Only)",
      },
    }),
    {
      name: "jalvin-react-blocker",
      resolveId(id) {
        if (id === "virtual:forbidden-react") return id;
        return null;
      },
      load(id) {
        if (id === "virtual:forbidden-react") {
          return "export default {}; export const createElement = () => { throw new Error('React is forbidden in Jalvin projects'); };";
        }
        return null;
      },
    },
  ],
  optimizeDeps: {
    exclude: ["@jalvin/runtime", "@jalvin/ui", "@jalvin/compiler", "react", "react-dom"],
  },
  esbuild: {
    jsxFactory: "jalvinCreateElement",
    jsxFragment: "Fragment",
    define: {
      "process.env.NODE_ENV": JSON.stringify("development"),
    },
  },
  resolve: {
    alias: {
      admin: path.resolve(repoRoot, "admin"),
      src: path.resolve(repoRoot, "src"),
      react: "virtual:forbidden-react",
      "react-dom": "virtual:forbidden-react",
    },
    extensions: [".jalvin", ".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"],
  },
});

await server.listen();

const detectedKey = findServiceAccountPath();
console.log("\n  Nao & Calvin — Local RSVP Dashboard");
console.log("  (Local only — uses project .env, excluded from GitHub Pages builds)");
if (detectedKey) {
  console.log(`  Auth: Firebase Admin SDK service account (${path.relative(repoRoot, detectedKey)})\n`);
} else {
  console.log("  Auth: Drop your Firebase Admin SDK JSON into admin/ (or repo root) to read locked databases.\n");
}
server.printUrls();
