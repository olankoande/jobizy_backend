/**
 * Admin : suivi des paiements encaissés (toutes sources), des versements aux
 * prestataires et de l'état de leurs comptes Stripe Connect.
 *
 * Lecture seule : les actions (verser, bloquer, rembourser) restent dans
 * admin-fixed-pricing.ts.
 */
import { Router } from "express";
import { authRequired, requirePermission, requireRole } from "../core/auth";
import { query, queryOne } from "../core/db";
import { ApiError } from "../core/errors";
import { asyncHandler, ok } from "../core/http";
import { ensureFixedPricingSchema } from "../services/fixed-pricing-schema";
import { connectStatusFromAccount } from "../services/stripe-connect";
import { getStripeClient } from "../services/stripe";
import { receiptPdfUrl } from "../services/receipt";

const PAYMENT_STATUSES = ["pending", "paid", "failed", "refunded", "partially_refunded"];
const PAYMENT_TYPES = ["service_order", "request_publication", "provider_subscription", "client_subscription"];
const PAYOUT_STATUSES = ["pending", "transferred", "blocked", "cancelled"];
const COLLECTED_STATUSES = "('paid', 'partially_refunded', 'refunded')";

function stringParam(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function dateParam(value: unknown) {
  const text = stringParam(value);
  return text && /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function pageParams(req: { query: Record<string, unknown> }) {
  const page = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit ?? "25"), 10) || 25));
  return { page, limit, offset: (page - 1) * limit };
}

/** Lien vers le tableau de bord Stripe (mode test ou production selon la clé). */
function stripeDashboardBase() {
  const testMode = (process.env.STRIPE_SECRET_KEY ?? "").startsWith("sk_test");
  return testMode ? "https://dashboard.stripe.com/test" : "https://dashboard.stripe.com";
}

/** Le PDF est reconstruit à la demande : le lien enregistré avec les anciens reçus n'est plus utilisé. */
function withReceiptUrl(row: any) {
  return { ...row, invoice_pdf_url: row.invoice_id ? receiptPdfUrl(row.invoice_id, "fr-CA") : null };
}

const PAYMENT_FROM = `
  FROM payments p
  JOIN users u ON u.id = p.user_id
  LEFT JOIN invoices i ON i.payment_id = p.id
  LEFT JOIN requests r ON p.related_entity_type IN ('request', 'order') AND r.id = p.related_entity_id
  LEFT JOIN subscriptions sub ON p.related_entity_type = 'subscription' AND sub.id = p.related_entity_id
  LEFT JOIN plans pl ON pl.id = sub.plan_id`;

/** Filtres communs à la liste et au résumé. */
function paymentFilters(reqQuery: Record<string, unknown>, options: { includeStatus: boolean }) {
  const where: string[] = [];
  const params: unknown[] = [];
  const status = stringParam(reqQuery.status);
  if (options.includeStatus && status && PAYMENT_STATUSES.includes(status)) {
    where.push("p.status = ?");
    params.push(status);
  }
  const type = stringParam(reqQuery.payment_type);
  if (type && PAYMENT_TYPES.includes(type)) {
    where.push("p.payment_type = ?");
    params.push(type);
  }
  const from = dateParam(reqQuery.from);
  if (from) {
    where.push("COALESCE(p.paid_at, p.created_at) >= ?");
    params.push(`${from} 00:00:00`);
  }
  const to = dateParam(reqQuery.to);
  if (to) {
    where.push("COALESCE(p.paid_at, p.created_at) <= ?");
    params.push(`${to} 23:59:59`);
  }
  const search = stringParam(reqQuery.q);
  if (search) {
    const like = `%${search}%`;
    const columns = ["u.email", "u.first_name", "u.last_name", "p.id", "p.provider_payment_intent_id", "i.invoice_number", "r.title"];
    where.push(`(${columns.map((column) => `${column} LIKE ?`).join(" OR ")})`);
    params.push(...columns.map(() => like));
  }
  return { where, params };
}

function withWhere(where: string[]) {
  return where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
}

