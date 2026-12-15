/**
 * Catalogue bilingue (fr-CA / en-CA).
 *
 * Les textes du catalogue (catégories, services, prestations à prix fixe, zones,
 * plans) sont saisis en français dans les colonnes existantes. Chaque texte a une
 * colonne jumelle « _en » pour l'anglais. Les routes publiques renvoient la
 * version anglaise quand le client envoie « Accept-Language: en-CA », et
 * retombent sur le français si la traduction est vide.
 *
 * Migration additive et idempotente : colonnes nullables ajoutées si absentes,
 * puis traductions anglaises du catalogue de base remplies uniquement là où la
 * colonne « _en » est encore vide (une traduction saisie dans l'admin n'est
 * jamais écrasée).
 */
import type { Request } from "express";
import { z } from "zod";
import { clearColumnCache, execute, hasColumn, query } from "../core/db";
import { CATALOG_TRANSLATIONS } from "./catalog-translations";

export type ApiLocale = "fr-CA" | "en-CA";

/** Colonnes traduisibles, par table. */
export const TRANSLATABLE_COLUMNS: Record<string, Array<{ column: string; definition: string }>> = {
  categories: [
    { column: "name", definition: "VARCHAR(255) NULL" },
    { column: "description", definition: "TEXT NULL" },
    { column: "marketing_title", definition: "VARCHAR(255) NULL" },
    { column: "marketing_subtitle", definition: "TEXT NULL" },
  ],
  services: [
    { column: "name", definition: "VARCHAR(255) NULL" },
    { column: "description", definition: "TEXT NULL" },
    { column: "marketing_title", definition: "VARCHAR(255) NULL" },
    { column: "price_label", definition: "VARCHAR(255) NULL" },
    { column: "indicative_price_label", definition: "VARCHAR(255) NULL" },
    { column: "pricing_note", definition: "TEXT NULL" },
  ],
  service_items: [
    { column: "name", definition: "VARCHAR(255) NULL" },
    { column: "description", definition: "TEXT NULL" },
    { column: "unit_label", definition: "VARCHAR(100) NULL" },
  ],
  zones: [
    { column: "marketing_blurb", definition: "TEXT NULL" },
  ],
  plans: [
    { column: "name", definition: "VARCHAR(255) NULL" },
  ],
};

export function requestLocale(req: Request): ApiLocale {
  const header = String(req.header("Accept-Language") ?? "").trim().toLowerCase();
  return header.startsWith("en") ? "en-CA" : "fr-CA";
}

/**
 * Expression SQL d'une colonne traduisible : en anglais, la colonne « _en » si
 * elle est remplie, sinon la colonne française. `alias` est l'alias de table
 * utilisé dans la requête (ou le nom de la table).
 */
export async function localizedColumn(
  locale: ApiLocale,
  table: string,
  alias: string,
  column: string,
  as: string | null = column,
) {
  const base = `${alias}.${column}`;
  const suffix = as ? ` AS ${as}` : "";
  if (locale !== "en-CA") return `${base}${suffix}`;
  if (!(await hasColumn(table, `${column}_en`))) return `${base}${suffix}`;
  return `COALESCE(NULLIF(${alias}.${column}_en, ''), ${base})${suffix}`;
}

/** Plusieurs colonnes d'un coup : renvoie la liste SQL séparée par des virgules. */
export async function localizedColumns(locale: ApiLocale, table: string, alias: string, columns: string[]) {
  const parts = await Promise.all(columns.map((column) => localizedColumn(locale, table, alias, column)));
  return parts.join(", ");
}

/** Traduit une liste de libellés en mémoire (ex. noms de services agrégés en JSON). */
export async function translateServiceNames(locale: ApiLocale, names: string[]) {
  if (locale !== "en-CA" || names.length === 0) return names;
  if (!(await hasColumn("services", "name_en"))) return names;
  const rows = await query<{ name: string; name_en: string | null }>(
    `SELECT name, name_en FROM services WHERE name IN (${names.map(() => "?").join(", ")})`,
    names,
  );
  const map = new Map(rows.filter((row) => row.name_en).map((row) => [row.name, row.name_en as string]));
  return names.map((name) => map.get(name) ?? name);
}

async function columnExists(table: string, column: string) {
  const rows = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column],
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

async function tableExists(table: string) {
  const rows = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table],
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

async function runMigration() {
  for (const [table, columns] of Object.entries(TRANSLATABLE_COLUMNS)) {
    if (!(await tableExists(table))) continue;
    for (const { column, definition } of columns) {
      if (!(await columnExists(table, column))) continue;
      if (await columnExists(table, `${column}_en`)) continue;
      await execute(`ALTER TABLE ${table} ADD COLUMN ${column}_en ${definition}`);
    }
  }
  clearColumnCache();
  await applyCatalogTranslations();
}

/** Remplit les traductions anglaises connues là où elles sont encore vides. */
export async function applyCatalogTranslations() {
  for (const [table, byKey] of Object.entries(CATALOG_TRANSLATIONS)) {
    if (!(await tableExists(table))) continue;
    const keyColumn = table === "zones" || table === "plans" ? (table === "plans" ? "code" : "id") : "slug";
    if (!(await columnExists(table, keyColumn))) continue;
    for (const [key, values] of Object.entries(byKey)) {
      for (const [column, value] of Object.entries(values)) {
        if (!value || !(await columnExists(table, `${column}_en`))) continue;
        await execute(
          `UPDATE ${table} SET ${column}_en = ?
            WHERE ${keyColumn} = ? AND (${column}_en IS NULL OR ${column}_en = '')`,
          [value, key],
        );
      }
    }
  }
}

let schemaPromise: Promise<void> | null = null;

export function ensureCatalogI18nSchema() {
  if (!schemaPromise) {
    schemaPromise = runMigration().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

/** Champs « _en » acceptés par l'admin pour une table (validation zod). */
export function translationFieldsShape(table: keyof typeof TRANSLATABLE_COLUMNS) {
  return Object.fromEntries(
    TRANSLATABLE_COLUMNS[table].map(({ column }) => [`${column}_en`, z.string().max(5000).nullable().optional()]),
  ) as Record<string, z.ZodOptional<z.ZodNullable<z.ZodString>>>;
}

/** Enregistre les traductions anglaises envoyées par l'admin (chaîne vide = pas de traduction). */
export async function saveTranslations(table: keyof typeof TRANSLATABLE_COLUMNS, id: string, payload: Record<string, unknown>) {
  const entries = TRANSLATABLE_COLUMNS[table]
    .map(({ column }) => `${column}_en`)
    .filter((key) => payload[key] !== undefined)
    .map((key) => {
      const value = payload[key];
      return [key, typeof value === "string" && value.trim() ? value.trim() : null] as const;
    });
  if (entries.length === 0) return;
  await ensureCatalogI18nSchema();
  const present: Array<readonly [string, string | null]> = [];
  for (const entry of entries) {
    if (await hasColumn(table, entry[0])) present.push(entry);
  }
  if (present.length === 0) return;
  await execute(
    `UPDATE ${table} SET ${present.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
    [...present.map(([, value]) => value), id],
  );
}
