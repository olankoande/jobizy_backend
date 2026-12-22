/**
 * Colonnes nécessaires aux reçus de paiement (table invoices).
 * Additif et idempotent : n'ajoute que ce qui manque.
 */
import { clearColumnCache, execute, queryOne } from "../core/db";

let schemaPromise: Promise<void> | null = null;

async function hasInvoiceColumn(column: string) {
  return (
    (await queryOne(
      `SELECT 1 AS ok FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = ?`,
      [column],
    )) !== null
  );
}

async function runMigration() {
  // Moyen de paiement, détail des taxes, période facturée et lien du reçu Stripe.
  if (!(await hasInvoiceColumn("stripe_details_json"))) {
    await execute(`ALTER TABLE invoices ADD COLUMN stripe_details_json TEXT NULL`);
  }
  if (!(await hasInvoiceColumn("emailed_at"))) {
    await execute(`ALTER TABLE invoices ADD COLUMN emailed_at DATETIME NULL`);
    // Les reçus d'avant cette version ne doivent pas être renvoyés aux clients.
    await execute(`UPDATE invoices SET emailed_at = COALESCE(issued_at, NOW()) WHERE emailed_at IS NULL`);
  }
  clearColumnCache();
}

export function ensureReceiptSchema() {
  if (!schemaPromise) {
    schemaPromise = runMigration().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}
