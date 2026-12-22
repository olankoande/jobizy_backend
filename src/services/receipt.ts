/**
 * Reçus de paiement Jobizy (commande à prix fixe, forfait d'abonnement, frais de publication).
 *
 * La table invoices garde le numéro et les montants. Le PDF n'est jamais stocké : il est
 * reconstruit à la demande, il reste donc disponible après un redéploiement et suit les
 * remboursements et la langue de l'utilisateur.
 */
import { randomInt } from "crypto";
import Stripe from "stripe";
import { execute, query, queryOne, withTransaction } from "../core/db";
import { createId } from "../core/store";
import { signReceiptToken } from "../core/tokens";
import { type ApiLocale, localizedColumn } from "./catalog-i18n";
import { sendEventEmail } from "./email";
import { ensureFixedPricingSchema } from "./fixed-pricing-schema";
import { getPricingSettings } from "./pricing";
import { buildReceiptEmail, receiptFileName, renderReceiptPdf } from "./receipt-document";
import { ensureReceiptSchema } from "./receipt-schema";
import { createInAppNotification } from "./request-publication";
import { getStripeClient } from "./stripe";

export type ReceiptKind = "order" | "subscription" | "publication";
export type ReceiptStatus = "paid" | "partially_refunded" | "refunded";

export type ReceiptLine = {
  label: string;
  detail: string | null;
  quantity: number;
  unit_cents: number;
  total_cents: number;
};

export type ReceiptTax = { name: string; percentage: number | null; amount_cents: number };

export type Receipt = {
  id: string;
  number: string;
  locale: ApiLocale;
  kind: ReceiptKind;
  status: ReceiptStatus;
  paid_at: Date;
  currency: string;
  billed_to: { name: string | null; email: string; address: string[] };
  title: string;
  lines: ReceiptLine[];
  subtotal_cents: number;
  taxes: ReceiptTax[];
  tax_cents: number;
  total_cents: number;
  refunded_cents: number;
  payment_method: string | null;
  payment_reference: string | null;
  stripe_receipt_url: string | null;
  period: { start: Date; end: Date } | null;
  order: { provider_name: string | null; desired_date: Date | string | null; address: string | null; choose_within_hours: number | null } | null;
};

/** Informations lues chez Stripe, conservées avec le reçu (invoices.stripe_details_json). */
type StripeDetails = {
  locale: ApiLocale | null;
  method_type: string | null;
  card_brand: string | null;
  card_last4: string | null;
  wallet: string | null;
  receipt_url: string | null;
  billing_address: string[];
  taxes: ReceiptTax[];
  period_start: number | null;
  period_end: number | null;
};

const RECEIPT_SELECT = `
  SELECT i.id, i.invoice_number, i.billing_name, i.issued_at, i.stripe_details_json,
         p.id AS payment_id, p.user_id, p.payment_type, p.related_entity_id, p.status AS payment_status,
         p.amount_cents, p.tax_amount_cents, p.total_amount_cents, p.refunded_amount_cents, p.currency,
         p.provider_payment_intent_id, p.provider_checkout_session_id, COALESCE(p.paid_at, i.issued_at) AS paid_at,
         u.email, u.first_name, u.last_name, u.locale AS user_locale
    FROM invoices i
    JOIN payments p ON p.id = i.payment_id
    JOIN users u ON u.id = p.user_id`;

const RECEIPT_STATUSES = "('paid', 'partially_refunded', 'refunded')";

function toLocale(value: unknown): ApiLocale | null {
  const text = String(value ?? "").toLowerCase();
  if (text.startsWith("en")) return "en-CA";
  return text.startsWith("fr") ? "fr-CA" : null;
}

function kindOf(paymentType: string): ReceiptKind {
  if (paymentType === "service_order") return "order";
  return paymentType === "request_publication" ? "publication" : "subscription";
}

