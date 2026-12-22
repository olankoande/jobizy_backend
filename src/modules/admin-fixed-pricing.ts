/**
 * Admin des services à prix fixe : prestations, réglages de tarification,
 * versements aux prestataires, remboursements, licences et revenus.
 */
import { Router } from "express";
import { z } from "zod";
import { authRequired, requirePermission, requireRole } from "../core/auth";
import { execute, query, queryOne } from "../core/db";
import { ApiError } from "../core/errors";
import { asyncHandler, created, ok } from "../core/http";
import { createId } from "../core/store";
import { ensureFixedPricingSchema } from "../services/fixed-pricing-schema";
import { refundOrder, transferMissionPayout } from "../services/orders";
import { getPricingSettings, PRICING_INTEGER_FIELDS } from "../services/pricing";
import { writeAuditLog } from "../services/request-publication";
import { saveTranslations, translationFieldsShape } from "../services/catalog-i18n";

const itemSchema = z.object({
  name: z.string().min(1).max(255),
  slug: z.string().min(1).max(255).optional(),
  description: z.string().nullable().optional(),
  image_url: z.string().nullable().optional(),
  unit_label: z.string().min(1).max(100),
  unit_price_cents: z.number().int().min(0),
  min_quantity: z.number().int().min(1).default(1),
  max_quantity: z.number().int().min(1).nullable().optional(),
  quantity_step: z.number().int().min(1).default(1),
  status: z.enum(["active", "inactive"]).default("active"),
  sort_order: z.number().int().default(0),
  ...translationFieldsShape("service_items"),
});
const itemPatchSchema = itemSchema.partial();

const pricingPatchSchema = z
  .object({
    fixed_orders_enabled: z.boolean().optional(),
    stripe_tax_enabled: z.boolean().optional(),
    provider_commission_bps: z.number().int().min(0).max(10000).optional(),
    client_service_fee_bps: z.number().int().min(0).max(10000).optional(),
    travel_base_fee_cents: z.number().int().min(0).optional(),
    travel_included_km: z.number().int().min(0).max(1000).optional(),
    travel_per_km_cents: z.number().int().min(0).optional(),
    travel_margin_bps: z.number().int().min(0).max(10000).optional(),
    urgent_surcharge_bps: z.number().int().min(0).max(20000).optional(),
    selection_window_hours: z.number().int().min(1).max(720).optional(),
    full_refund_hours_before: z.number().int().min(0).max(720).optional(),
    late_cancel_refund_bps: z.number().int().min(0).max(10000).optional(),
    payout_delay_hours: z.number().int().min(0).max(720).optional(),
  })
  .strict();

function slugify(value: string) {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 200);
}

