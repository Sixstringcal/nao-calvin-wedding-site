function getEnv(): Record<string, string | undefined> {
  try {
    return ((import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {});
  } catch {
    return {};
  }
}

export function getFirebaseRtdbUrlFromEnv(): string {
  const env = getEnv();
  const explicit = (
    env.VITE_FIREBASE_DATABASE_URL ||
    env.VITE_FIREBASE_RTDB_URL ||
    ""
  ).trim();
  if (explicit.length > 0) {
    return explicit;
  }

  const projectId = (env.VITE_FIREBASE_PROJECT_ID || "").trim();
  if (projectId.length > 0 && !projectId.includes("YOUR_PROJECT_ID")) {
    return `https://${projectId}-default-rtdb.firebaseio.com`;
  }

  return "";
}

export function getFirebaseAuthTokenFromEnv(): string {
  const env = getEnv();
  return (env.VITE_FIREBASE_DB_AUTH_TOKEN || "").trim();
}
