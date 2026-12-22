/**
 * Schéma des services à prix fixe (catalogue de prestations, commandes payées
 * à la réservation, commissions et versements aux prestataires).
 *
 * Toutes les modifications sont additives et idempotentes : nouvelles tables,
 * nouvelles colonnes nullables ou avec valeur par défaut, valeurs d'enum en plus.
 * Le mode devis existant continue de fonctionner sans changement.
 */
import { clearColumnCache, execute, query, queryOne } from "../core/db";

let schemaPromise: Promise<void> | null = null;

async function columnType(table: string, column: string) {
  const row = await queryOne<{ COLUMN_TYPE: string }>(
    `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column],
  );
  return row?.COLUMN_TYPE ?? null;
}

async function addColumn(table: string, column: string, definition: string) {
  if ((await columnType(table, column)) !== null) return;
  await execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

async function ensureEnumValues(table: string, column: string, values: string[], definitionSuffix: string) {
  const type = await columnType(table, column);
  if (!type || !type.startsWith("enum(")) return;
  const current = type
    .slice(5, -1)
    .split(",")
    .map((item) => item.trim().replace(/^'|'$/g, ""));
  const missing = values.filter((value) => !current.includes(value));
  if (missing.length === 0) return;
  const next = [...current, ...missing].map((value) => `'${value}'`).join(",");
  await execute(`ALTER TABLE ${table} MODIFY COLUMN ${column} ENUM(${next}) ${definitionSuffix}`);
}

async function runMigration() {
  // Correctif : le code crée les offres avec le statut 'sent', absent de l'enum en base.
  await ensureEnumValues("quotes", "status", ["sent"], "NOT NULL DEFAULT 'submitted'");

  // ── Catalogue ────────────────────────────────────────────────────────────
  await addColumn("services", "pricing_mode", "ENUM('quote','fixed') NOT NULL DEFAULT 'quote'");
  await addColumn("services", "travel_fee_cents", "INT UNSIGNED NULL");
  await addColumn("services", "requires_license", "TINYINT(1) NOT NULL DEFAULT 0");
  await addColumn("services", "urgent_allowed", "TINYINT(1) NOT NULL DEFAULT 1");
  await addColumn("services", "pricing_note", "TEXT NULL");
  await addColumn("categories", "commission_bps_override", "INT UNSIGNED NULL");

  await execute(`
    CREATE TABLE IF NOT EXISTS service_items (
      id CHAR(36) NOT NULL,
      service_id CHAR(36) NOT NULL,
      name VARCHAR(255) NOT NULL,
      slug VARCHAR(255) NOT NULL,
      description TEXT NULL,
      image_url TEXT NULL,
      unit_label VARCHAR(100) NOT NULL DEFAULT 'Unité',
      unit_price_cents INT UNSIGNED NOT NULL,
      min_quantity INT UNSIGNED NOT NULL DEFAULT 1,
      max_quantity INT UNSIGNED NULL,
      quantity_step INT UNSIGNED NOT NULL DEFAULT 1,
      status ENUM('active','inactive') NOT NULL DEFAULT 'active',
      sort_order INT NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_service_items_slug (slug),
      KEY idx_service_items_service (service_id, status, sort_order)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // ── Réglages de tarification (une seule ligne, id = 1) ──────────────────
  await execute(`
    CREATE TABLE IF NOT EXISTS pricing_settings (
      id INT NOT NULL DEFAULT 1,
      fixed_orders_enabled TINYINT(1) NOT NULL DEFAULT 1,
      provider_commission_bps INT UNSIGNED NOT NULL DEFAULT 1500,
      client_service_fee_bps INT UNSIGNED NOT NULL DEFAULT 400,
      travel_base_fee_cents INT UNSIGNED NOT NULL DEFAULT 1500,
      travel_included_km INT UNSIGNED NOT NULL DEFAULT 15,
      travel_per_km_cents INT UNSIGNED NOT NULL DEFAULT 100,
      travel_margin_bps INT UNSIGNED NOT NULL DEFAULT 1500,
      urgent_surcharge_bps INT UNSIGNED NOT NULL DEFAULT 3000,
      selection_window_hours INT UNSIGNED NOT NULL DEFAULT 24,
      full_refund_hours_before INT UNSIGNED NOT NULL DEFAULT 24,
      late_cancel_refund_bps INT UNSIGNED NOT NULL DEFAULT 5000,
      payout_delay_hours INT UNSIGNED NOT NULL DEFAULT 48,
      stripe_tax_enabled TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await execute(`INSERT IGNORE INTO pricing_settings (id) VALUES (1)`);

  // ── Commande ─────────────────────────────────────────────────────────────
  await addColumn("requests", "pricing_mode", "ENUM('quote','fixed') NOT NULL DEFAULT 'quote'");
  await addColumn("requests", "address_line", "VARCHAR(255) NULL");
  await addColumn("requests", "postal_code", "VARCHAR(20) NULL");
  await addColumn("requests", "distance_km", "DECIMAL(6,2) NULL");
  await addColumn("requests", "subtotal_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "urgent_surcharge_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "travel_fee_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "client_service_fee_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "discount_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "tax_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "total_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "commission_rate_bps", "INT UNSIGNED NULL");
  await addColumn("requests", "commission_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "travel_margin_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "provider_payout_cents", "INT UNSIGNED NULL");
  await addColumn("requests", "order_payment_id", "CHAR(36) NULL");
  await addColumn("requests", "selection_deadline_at", "DATETIME NULL");

  // Images du catalogue, stockees en base pour survivre aux redeploiements.
  await execute(`
    CREATE TABLE IF NOT EXISTS media_files (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      filename VARCHAR(255) NOT NULL,
      mime_type VARCHAR(100) NOT NULL,
      size_bytes INT UNSIGNED NOT NULL,
      data MEDIUMBLOB NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await execute(`
    CREATE TABLE IF NOT EXISTS request_items (
      id CHAR(36) NOT NULL,
      request_id CHAR(36) NOT NULL,
      service_item_id CHAR(36) NOT NULL,
      name_snapshot VARCHAR(255) NOT NULL,
      unit_label_snapshot VARCHAR(100) NOT NULL,
      unit_price_cents INT UNSIGNED NOT NULL,
      quantity INT UNSIGNED NOT NULL,
      line_total_cents INT UNSIGNED NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_request_items_request (request_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await addColumn("quotes", "is_fixed_price", "TINYINT(1) NOT NULL DEFAULT 0");

  // ── Mission, commission et versement ─────────────────────────────────────
  await addColumn("missions", "agreed_price_cents", "INT UNSIGNED NULL");
  await addColumn("missions", "commission_rate_bps", "INT UNSIGNED NULL");
  await addColumn("missions", "commission_cents", "INT UNSIGNED NULL");
  await addColumn("missions", "provider_payout_cents", "INT UNSIGNED NULL");
  await addColumn(
    "missions",
    "payout_status",
    "ENUM('not_applicable','pending','transferred','blocked','cancelled') NOT NULL DEFAULT 'not_applicable'",
  );
  await addColumn("missions", "stripe_transfer_id", "VARCHAR(255) NULL");
  await addColumn("missions", "payout_at", "DATETIME NULL");
  await addColumn("missions", "payout_error", "VARCHAR(500) NULL");
  await addColumn("missions", "payout_attempts", "INT UNSIGNED NOT NULL DEFAULT 0");
  await addColumn("missions", "payout_reversal_pending", "TINYINT(1) NOT NULL DEFAULT 0");
  await addColumn("missions", "payout_dispute_hold", "TINYINT(1) NOT NULL DEFAULT 0");

  // ── Paiements ────────────────────────────────────────────────────────────
  await ensureEnumValues("payments", "payment_type", ["service_order", "client_subscription"], "NOT NULL");
  await addColumn("payments", "refunded_amount_cents", "INT UNSIGNED NOT NULL DEFAULT 0");
  // Remboursement demandé mais pas encore confirmé par Stripe (réessayé par la tâche périodique).
  await addColumn("payments", "refund_target_cents", "INT UNSIGNED NULL");
  await addColumn("payments", "refund_reason", "VARCHAR(255) NULL");
  await addColumn("payments", "refund_error", "VARCHAR(500) NULL");
  await addColumn("payments", "refund_attempts", "INT UNSIGNED NOT NULL DEFAULT 0");
  await addColumn("payments", "stripe_dispute_id", "VARCHAR(255) NULL");
  await addColumn("payments", "stripe_dispute_status", "VARCHAR(50) NULL");

  // ── Prestataires : Stripe Connect et licences ────────────────────────────
  await addColumn("provider_profiles", "stripe_account_id", "VARCHAR(255) NULL");
  await addColumn("provider_profiles", "payouts_enabled", "TINYINT(1) NOT NULL DEFAULT 0");
  await addColumn("provider_profiles", "license_verified", "TINYINT(1) NOT NULL DEFAULT 0");
  await addColumn("provider_profiles", "license_note", "VARCHAR(500) NULL");

  clearColumnCache();
}

/** Lance la migration une seule fois par processus ; les appels suivants attendent la même promesse. */
export function ensureFixedPricingSchema() {
  if (!schemaPromise) {
    schemaPromise = runMigration().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

export async function fixedPricingTablesExist() {
  const rows = await query<{ TABLE_NAME: string }>(
    `SELECT TABLE_NAME FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('service_items', 'pricing_settings', 'request_items')`,
  );
  return rows.length === 3;
}