function parseDetails(value: unknown): StripeDetails | null {
  if (!value) return null;
  try {
    return typeof value === "string" ? (JSON.parse(value) as StripeDetails) : (value as StripeDetails);
  } catch {
    return null;
  }
}

function buildReceiptNumber(paidAt: Date) {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const suffix = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join("");
  return `REC-${paidAt.toISOString().slice(0, 10).replaceAll("-", "")}-${suffix}`;
}

function formatAddress(address: Stripe.Address | null | undefined) {
  if (!address) return [];
  return [
    [address.line1, address.line2].filter(Boolean).join(", "),
    [address.city, address.state, address.postal_code].filter(Boolean).join(" "),
  ].filter(Boolean);
}

const WALLETS: Record<string, string> = { apple_pay: "Apple Pay", google_pay: "Google Pay", link: "Link" };
const CARD_BRANDS: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  discover: "Discover",
  interac: "Interac",
  unionpay: "UnionPay",
  jcb: "JCB",
  diners: "Diners Club",
};

function paymentMethodLabel(details: StripeDetails | null) {
  if (!details?.method_type) return null;
  if (!details.card_last4) return details.method_type.replaceAll("_", " ").replace(/^./, (char) => char.toUpperCase());
  const brand = CARD_BRANDS[details.card_brand ?? ""] ?? details.card_brand ?? "";
  const wallet = details.wallet ? WALLETS[details.wallet] : null;
  return `${brand} •••• ${details.card_last4}${wallet ? ` (${wallet})` : ""}`.trim();
}

/** Noms Stripe des taxes canadiennes (GST, QST, HST) dans la langue du reçu. */
function taxName(name: string, locale: ApiLocale) {
  const names: Record<string, string> = { GST: "TPS", QST: "TVQ", HST: "TVH", PST: "TVP" };
  const code = name.trim().toUpperCase();
  if (locale === "fr-CA") return names[code] ?? name;
  return Object.keys(names).find((key) => names[key] === code) ?? name;
}

async function taxesOfInvoice(invoice: Stripe.Invoice): Promise<ReceiptTax[]> {
  return Promise.all(
    (invoice.total_taxes ?? [])
      .filter((tax) => tax.amount > 0)
      .map(async (tax) => {
        const rateId = tax.tax_rate_details?.tax_rate;
        const rate = rateId ? await getStripeClient().taxRates.retrieve(rateId) : null;
        return { name: rate?.display_name ?? "Taxes", percentage: rate?.percentage ?? null, amount_cents: tax.amount };
      }),
  );
}

async function fetchStripeDetails(row: any): Promise<StripeDetails> {
  const stripe = getStripeClient();
  const reference = String(row.provider_checkout_session_id ?? "");
  const [intent, session, invoice] = await Promise.all([
    row.provider_payment_intent_id
      ? stripe.paymentIntents.retrieve(row.provider_payment_intent_id, { expand: ["latest_charge"] })
      : null,
    reference.startsWith("cs_") ? stripe.checkout.sessions.retrieve(reference, { expand: ["total_details.breakdown"] }) : null,
    // Pour un abonnement, cette colonne contient l'identifiant de la facture Stripe.
    reference.startsWith("in_") ? stripe.invoices.retrieve(reference) : null,
  ]);
  const charge = (intent?.latest_charge ?? null) as Stripe.Charge | null;
  const method = charge?.payment_method_details ?? null;
  const sessionTaxes = (session?.total_details?.breakdown?.taxes ?? [])
    .filter((tax) => tax.amount > 0)
    .map((tax) => ({ name: tax.rate.display_name, percentage: tax.rate.percentage, amount_cents: tax.amount }));
  const periods = invoice?.lines?.data?.map((line) => line.period).filter(Boolean) ?? [];
  const address = formatAddress(charge?.billing_details?.address);

  return {
    locale: toLocale(session?.metadata?.locale ?? invoice?.parent?.subscription_details?.metadata?.locale),
    method_type: method?.type ?? null,
    card_brand: method?.card?.brand ?? null,
    card_last4: method?.card?.last4 ?? null,
    wallet: method?.card?.wallet?.type ?? null,
    receipt_url: charge?.receipt_url ?? invoice?.hosted_invoice_url ?? null,
    billing_address: address.length > 0 ? address : formatAddress(invoice?.customer_address),
    taxes: invoice ? await taxesOfInvoice(invoice) : sessionTaxes,
    period_start: periods.length > 0 ? Math.min(...periods.map((period) => period.start)) : null,
    period_end: periods.length > 0 ? Math.max(...periods.map((period) => period.end)) : null,
  };
}

