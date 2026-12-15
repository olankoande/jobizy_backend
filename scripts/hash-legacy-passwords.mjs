// Hashes every password still stored in clear text in users.password_hash (bcrypt, 12 rounds).
//
// Accounts keep working without this script: a clear-text password is upgraded the first time its owner
// logs in. Run it to remove every remaining clear-text password at once.
//
//   node scripts/hash-legacy-passwords.mjs                          -> dry run, nothing is written
//   node scripts/hash-legacy-passwords.mjs --apply --backup-done    -> hashes the passwords
//
// In production, back up the database first (Coolify backup or mysqldump) and only then pass --backup-done.
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import mysql from "mysql2/promise";

const BCRYPT_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/u;
const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const env = {};
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    env[line.slice(0, eq).trim()] = value;
  }
  return env;
}

const env = { ...loadEnvFile(path.resolve(process.cwd(), ".env")), ...process.env };

if (apply && !args.has("--backup-done")) {
  console.error("Refusing to write: back up the database first, then re-run with --apply --backup-done.");
  process.exit(1);
}

const connection = await mysql.createConnection({
  host: env.DB_HOST || "127.0.0.1",
  port: Number(env.DB_PORT || 3306),
  user: env.DB_USER || "root",
  password: env.DB_PASSWORD || "",
  database: env.DB_NAME || "jobizy",
});

try {
  const [[column]] = await connection.query(
    `SELECT CHARACTER_MAXIMUM_LENGTH AS max_length, IS_NULLABLE AS is_nullable
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'password_hash'`,
  );
  if (!column) throw new Error("users.password_hash column not found");

  const [rows] = await connection.query(
    `SELECT id, email, password_hash FROM users WHERE password_hash IS NOT NULL AND password_hash <> ''`,
  );
  const legacy = rows.filter((row) => !BCRYPT_PATTERN.test(row.password_hash));
  console.log(`${rows.length} accounts with a password, ${legacy.length} still in clear text.`);

  if (!apply) {
    for (const row of legacy) console.log(`  would hash: ${row.email}`);
    console.log("Dry run only. Re-run with --apply --backup-done to hash them.");
    process.exit(0);
  }

  if (column.max_length !== null && column.max_length < 60) {
    await connection.query(
      `ALTER TABLE users MODIFY password_hash VARCHAR(255) ${column.is_nullable === "YES" ? "NULL" : "NOT NULL"}`,
    );
    console.log("users.password_hash widened to VARCHAR(255).");
  }

  let updated = 0;
  for (const row of legacy) {
    const hash = await bcrypt.hash(row.password_hash, 12);
    // Guarded on the old value so a concurrent login upgrade is never overwritten.
    const [result] = await connection.execute(
      `UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?`,
      [hash, row.id, row.password_hash],
    );
    updated += result.affectedRows;
  }
  console.log(`Hashed ${updated} password(s).`);
} finally {
  await connection.end();
}