export function adminPaymentsRouter() {
  const router = Router();
  router.use("/admin", authRequired, requireRole("admin"));

  // ── Résumé : encaissé, remboursé, en attente, échecs, répartition ──────────
  router.get(
    "/admin/payments/summary",
    requirePermission("dashboard.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const { where, params } = paymentFilters(req.query as Record<string, unknown>, { includeStatus: false });
      const whereSql = withWhere(where);

      const totals = await queryOne<any>(
        `SELECT
            COALESCE(SUM(CASE WHEN p.status IN ${COLLECTED_STATUSES} THEN p.total_amount_cents END), 0) AS collected_cents,
            COALESCE(SUM(CASE WHEN p.status IN ${COLLECTED_STATUSES} THEN p.tax_amount_cents END), 0) AS tax_cents,
            COALESCE(SUM(CASE WHEN p.status IN ${COLLECTED_STATUSES} THEN p.refunded_amount_cents END), 0) AS refunded_cents,
            SUM(p.status IN ${COLLECTED_STATUSES}) AS collected_count,
            SUM(p.status = 'pending') AS pending_count,
            COALESCE(SUM(CASE WHEN p.status = 'pending' THEN p.total_amount_cents END), 0) AS pending_cents,
            SUM(p.status = 'failed') AS failed_count,
            SUM(p.status IN ('refunded', 'partially_refunded')) AS refunded_count,
            COUNT(*) AS total_count
         ${PAYMENT_FROM}${whereSql}`,
        params,
      );

      const byType = await query<any>(
        `SELECT p.payment_type,
                COUNT(*) AS count,
                COALESCE(SUM(CASE WHEN p.status IN ${COLLECTED_STATUSES} THEN p.total_amount_cents - p.refunded_amount_cents END), 0) AS net_cents
         ${PAYMENT_FROM}${whereSql}
         GROUP BY p.payment_type`,
        params,
      );

      // Encaissements quotidiens des 30 derniers jours (indépendant des filtres de date).
      const dailyFilters = paymentFilters({ ...(req.query as Record<string, unknown>), from: undefined, to: undefined }, { includeStatus: false });
      const daily = await query<any>(
        `SELECT DATE_FORMAT(p.paid_at, '%Y-%m-%d') AS day, COALESCE(SUM(p.total_amount_cents), 0) AS collected_cents, COUNT(*) AS count
         ${PAYMENT_FROM}${withWhere([...dailyFilters.where, `p.status IN ${COLLECTED_STATUSES}`, "p.paid_at >= DATE_SUB(CURDATE(), INTERVAL 29 DAY)"])}
         GROUP BY day`,
        dailyFilters.params,
      );
      const days: Array<{ day: string; collected_cents: number; count: number }> = [];
      const today = new Date();
      for (let index = 29; index >= 0; index -= 1) {
        const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - index));
        const day = date.toISOString().slice(0, 10);
        const row = daily.find((entry) => entry.day === day);
        days.push({ day, collected_cents: Number(row?.collected_cents ?? 0), count: Number(row?.count ?? 0) });
      }

      const payouts = await queryOne<any>(
        `SELECT
            COALESCE(SUM(CASE WHEN payout_status = 'pending' THEN provider_payout_cents END), 0) AS pending_cents,
            SUM(payout_status = 'pending') AS pending_count,
            COALESCE(SUM(CASE WHEN payout_status = 'blocked' THEN provider_payout_cents END), 0) AS blocked_cents,
            SUM(payout_status = 'blocked') AS blocked_count,
            COALESCE(SUM(CASE WHEN payout_status = 'transferred' THEN provider_payout_cents END), 0) AS transferred_cents,
            SUM(payout_status = 'transferred') AS transferred_count,
            SUM(payout_status = 'pending' AND payout_error IS NOT NULL) AS error_count
           FROM missions
          WHERE payout_status <> 'not_applicable'`,
      );

      const collected = Number(totals?.collected_cents ?? 0);
      const refunded = Number(totals?.refunded_cents ?? 0);
      return ok(res, {
        collected_cents: collected,
        refunded_cents: refunded,
        net_cents: collected - refunded,
        tax_cents: Number(totals?.tax_cents ?? 0),
        collected_count: Number(totals?.collected_count ?? 0),
        pending_count: Number(totals?.pending_count ?? 0),
        pending_cents: Number(totals?.pending_cents ?? 0),
        failed_count: Number(totals?.failed_count ?? 0),
        refunded_count: Number(totals?.refunded_count ?? 0),
        total_count: Number(totals?.total_count ?? 0),
        by_type: byType.map((row) => ({ payment_type: row.payment_type, count: Number(row.count), net_cents: Number(row.net_cents) })),
        daily: days,
        payouts: {
          pending_cents: Number(payouts?.pending_cents ?? 0),
          pending_count: Number(payouts?.pending_count ?? 0),
          blocked_cents: Number(payouts?.blocked_cents ?? 0),
          blocked_count: Number(payouts?.blocked_count ?? 0),
          transferred_cents: Number(payouts?.transferred_cents ?? 0),
          transferred_count: Number(payouts?.transferred_count ?? 0),
          error_count: Number(payouts?.error_count ?? 0),
        },
      });
    }),
  );

  // ── Liste paginée des paiements ──────────────────────────────────────────
  router.get(
    "/admin/payments",
    requirePermission("dashboard.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const { where, params } = paymentFilters(req.query as Record<string, unknown>, { includeStatus: true });
      const { page, limit, offset } = pageParams(req as any);
      const whereSql = withWhere(where);
      const [rows, count] = await Promise.all([
        query<any>(
          `SELECT p.id, p.payment_type, p.status, p.amount_cents, p.tax_amount_cents, p.total_amount_cents,
                  p.refunded_amount_cents, p.currency, p.provider, p.provider_payment_intent_id,
                  p.related_entity_type, p.related_entity_id, p.paid_at, p.created_at,
                  u.email AS user_email, TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS user_name,
                  i.invoice_number, i.id AS invoice_id,
                  COALESCE(r.title, pl.name) AS related_label
           ${PAYMENT_FROM}${whereSql}
           ORDER BY COALESCE(p.paid_at, p.created_at) DESC
           LIMIT ? OFFSET ?`,
          [...params, limit, offset],
        ),
        queryOne<{ total: number }>(`SELECT COUNT(*) AS total ${PAYMENT_FROM}${whereSql}`, params),
      ]);
      return ok(res, rows.map(withReceiptUrl), { page, limit, total: Number(count?.total ?? 0) });
    }),
  );

  // ── Détail d'un paiement ─────────────────────────────────────────────────
  router.get(
    "/admin/payments/:id",
    requirePermission("dashboard.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const payment = await queryOne<any>(
        `SELECT p.*, u.email AS user_email, u.first_name AS user_first_name, u.last_name AS user_last_name, u.phone AS user_phone,
                i.invoice_number, i.id AS invoice_id, i.issued_at AS invoice_issued_at
           FROM payments p
           JOIN users u ON u.id = p.user_id
           LEFT JOIN invoices i ON i.payment_id = p.id
          WHERE p.id = ?`,
        [String(req.params.id)],
      );
      if (!payment) throw new ApiError(404, "PAYMENT_NOT_FOUND", "Paiement introuvable.");

      let request: any = null;
      let mission: any = null;
      let subscription: any = null;

      if (["request", "order"].includes(payment.related_entity_type) && payment.related_entity_id) {
        request = await queryOne<any>(
          `SELECT r.id, r.title, r.status, r.pricing_mode, r.desired_date, r.subtotal_cents, r.urgent_surcharge_cents,
                  r.travel_fee_cents, r.client_service_fee_cents, r.discount_cents, r.tax_cents, r.total_cents,
                  r.commission_rate_bps, r.commission_cents, r.travel_margin_cents, r.provider_payout_cents,
                  s.name AS service_name, z.name AS zone_name
             FROM requests r
             LEFT JOIN services s ON s.id = r.service_id
             LEFT JOIN zones z ON z.id = r.zone_id
            WHERE r.id = ?`,
          [payment.related_entity_id],
        );
        if (request) {
          mission = await queryOne<any>(
            `SELECT m.id, m.status, m.payout_status, m.provider_payout_cents, m.stripe_transfer_id, m.payout_at, m.payout_error,
                    pp.id AS provider_profile_id, pp.display_name AS provider_name, pp.business_name AS provider_business_name,
                    pp.payouts_enabled AS provider_payouts_enabled, pp.stripe_account_id IS NOT NULL AS provider_stripe_connected,
                    pu.email AS provider_email
               FROM missions m
               JOIN provider_profiles pp ON pp.id = m.provider_profile_id
               JOIN users pu ON pu.id = pp.user_id
              WHERE m.request_id = ?
              ORDER BY m.created_at DESC
              LIMIT 1`,
            [request.id],
          );
        }
      }

      if (payment.related_entity_type === "subscription" && payment.related_entity_id) {
        subscription = await queryOne<any>(
          `SELECT sub.id, sub.status, sub.created_at, sub.ends_at, pl.name AS plan_name, pl.code AS plan_code
             FROM subscriptions sub
             LEFT JOIN plans pl ON pl.id = sub.plan_id
            WHERE sub.id = ?`,
          [payment.related_entity_id],
        );
      }

      const base = stripeDashboardBase();
      return ok(res, {
        payment: withReceiptUrl(payment),
        request,
        mission,
        subscription,
        stripe_payment_url: payment.provider_payment_intent_id ? `${base}/payments/${payment.provider_payment_intent_id}` : null,
        stripe_transfer_url: mission?.stripe_transfer_id ? `${base}/connect/transfers/${mission.stripe_transfer_id}` : null,
      });
    }),
  );

  // ── Versements aux prestataires ──────────────────────────────────────────
  router.get(
    "/admin/payouts",
    requirePermission("missions.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const where = ["m.payout_status <> 'not_applicable'"];
      const params: unknown[] = [];
      const status = stringParam(req.query.status);
      if (status && PAYOUT_STATUSES.includes(status)) {
        where.push("m.payout_status = ?");
        params.push(status);
      }
      const search = stringParam(req.query.q);
      if (search) {
        const like = `%${search}%`;
        where.push("(pp.display_name LIKE ? OR pp.business_name LIKE ? OR pu.email LIKE ? OR r.title LIKE ?)");
        params.push(like, like, like, like);
      }
      const { page, limit, offset } = pageParams(req as any);
      const fromSql = `
         FROM missions m
         JOIN provider_profiles pp ON pp.id = m.provider_profile_id
         JOIN users pu ON pu.id = pp.user_id
         LEFT JOIN requests r ON r.id = m.request_id${withWhere(where)}`;
      const [rows, count] = await Promise.all([
        query<any>(
          `SELECT m.id, m.status AS mission_status, m.payout_status, m.provider_payout_cents, m.stripe_transfer_id,
                  m.payout_at, m.payout_error, m.completed_at, m.created_at,
                  r.id AS request_id, r.title AS request_title, r.order_payment_id AS payment_id,
                  pp.id AS provider_profile_id, pp.display_name AS provider_name, pp.business_name AS provider_business_name,
                  pp.payouts_enabled, pp.stripe_account_id IS NOT NULL AS stripe_connected, pu.email AS provider_email
           ${fromSql}
           ORDER BY COALESCE(m.payout_at, m.completed_at, m.created_at) DESC
           LIMIT ? OFFSET ?`,
          [...params, limit, offset],
        ),
        queryOne<{ total: number }>(`SELECT COUNT(*) AS total ${fromSql}`, params),
      ]);
      const base = stripeDashboardBase();
      return ok(
        res,
        rows.map((row) => ({ ...row, stripe_transfer_url: row.stripe_transfer_id ? `${base}/connect/transfers/${row.stripe_transfer_id}` : null })),
        { page, limit, total: Number(count?.total ?? 0) },
      );
    }),
  );

  // ── État Stripe Connect d'un prestataire (lu en direct chez Stripe) ───────
  router.get(
    "/admin/provider-profiles/:id/connect-status",
    requirePermission("users.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const provider = await queryOne<any>(
        `SELECT pp.id, pp.stripe_account_id, pp.payouts_enabled FROM provider_profiles pp WHERE pp.id = ?`,
        [String(req.params.id)],
      );
      if (!provider) throw new ApiError(404, "PROVIDER_PROFILE_NOT_FOUND", "Profil prestataire introuvable.");
      if (!provider.stripe_account_id) {
        return ok(res, { ...connectStatusFromAccount(null), stripe_account_id: null, stripe_account_url: null, live: true });
      }
      const accountUrl = `${stripeDashboardBase()}/connect/accounts/${provider.stripe_account_id}`;
      try {
        const account = await getStripeClient().accounts.retrieve(provider.stripe_account_id);
        return ok(res, { ...connectStatusFromAccount(account), stripe_account_id: provider.stripe_account_id, stripe_account_url: accountUrl, live: true });
      } catch {
        // Stripe injoignable : dernière valeur connue en base.
        return ok(res, {
          ...connectStatusFromAccount(null),
          connected: true,
          payouts_enabled: Number(provider.payouts_enabled) === 1,
          stripe_account_id: provider.stripe_account_id,
          stripe_account_url: accountUrl,
          live: false,
        });
      }
    }),
  );

  return router;
}