/** Lit les détails Stripe une seule fois. Stripe indisponible : le reçu sort sans eux et on réessaie plus tard. */
async function loadStripeDetails(row: any): Promise<StripeDetails | null> {
  const stored = parseDetails(row.stripe_details_json);
  if (stored || (!row.provider_payment_intent_id && !row.provider_checkout_session_id)) return stored;
  try {
    const details = await fetchStripeDetails(row);
    await execute(`UPDATE invoices SET stripe_details_json = ? WHERE id = ?`, [JSON.stringify(details), row.id]);
    return details;
  } catch (error) {
    console.error("[receipt] stripe details unavailable", row.id, error instanceof Error ? error.message : error);
    return null;
  }
}

const TEXT = {
  "fr-CA": {
    subscription: (plan: string) => `Forfait Jobizy ${plan}`,
    monthly: "Abonnement mensuel",
    yearly: "Abonnement annuel",
    publication: "Publication d'une demande",
    urgent: "Supplément intervention urgente",
    travel: "Frais de déplacement",
    fee: "Frais de service Jobizy",
    discount: "Rabais",
  },
  "en-CA": {
    subscription: (plan: string) => `Jobizy ${plan} plan`,
    monthly: "Monthly subscription",
    yearly: "Yearly subscription",
    publication: "Request posting",
    urgent: "Urgent service surcharge",
    travel: "Travel fee",
    fee: "Jobizy service fee",
    discount: "Discount",
  },
};

function singleLine(label: string, detail: string | null, cents: number): ReceiptLine {
  return { label, detail, quantity: 1, unit_cents: cents, total_cents: cents };
}

async function orderContent(row: any, locale: ApiLocale) {
  const text = TEXT[locale];
  const [settings, order, items] = await Promise.all([
    getPricingSettings(),
    queryOne<any>(
      `SELECT r.*, ${await localizedColumn(locale, "services", "s", "name", "service_name")}, z.name AS zone_name,
              (SELECT COALESCE(NULLIF(pp.business_name, ''), pp.display_name)
                 FROM missions m JOIN provider_profiles pp ON pp.id = m.provider_profile_id
                WHERE m.request_id = r.id ORDER BY m.created_at DESC LIMIT 1) AS provider_name
         FROM requests r
         LEFT JOIN services s ON s.id = r.service_id
         LEFT JOIN zones z ON z.id = r.zone_id
        WHERE r.id = ?`,
      [row.related_entity_id],
    ),
    // Libellés au moment de l'achat ; en anglais, la traduction du catalogue quand elle existe.
    query<any>(
      `SELECT ri.*, ${await localizedColumn(locale, "service_items", "si", "name", "item_name")},
              ${await localizedColumn(locale, "service_items", "si", "unit_label", "item_unit")}
         FROM request_items ri LEFT JOIN service_items si ON si.id = ri.service_item_id
        WHERE ri.request_id = ? ORDER BY ri.created_at, ri.id`,
      [row.related_entity_id],
    ),
  ]);
  const english = locale === "en-CA";
  const lines: ReceiptLine[] = items.map((item) => ({
    label: (english && item.item_name) || item.name_snapshot,
    detail: (english && item.item_unit) || item.unit_label_snapshot,
    quantity: Number(item.quantity),
    unit_cents: Number(item.unit_price_cents),
    total_cents: Number(item.line_total_cents),
  }));
  const extras: Array<[string, number]> = [
    [text.urgent, Number(order?.urgent_surcharge_cents ?? 0)],
    [text.travel, Number(order?.travel_fee_cents ?? 0)],
    [text.fee, Number(order?.client_service_fee_cents ?? 0)],
    [text.discount, -Number(order?.discount_cents ?? 0)],
  ];
  for (const [label, cents] of extras) {
    if (cents !== 0) lines.push(singleLine(label, null, cents));
  }
  return {
    title: order?.service_name ?? order?.title ?? "Jobizy",
    lines,
    order: {
      provider_name: order?.provider_name ?? null,
      desired_date: order?.desired_date ?? null,
      address: [order?.address_line, order?.zone_name, order?.postal_code].filter(Boolean).join(", ") || null,
      // Renseigné tant que le client doit encore choisir son prestataire.
      choose_within_hours: ["published", "in_discussion"].includes(order?.status) ? settings.selection_window_hours : null,
    },
  };
}