export function adminFixedPricingRouter() {
  const router = Router();
  router.use("/admin", authRequired, requireRole("admin"));

  // ── Prestations d'un service ─────────────────────────────────────────────
  router.get(
    "/admin/services/:id/items",
    requirePermission("platform.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      return ok(
        res,
        await query(
          `SELECT * FROM service_items WHERE service_id = ? ORDER BY sort_order ASC, name ASC`,
          [String(req.params.id)],
        ),
      );
    }),
  );

  router.post(
    "/admin/services/:id/items",
    requirePermission("platform.edit"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const serviceId = String(req.params.id);
      const service = await queryOne<any>(`SELECT id, slug FROM services WHERE id = ?`, [serviceId]);
      if (!service) throw new ApiError(404, "SERVICE_NOT_FOUND", "Service introuvable.");
      const payload = itemSchema.parse(req.body);
      const id = createId("item");
      const slug = payload.slug || `${service.slug}-${slugify(payload.name)}`;
      const taken = await queryOne<any>(`SELECT id FROM service_items WHERE slug = ?`, [slug]);
      if (taken) throw new ApiError(409, "SLUG_TAKEN", "Ce slug est deja utilise.");
      await execute(
        `INSERT INTO service_items (id, service_id, name, slug, description, image_url, unit_label, unit_price_cents,
                                    min_quantity, max_quantity, quantity_step, status, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, serviceId, payload.name, slug, payload.description ?? null, payload.image_url ?? null, payload.unit_label,
         payload.unit_price_cents, payload.min_quantity, payload.max_quantity ?? null, payload.quantity_step, payload.status, payload.sort_order],
      );
      await saveTranslations("service_items", id, payload);
      await writeAuditLog(null, req.user!.id, "service_item", id, "created", payload as Record<string, unknown>, req.ip ?? null);
      return created(res, await queryOne(`SELECT * FROM service_items WHERE id = ?`, [id]));
    }),
  );

  router.patch(
    "/admin/service-items/:id",
    requirePermission("platform.edit"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const id = String(req.params.id);
      const existing = await queryOne<any>(`SELECT * FROM service_items WHERE id = ?`, [id]);
      if (!existing) throw new ApiError(404, "SERVICE_ITEM_NOT_FOUND", "Prestation introuvable.");
      const payload = itemPatchSchema.parse(req.body);
      await saveTranslations("service_items", id, payload);
      const entries = Object.entries(payload).filter(([key, value]) => value !== undefined && !key.endsWith("_en"));
      if (entries.length > 0) {
        await execute(
          `UPDATE service_items SET ${entries.map(([key]) => `${key} = ?`).join(", ")}, updated_at = NOW() WHERE id = ?`,
          [...entries.map(([, value]) => value), id],
        );
        await writeAuditLog(null, req.user!.id, "service_item", id, "updated", payload as Record<string, unknown>, req.ip ?? null);
      }
      return ok(res, await queryOne(`SELECT * FROM service_items WHERE id = ?`, [id]));
    }),
  );

  // ── Images (upload depuis l'admin, stockees en base) ─────────────────────
  router.post(
    "/admin/media",
    requirePermission("platform.edit"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const payload = z
        .object({
          filename: z.string().min(1).max(255),
          mime_type: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif", "image/svg+xml"]),
          data_base64: z.string().min(10),
        })
        .parse(req.body);
      const data = Buffer.from(payload.data_base64.replace(/^data:[^,]+,/, ""), "base64");
      if (data.length === 0 || data.length > 5 * 1024 * 1024) {
        throw new ApiError(400, "MEDIA_TOO_LARGE", "Image vide ou trop lourde (5 Mo maximum).");
      }
      const id = createId("media");
      await execute(
        `INSERT INTO media_files (id, filename, mime_type, size_bytes, data) VALUES (?, ?, ?, ?, ?)`,
        [id, payload.filename, payload.mime_type, data.length, data],
      );
      await writeAuditLog(null, req.user!.id, "media", id, "uploaded", { filename: payload.filename, size: data.length }, req.ip ?? null);
      return created(res, { id, url: `/api/v1/media/${id}` });
    }),
  );

  // ── Réglages de tarification ─────────────────────────────────────────────
  router.get(
    "/admin/pricing-settings",
    requirePermission("platform.view"),
    asyncHandler(async (_req, res) => ok(res, await getPricingSettings())),
  );

  router.patch(
    "/admin/pricing-settings",
    requirePermission("platform.edit"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const payload = pricingPatchSchema.parse(req.body);
      const updates: Record<string, unknown> = {};
      for (const field of PRICING_INTEGER_FIELDS) {
        if (payload[field] !== undefined) updates[field] = payload[field];
      }
      if (payload.fixed_orders_enabled !== undefined) updates.fixed_orders_enabled = payload.fixed_orders_enabled ? 1 : 0;
      if (payload.stripe_tax_enabled !== undefined) updates.stripe_tax_enabled = payload.stripe_tax_enabled ? 1 : 0;
      const entries = Object.entries(updates);
      if (entries.length > 0) {
        await execute(
          `UPDATE pricing_settings SET ${entries.map(([key]) => `${key} = ?`).join(", ")}, updated_at = NOW() WHERE id = 1`,
          entries.map(([, value]) => value),
        );
        await writeAuditLog(null, req.user!.id, "pricing_settings", "1", "updated", updates, req.ip ?? null);
      }
      return ok(res, await getPricingSettings());
    }),
  );

  // ── Commandes à prix fixe et versements ──────────────────────────────────
  router.get(
    "/admin/fixed-orders",
    requirePermission("requests.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const status = typeof req.query.status === "string" && req.query.status ? req.query.status : null;
      const rows = await query<any>(
        `SELECT r.id, r.title, r.status, r.desired_date, r.total_cents, r.subtotal_cents, r.commission_cents,
                r.client_service_fee_cents, r.travel_fee_cents, r.travel_margin_cents, r.provider_payout_cents,
                r.created_at, u.email AS client_email, s.name AS service_name, z.name AS zone_name,
                p.status AS payment_status, p.total_amount_cents AS paid_cents, p.tax_amount_cents, p.refunded_amount_cents,
                m.id AS mission_id, m.status AS mission_status, m.payout_status, m.payout_error, m.payout_at,
                pp.display_name AS provider_name, pp.payouts_enabled
           FROM requests r
           JOIN users u ON u.id = r.client_user_id
           JOIN services s ON s.id = r.service_id
           JOIN zones z ON z.id = r.zone_id
           LEFT JOIN payments p ON p.id = r.order_payment_id
           LEFT JOIN missions m ON m.request_id = r.id
           LEFT JOIN provider_profiles pp ON pp.id = m.provider_profile_id
          WHERE r.pricing_mode = 'fixed'` + (status ? " AND r.status = ?" : "") + `
          ORDER BY r.created_at DESC
          LIMIT 200`,
        status ? [status] : [],
      );
      return ok(res, rows);
    }),
  );

  router.post(
    "/admin/missions/:id/payout",
    requirePermission("missions.edit"),
    asyncHandler(async (req, res) => ok(res, await transferMissionPayout(String(req.params.id), req.user!.id))),
  );

  router.post(
    "/admin/missions/:id/payout-hold",
    requirePermission("missions.edit"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const blocked = Boolean((req.body as { blocked?: boolean })?.blocked);
      const missionId = String(req.params.id);
      const mission = await queryOne<any>(`SELECT payout_status FROM missions WHERE id = ?`, [missionId]);
      if (!mission) throw new ApiError(404, "MISSION_NOT_FOUND", "Mission introuvable.");
      const allowed = blocked ? mission.payout_status === "pending" : mission.payout_status === "blocked";
      if (!allowed) throw new ApiError(409, "PAYOUT_STATE_INVALID", "Ce versement ne peut pas changer d'etat.");
      await execute(`UPDATE missions SET payout_status = ?, payout_dispute_hold = 0, updated_at = NOW() WHERE id = ?`, [blocked ? "blocked" : "pending", missionId]);
      await writeAuditLog(null, req.user!.id, "mission", missionId, blocked ? "payout_blocked" : "payout_unblocked", null, req.ip ?? null);
      return ok(res, await queryOne(`SELECT id, payout_status FROM missions WHERE id = ?`, [missionId]));
    }),
  );

  router.post(
    "/admin/requests/:id/refund",
    requirePermission("requests.edit"),
    asyncHandler(async (req, res) => {
      const percent = Number((req.body as { percent?: number })?.percent ?? 100);
      if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
        throw new ApiError(400, "REFUND_PERCENT_INVALID", "Pourcentage de remboursement invalide.");
      }
      const reason = String((req.body as { reason?: string })?.reason ?? "remboursement par l'equipe Jobizy").slice(0, 200);
      const refund = await refundOrder(String(req.params.id), Math.round(percent * 100), reason, req.user!.id);
      if (refund.pending) {
        throw new ApiError(502, "REFUND_PENDING", `Stripe a refuse le remboursement, il sera retente automatiquement : ${refund.error}`);
      }
      return ok(res, refund);
    }),
  );

  // ── Prestataires : licences et versements ───────────────────────────────
  router.get(
    "/admin/provider-profiles",
    requirePermission("users.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const search = typeof req.query.q === "string" && req.query.q.trim() ? `%${req.query.q.trim()}%` : null;
      const rows = await query<any>(
        `SELECT pp.id, pp.display_name, pp.business_name, pp.provider_status, pp.verification_status,
                pp.license_verified, pp.license_note, pp.payouts_enabled, pp.stripe_account_id IS NOT NULL AS stripe_connected,
                u.email,
                (SELECT COUNT(*) FROM missions m WHERE m.provider_profile_id = pp.id AND m.payout_status = 'pending') AS pending_payouts
           FROM provider_profiles pp
           JOIN users u ON u.id = pp.user_id` +
          (search ? " WHERE pp.display_name LIKE ? OR pp.business_name LIKE ? OR u.email LIKE ?" : "") +
          " ORDER BY pp.updated_at DESC LIMIT 200",
        search ? [search, search, search] : [],
      );
      return ok(res, rows);
    }),
  );

  router.patch(
    "/admin/provider-profiles/:id",
    requirePermission("users.edit"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const payload = z
        .object({ license_verified: z.boolean().optional(), license_note: z.string().max(500).nullable().optional() })
        .parse(req.body);
      const id = String(req.params.id);
      const updates: Record<string, unknown> = {};
      if (payload.license_verified !== undefined) updates.license_verified = payload.license_verified ? 1 : 0;
      if (payload.license_note !== undefined) updates.license_note = payload.license_note;
      const entries = Object.entries(updates);
      if (entries.length > 0) {
        await execute(`UPDATE provider_profiles SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`, [
          ...entries.map(([, value]) => value),
          id,
        ]);
        await writeAuditLog(null, req.user!.id, "provider_profile", id, "license_updated", updates, req.ip ?? null);
      }
      return ok(res, await queryOne(`SELECT id, license_verified, license_note FROM provider_profiles WHERE id = ?`, [id]));
    }),
  );

  // ── Revenus par mois ─────────────────────────────────────────────────────
  router.get(
    "/admin/revenue",
    requirePermission("dashboard.view"),
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const months = Math.min(24, Math.max(1, Number.parseInt(String(req.query.months ?? "12"), 10) || 12));
      const orders = await query<any>(
        `SELECT DATE_FORMAT(p.paid_at, '%Y-%m') AS month,
                COUNT(*) AS orders,
                SUM(p.total_amount_cents) AS gross_cents,
                SUM(p.tax_amount_cents) AS tax_cents,
                SUM(p.refunded_amount_cents) AS refunded_cents,
                SUM(COALESCE(r.commission_cents, 0)) AS commission_cents,
                SUM(COALESCE(r.client_service_fee_cents, 0)) AS client_fee_cents,
                SUM(COALESCE(r.travel_margin_cents, 0)) AS travel_margin_cents,
                SUM(COALESCE(r.urgent_surcharge_cents, 0)) AS urgent_cents
           FROM payments p
           JOIN requests r ON r.id = p.related_entity_id
          WHERE p.payment_type = 'service_order'
            AND p.status IN ('paid', 'partially_refunded', 'refunded')
            AND p.paid_at >= DATE_SUB(DATE_FORMAT(NOW(), '%Y-%m-01'), INTERVAL ? MONTH)
          GROUP BY month`,
        [months - 1],
      );
      const others = await query<any>(
        `SELECT DATE_FORMAT(paid_at, '%Y-%m') AS month, payment_type, SUM(total_amount_cents) AS total_cents
           FROM payments
          WHERE payment_type IN ('provider_subscription', 'request_publication', 'client_subscription')
            AND status = 'paid'
            AND paid_at >= DATE_SUB(DATE_FORMAT(NOW(), '%Y-%m-01'), INTERVAL ? MONTH)
          GROUP BY month, payment_type`,
        [months - 1],
      );
      const payouts = await query<any>(
        `SELECT DATE_FORMAT(payout_at, '%Y-%m') AS month, SUM(provider_payout_cents) AS total_cents
           FROM missions
          WHERE payout_status = 'transferred'
            AND payout_at >= DATE_SUB(DATE_FORMAT(NOW(), '%Y-%m-01'), INTERVAL ? MONTH)
          GROUP BY month`,
        [months - 1],
      );
      const pending = await queryOne<{ total: number; count: number }>(
        `SELECT COALESCE(SUM(provider_payout_cents), 0) AS total, COUNT(*) AS count FROM missions WHERE payout_status IN ('pending', 'blocked')`,
      );

      const result: any[] = [];
      const now = new Date();
      for (let index = months - 1; index >= 0; index -= 1) {
        const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1));
        const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
        const order = orders.find((row) => row.month === month) ?? {};
        const other = (type: string) => Number(others.find((row) => row.month === month && row.payment_type === type)?.total_cents ?? 0);
        const commission = Number(order.commission_cents ?? 0);
        const clientFee = Number(order.client_fee_cents ?? 0);
        const travelMargin = Number(order.travel_margin_cents ?? 0);
        const providerSubs = other("provider_subscription");
        const clientSubs = other("client_subscription");
        const publication = other("request_publication");
        result.push({
          month,
          orders: Number(order.orders ?? 0),
          gross_cents: Number(order.gross_cents ?? 0),
          tax_cents: Number(order.tax_cents ?? 0),
          refunded_cents: Number(order.refunded_cents ?? 0),
          urgent_cents: Number(order.urgent_cents ?? 0),
          commission_cents: commission,
          client_fee_cents: clientFee,
          travel_margin_cents: travelMargin,
          provider_subscription_cents: providerSubs,
          client_subscription_cents: clientSubs,
          publication_fee_cents: publication,
          payouts_cents: Number(payouts.find((row) => row.month === month)?.total_cents ?? 0),
          platform_revenue_cents: commission + clientFee + travelMargin + providerSubs + clientSubs + publication,
        });
      }
      return ok(res, { months: result, pending_payouts_cents: Number(pending?.total ?? 0), pending_payouts_count: Number(pending?.count ?? 0) });
    }),
  );

  return router;
}
