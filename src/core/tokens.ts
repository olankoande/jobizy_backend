import jwt, { SignOptions } from "jsonwebtoken";

const ISSUER = "jobizy-api";
const PLACEHOLDER_PREFIX = "change-me";
const MIN_SECRET_LENGTH = 32;
const DEV_FALLBACK_ACCESS = "jobizy-dev-only-access-secret-not-for-production";
const DEV_FALLBACK_REFRESH = "jobizy-dev-only-refresh-secret-not-for-production";

type TokenType = "access" | "refresh";

const RECEIPT_TOKEN_TYPE = "receipt";

type JobizyTokenPayload = {
  sub: string;
  typ: TokenType;
};

function isProduction() {
  return process.env.NODE_ENV === "production";
}

function isUsableSecret(value: string | undefined): value is string {
  return Boolean(value && value.length >= MIN_SECRET_LENGTH && !value.startsWith(PLACEHOLDER_PREFIX));
}

function secretFor(type: TokenType) {
  const value = type === "access" ? process.env.JWT_ACCESS_SECRET?.trim() : process.env.JWT_REFRESH_SECRET?.trim();
  if (isUsableSecret(value)) {
    return value;
  }
  if (isProduction()) {
    throw new Error(
      `JWT_${type.toUpperCase()}_SECRET must be set to a random value of at least ${MIN_SECRET_LENGTH} characters in production`,
    );
  }
  return type === "access" ? DEV_FALLBACK_ACCESS : DEV_FALLBACK_REFRESH;
}

function expiresInFor(type: TokenType): SignOptions["expiresIn"] {
  const raw = type === "access" ? process.env.JWT_ACCESS_EXPIRES_IN : process.env.JWT_REFRESH_EXPIRES_IN;
  const fallback = type === "access" ? "7d" : "30d";
  const value = raw?.trim() || fallback;
  return (/^\d+$/u.test(value) ? Number(value) : value) as SignOptions["expiresIn"];
}

/**
 * Fails fast at startup when the signing secrets are missing or still placeholders in production,
 * instead of serving requests that could never be authenticated.
 */
export function assertTokenConfig() {
  secretFor("access");
  secretFor("refresh");
  if (!isProduction()) {
    for (const type of ["access", "refresh"] as const) {
      const value = type === "access" ? process.env.JWT_ACCESS_SECRET : process.env.JWT_REFRESH_SECRET;
      if (!isUsableSecret(value?.trim())) {
        console.warn(`[config] WARNING: JWT_${type.toUpperCase()}_SECRET is not set; using a development-only secret.`);
      }
    }
  }
}

function sign(userId: string, type: TokenType) {
  return jwt.sign({ typ: type } satisfies Omit<JobizyTokenPayload, "sub">, secretFor(type), {
    algorithm: "HS256",
    expiresIn: expiresInFor(type),
    issuer: ISSUER,
    subject: userId,
  });
}

function verify(token: string, type: TokenType): string | null {
  try {
    const payload = jwt.verify(token, secretFor(type), { algorithms: ["HS256"], issuer: ISSUER });
    if (typeof payload !== "object" || payload === null) return null;
    const { sub, typ } = payload as Partial<JobizyTokenPayload>;
    if (typ !== type || typeof sub !== "string" || !sub) return null;
    return sub;
  } catch {
    return null;
  }
}

export function verifyAccessToken(token: string) {
  return verify(token, "access");
}

export function verifyRefreshToken(token: string) {
  return verify(token, "refresh");
}

/** Lien temporaire vers un seul reçu : ce jeton ne donne accès à rien d'autre. */
export function signReceiptToken(receiptId: string, expiresIn: "12h" | "30d") {
  return jwt.sign({ typ: RECEIPT_TOKEN_TYPE }, secretFor("access"), {
    algorithm: "HS256",
    expiresIn,
    issuer: ISSUER,
    subject: receiptId,
  });
}

export function verifyReceiptToken(token: string): string | null {
  try {
    const payload = jwt.verify(token, secretFor("access"), { algorithms: ["HS256"], issuer: ISSUER });
    if (typeof payload !== "object" || payload.typ !== RECEIPT_TOKEN_TYPE) return null;
    return payload.sub ?? null;
  } catch {
    return null;
  }
}

/** Response shape kept identical to the previous one so the web and admin clients keep working. */
export function issueSession(userId: string) {
  const accessToken = sign(userId, "access");
  const decoded = jwt.decode(accessToken) as { exp?: number; iat?: number } | null;
  const expires = decoded?.exp && decoded.iat ? decoded.exp - decoded.iat : 3600;
  return {
    access_token: accessToken,
    refresh_token: sign(userId, "refresh"),
    expires,
  };
}