async function subscriptionContent(row: any, locale: ApiLocale) {
  const text = TEXT[locale];
  const plan = await queryOne<any>(
    `SELECT ${await localizedColumn(locale, "plans", "p", "name", "plan_name")}, p.billing_interval
       FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.id = ?`,
    [row.related_entity_id],
  );
  const yearly = /^(year|an)/i.test(plan?.billing_interval ?? "");
  const title = text.subscription(plan?.plan_name ?? "").replace(/\s+/g, " ").trim();
  return { title, lines: [singleLine(title, yearly ? text.yearly : text.monthly, Number(row.amount_cents))], order: null };
}

async function publicationContent(row: any, locale: ApiLocale) {
  const request = await queryOne<{ title: string }>(`SELECT title FROM requests WHERE id = ?`, [row.related_entity_id]);
  const title = TEXT[locale].publication;
  return { title, lines: [singleLine(title, request?.title ?? null, Number(row.amount_cents))], order: null };
}

async function buildReceipt(row: any, requestedLocale: ApiLocale | null): Promise<Receipt> {
  const details = await loadStripeDetails(row);
  const locale = requestedLocale ?? details?.locale ?? toLocale(row.user_locale) ?? "fr-CA";
  const kind = kindOf(row.payment_type);
  const content =
    kind === "order"
      ? await orderContent(row, locale)
      : kind === "subscription"
        ? await subscriptionContent(row, locale)
        : await publicationContent(row, locale);
  const taxCents = Number(row.tax_amount_cents ?? 0);
  const taxes = (details?.taxes ?? []).map((tax) => ({ ...tax, name: taxName(tax.name, locale) }));
  // Le détail n'est affiché que s'il correspond au montant de taxes encaissé.
  const taxesMatch = taxes.reduce((sum, tax) => sum + tax.amount_cents, 0) === taxCents;
  const fullName = [row.first_name, row.last_name].filter(Boolean).join(" ").trim();

  return {
    id: row.id,
    number: row.invoice_number,
    locale,
    kind,
    status: row.payment_status,
    paid_at: new Date(row.paid_at),
    currency: String(row.currency ?? "CAD").toUpperCase(),
    billed_to: { name: row.billing_name || fullName || null, email: row.email, address: details?.billing_address ?? [] },
    ...content,
    subtotal_cents: Number(row.amount_cents),
    taxes: taxesMatch ? taxes : [],
    tax_cents: taxCents,
    total_cents: Number(row.total_amount_cents),
    refunded_cents: Number(row.refunded_amount_cents ?? 0),
    payment_method: paymentMethodLabel(details),
    payment_reference: row.provider_payment_intent_id ?? null,
    stripe_receipt_url: details?.receipt_url ?? null,
    period:
      details?.period_start && details.period_end
        ? { start: new Date(details.period_start * 1000), end: new Date(details.period_end * 1000) }
        : null,
  };
}

