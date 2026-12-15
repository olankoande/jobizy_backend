import bcrypt from "bcryptjs";
import { createHash, timingSafeEqual } from "crypto";
import { execute, queryOne } from "./db";

const BCRYPT_ROUNDS = 12;
const BCRYPT_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/u;
const MIN_HASH_COLUMN_LENGTH = 60;

export function isPasswordHash(value: string | null | undefined) {
  return typeof value === "string" && BCRYPT_PATTERN.test(value);
}

export function hashPassword(plain: string) {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

function constantTimeEquals(a: string, b: string) {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right);
}

/**
 * Checks a password against the stored value. Stored values are bcrypt hashes; legacy rows that still
 * hold the password in clear text are accepted once and then flagged so the caller can rehash them.
 */
export async function verifyPassword(plain: string, stored: string | null | undefined) {
  if (!stored) {
    return { valid: false, needsRehash: false };
  }
  if (isPasswordHash(stored)) {
    return { valid: await bcrypt.compare(plain, stored), needsRehash: false };
  }
  const valid = constantTimeEquals(plain, stored);
  return { valid, needsRehash: valid };
}

/**
 * bcrypt hashes are 60 characters long: widen users.password_hash if an older schema made it shorter,
 * so a hash is never silently truncated (which would lock the account out).
 */
export async function ensurePasswordHashColumn() {
  const column = await queryOne<{ max_length: number | null; is_nullable: string }>(
    `SELECT CHARACTER_MAXIMUM_LENGTH AS max_length, IS_NULLABLE AS is_nullable
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'users'
        AND COLUMN_NAME = 'password_hash'`,
  );
  if (!column || column.max_length === null || column.max_length >= MIN_HASH_COLUMN_LENGTH) {
    return;
  }
  await execute(
    `ALTER TABLE users MODIFY password_hash VARCHAR(255) ${column.is_nullable === "YES" ? "NULL" : "NOT NULL"}`,
  );
  console.log("[startup] users.password_hash widened to VARCHAR(255)");
}

export async function upgradeLegacyPassword(userId: string, plain: string) {
  const hash = await hashPassword(plain);
  // Only replace the row if it still holds the clear-text value we just verified.
  await execute(`UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?`, [hash, userId, plain]);
}
