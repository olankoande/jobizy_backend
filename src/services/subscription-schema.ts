/**
 * Colonnes nécessaires à la synchronisation des abonnements Stripe.
 * Additif et idempotent : n'ajoute que ce qui manque.
 */
import { clearColumnCache, execute, queryOne } from "../core/db";

let schemaPromise: Promise<void> | null = null;

async function columnInfo(table: string, column: string) {
  return queryOne<{ COLUMN_TYPE: string; IS_NULLABLE: string; COLUMN_DEFAULT: string | null }>(
    `SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column],
  );
}

async function addColumn(table: string, column: string, definition: string) {
  if (await columnInfo(table, column)) return;
  await execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

async function ensureStatusValues() {
  const info = await columnInfo("subscriptions", "status");
  if (!info || !info.COLUMN_TYPE.startsWith("enum(")) return;
  const current = info.COLUMN_TYPE.slice(5, -1)
    .split(",")
    .map((item) => item.trim().replace(/^'|'$/g, ""));
  const wanted = ["inactive", "active", "trial", "past_due", "cancelled", "expired"];
  const missing = wanted.filter((value) => !current.includes(value));
  if (missing.length === 0) return;
  const next = [...current, ...missing].map((value) => `'${value}'`).join(",");
  const nullable = info.IS_NULLABLE === "YES" ? "NULL" : "NOT NULL";
  const defaultValue = info.COLUMN_DEFAULT != null && info.COLUMN_DEFAULT.toUpperCase() !== "NULL" ? ` DEFAULT '${info.COLUMN_DEFAULT.replace(/^'|'$/g, "")}'` : "";
  await execute(`ALTER TABLE subscriptions MODIFY COLUMN status ENUM(${next}) ${nullable}${defaultValue}`);
}

async function runMigration() {
  await addColumn("subscriptions", "stripe_subscription_id", "VARCHAR(255) NULL");
  await addColumn("subscriptions", "stripe_checkout_session_id", "VARCHAR(255) NULL");
  await addColumn("subscriptions", "cancel_at_period_end", "TINYINT(1) NOT NULL DEFAULT 0");
  await ensureStatusValues();
  clearColumnCache();
}

export function ensureSubscriptionSchema() {
  if (!schemaPromise) {
    schemaPromise = runMigration().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}