async function ensureSchemas() {
  await Promise.all([ensureFixedPricingSchema(), ensureReceiptSchema()]);
}

/** Crée l'enregistrement du reçu s'il manque. Le verrou sur le paiement empêche les doublons entre webhooks. */
async function ensureReceiptRecord(paymentId: string, options: { silent?: boolean } = {}) {
  return withTransaction(async (connection) => {
    const [paymentRows] = await connection.query<any[]>(
      `SELECT * FROM payments WHERE id = ? AND status IN ${RECEIPT_STATUSES} FOR UPDATE`,
      [paymentId],
    );
    const payment = (paymentRows as any[])[0];
    if (!payment) return null;
    const [existingRows] = await connection.query<any[]>(`SELECT id FROM invoices WHERE payment_id = ? LIMIT 1`, [paymentId]);
    const existing = (existingRows as any[])[0];
    if (existing) return { id: existing.id as string, created: false };

    const [userRows] = await connection.query<any[]>(`SELECT first_name, last_name, email FROM users WHERE id = ?`, [payment.user_id]);
    const user = (userRows as any[])[0];
    const id = createId("inv");
    await connection.execute(
      `INSERT INTO invoices (id, payment_id, invoice_number, billing_name, billing_address_json,
         subtotal_cents, tax_cents, total_cents, currency, issued_at, emailed_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, COALESCE(?, NOW()), ${options.silent ? "NOW()" : "NULL"})`,
      [
        id,
        paymentId,
        buildReceiptNumber(payment.paid_at ? new Date(payment.paid_at) : new Date()),
        [user?.first_name, user?.last_name].filter(Boolean).join(" ").trim() || user?.email || null,
        payment.amount_cents,
        payment.tax_amount_cents,
        payment.total_amount_cents,
        payment.currency,
        payment.paid_at ?? null,
      ],
    );
    return { id, created: true };
  });
}

/**
 * Émet le reçu d'un paiement confirmé : enregistrement, notification et courriel avec le PDF.
 * Peut être appelé plusieurs fois (webhook et retour du client) : un seul courriel part.
 * N'échoue jamais : un problème de courriel ne doit pas bloquer le traitement du paiement.
 */
export async function issueReceipt(paymentId: string) {
  let claimedId: string | null = null;
  try {
    await ensureSchemas();
    const record = await ensureReceiptRecord(paymentId);
    if (!record) return;
    const claim = await execute(`UPDATE invoices SET emailed_at = NOW() WHERE id = ? AND emailed_at IS NULL`, [record.id]);
    if (claim.affectedRows === 0) return;
    claimedId = record.id;

    const row = await queryOne<any>(`${RECEIPT_SELECT} WHERE i.id = ?`, [record.id]);
    const receipt = await buildReceipt(row, null);
    if (record.created) {
      const english = receipt.locale === "en-CA";
      await createInAppNotification(
        null,
        row.user_id,
        "invoice_available",
        english ? "Receipt available" : "Reçu disponible",
        english ? `${receipt.title}: receipt ${receipt.number} is available.` : `${receipt.title} : le reçu ${receipt.number} est disponible.`,
      );
    }
    const content = buildReceiptEmail(receipt);
    const sent = await sendEventEmail({
      userId: row.user_id,
      type: "payment_receipt",
      title: content.subject,
      body: receipt.number,
      content,
      attachments: [
        {
          filename: receiptFileName(receipt),
          content: await renderReceiptPdf(receipt),
          url: receiptPdfUrl(receipt.id, receipt.locale, "30d"),
          contentType: "application/pdf",
        },
      ],
    });
    if (!sent) throw new Error("email not sent");
  } catch (error) {
    console.error("[receipt] delivery failed", paymentId, error);
    // Le prochain passage (webhook relancé, rapprochement Stripe) pourra renvoyer le courriel.
    if (claimedId) await execute(`UPDATE invoices SET emailed_at = NULL WHERE id = ?`, [claimedId]).catch(() => undefined);
  }
}

/** Lien direct et temporaire vers le PDF : un onglet de navigateur n'envoie pas l'en-tête d'authentification. */
export function receiptPdfUrl(receiptId: string, locale: ApiLocale, expiresIn: "12h" | "30d" = "12h") {
  const base = (process.env.APP_BASE_URL ?? `http://localhost:${process.env.PORT ?? "3001"}`).trim().replace(/\/+$/, "");
  return `${base}/api/v1/receipts/${encodeURIComponent(receiptId)}/pdf?lang=${locale}&token=${signReceiptToken(receiptId, expiresIn)}`;
}

export async function listReceipts(userId: string, locale: ApiLocale) {
  await ensureSchemas();
  // Anciens paiements sans reçu : on le crée sans envoyer de courriel.
  const missing = await query<{ id: string }>(
    `SELECT p.id FROM payments p LEFT JOIN invoices i ON i.payment_id = p.id
      WHERE p.user_id = ? AND i.id IS NULL AND p.status IN ${RECEIPT_STATUSES}
        AND COALESCE(p.paid_at, p.created_at) < NOW() - INTERVAL 1 HOUR
      LIMIT 100`,
    [userId],
  );
  for (const payment of missing) await ensureReceiptRecord(payment.id, { silent: true });

  const rows = await query<any>(
    `SELECT i.id, i.invoice_number, i.stripe_details_json, p.payment_type, p.status, p.total_amount_cents,
            p.refunded_amount_cents, p.currency, p.related_entity_id, COALESCE(p.paid_at, i.issued_at) AS paid_at,
            r.title AS request_title,
            ${await localizedColumn(locale, "services", "s", "name", "service_name")},
            ${await localizedColumn(locale, "plans", "pl", "name", "plan_name")}
       FROM invoices i
       JOIN payments p ON p.id = i.payment_id
       LEFT JOIN requests r ON p.related_entity_type IN ('request', 'order') AND r.id = p.related_entity_id
       LEFT JOIN services s ON s.id = r.service_id
       LEFT JOIN subscriptions sub ON p.related_entity_type = 'subscription' AND sub.id = p.related_entity_id
       LEFT JOIN plans pl ON pl.id = sub.plan_id
      WHERE p.user_id = ? AND p.status IN ${RECEIPT_STATUSES}
      ORDER BY paid_at DESC
      LIMIT 200`,
    [userId],
  );
  return rows.map((row) => {
    const kind = kindOf(row.payment_type);
    const details = parseDetails(row.stripe_details_json);
    return {
      id: row.id,
      number: row.invoice_number,
      kind,
      title:
        kind === "subscription"
          ? TEXT[locale].subscription(row.plan_name ?? "").replace(/\s+/g, " ").trim()
          : kind === "publication"
            ? `${TEXT[locale].publication}${row.request_title ? ` · ${row.request_title}` : ""}`
            : row.service_name ?? row.request_title,
      request_id: kind === "subscription" ? null : row.related_entity_id,
      status: row.status,
      paid_at: row.paid_at,
      total_cents: Number(row.total_amount_cents),
      refunded_cents: Number(row.refunded_amount_cents ?? 0),
      currency: row.currency,
      payment_method: paymentMethodLabel(details),
      stripe_receipt_url: details?.receipt_url ?? null,
      pdf_url: receiptPdfUrl(row.id, locale),
    };
  });
}

/** PDF d'un reçu, et identifiant de son propriétaire pour le contrôle d'accès. */
export async function loadReceipt(receiptId: string) {
  await ensureSchemas();
  const row = await queryOne<any>(`${RECEIPT_SELECT} WHERE i.id = ?`, [receiptId]);
  if (!row) return null;
  return {
    userId: String(row.user_id),
    async pdf(locale: ApiLocale | null) {
      const receipt = await buildReceipt(row, locale);
      return { filename: receiptFileName(receipt), content: await renderReceiptPdf(receipt) };
    },
  };
}
