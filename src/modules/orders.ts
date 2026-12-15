import { Router } from "express";
import { z } from "zod";
import { authRequired } from "../core/auth";
import { execute, hasColumn, query, queryOne, withTransaction } from "../core/db";
import { ApiError } from "../core/errors";
import { asyncHandler, created, ok } from "../core/http";
import { createId } from "../core/store";
import { sendEventEmail } from "../services/email";
import { ensureFixedPricingSchema } from "../services/fixed-pricing-schema";
import { localizedColumn, localizedColumns, requestLocale } from "../services/catalog-i18n";
import { finalizeOrderPayment, notifyUser } from "../services/orders";
import { computeOrderPrice, getPricingSettings } from "../services/pricing";
import { getStripeClient } from "../services/stripe";

const orderLinesSchema = z
  .array(z.object({ service_item_id: z.string().min(1), quantity: z.number().int().positive().max(1000) }))
  .min(1)
  .max(50);

const previewSchema = z.object({
  service_id: z.string().min(1),
  items: orderLinesSchema,
  urgency: z.enum(["low", "standard", "high", "urgent"]).default("standard"),
});

const orderCreateSchema = previewSchema.extend({
  zone_id: z.string().min(1),
  desired_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time_window_start: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).nullable().optional(),
  time_window_end: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).nullable().optional(),
  address_line: z.string().min(3).max(255),
  postal_code: z.string().max(20).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  success_url: z.string().url().optional(),
  cancel_url: z.string().url().optional(),
});

function frontendBase(req: any) {
  const frontendUrl = (process.env.FRONTEND_URL ?? "http://localhost:5173").replace(/\/$/, "");
  const locale = req.header("Accept-Language")?.includes("en-CA") ? "en-CA" : "fr-CA";
  return { frontendUrl, locale };
}

async function loadOrderItems(requestId: string) {
  return query<any>(
    `SELECT ri.id, ri.service_item_id, ri.name_snapshot AS name, ri.unit_label_snapshot AS unit_label,
            ri.unit_price_cents, ri.quantity, ri.line_total_cents, si.image_url
       FROM request_items ri
       LEFT JOIN service_items si ON si.id = ri.service_item_id
      WHERE ri.request_id = ?
      ORDER BY ri.created_at ASC, ri.name_snapshot ASC`,
    [requestId],
  );
}

export function ordersRouter() {
  const router = Router();

  // Images du catalogue (public, mises en cache par le navigateur).
  router.get(
    "/media/:id",
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const file = await queryOne<{ mime_type: string; data: Buffer }>(
        `SELECT mime_type, data FROM media_files WHERE id = ?`,
        [String(req.params.id)],
      );
      if (!file) throw new ApiError(404, "MEDIA_NOT_FOUND", "Image introuvable.");
      res.setHeader("Content-Type", file.mime_type);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.end(file.data);
    }),
  );

  // Catalogue : prestations d'un service à prix fixe (public).
  router.get(
    "/services/:id/items",
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const serviceId = String(req.params.id);
      const locale = requestLocale(req);
      const serviceTexts = await localizedColumns(locale, "services", "s", ["name", "description", "pricing_note"]);
      const categoryName = await localizedColumn(locale, "categories", "c", "name", "category_name");
      const itemTexts = await localizedColumns(locale, "service_items", "service_items", ["name", "description", "unit_label"]);
      const service = await queryOne<any>(
        `SELECT s.id, s.slug, s.image_url, s.category_id, s.pricing_mode, ${serviceTexts},
                s.urgent_allowed, s.requires_license, ${categoryName}, c.icon AS category_icon
           FROM services s JOIN categories c ON c.id = s.category_id
          WHERE (s.id = ? OR s.slug = ?) AND s.status = 'active'`,
        [serviceId, serviceId],
      );
      if (!service) throw new ApiError(404, "SERVICE_NOT_FOUND", "Service introuvable.");
      const items = await query<any>(
        `SELECT id, slug, image_url, ${itemTexts}, unit_price_cents, min_quantity, max_quantity, quantity_step, sort_order
           FROM service_items
          WHERE service_id = ? AND status = 'active'
          ORDER BY sort_order ASC, name ASC`,
        [service.id],
      );
      const settings = await getPricingSettings();
      return ok(res, {
        service: { ...service, urgent_allowed: Number(service.urgent_allowed) === 1, requires_license: Number(service.requires_license) === 1 },
        items,
        settings: {
          fixed_orders_enabled: settings.fixed_orders_enabled,
          client_service_fee_bps: settings.client_service_fee_bps,
          urgent_surcharge_bps: settings.urgent_surcharge_bps,
          travel_base_fee_cents: settings.travel_base_fee_cents,
          travel_included_km: settings.travel_included_km,
          selection_window_hours: settings.selection_window_hours,
          stripe_tax_enabled: settings.stripe_tax_enabled,
        },
      });
    }),
  );

  // Prix d'un panier, recalculé côté serveur (public, sert au récapitulatif en direct).
  router.post(
    "/orders/preview",
    asyncHandler(async (req, res) => {
      const payload = previewSchema.parse(req.body);
      const price = await computeOrderPrice(payload, requestLocale(req));
      const { commission_cents, commission_rate_bps, travel_margin_cents, provider_payout_cents, ...clientView } = price;
      void commission_cents; void commission_rate_bps; void travel_margin_cents; void provider_payout_cents;
      return ok(res, clientView);
    }),
  );

  // Création de la commande + session de paiement Stripe.
  router.post(
    "/orders",
    authRequired,
    asyncHandler(async (req, res) => {
      const payload = orderCreateSchema.parse(req.body);
      const settings = await getPricingSettings();
      if (!settings.fixed_orders_enabled) {
        throw new ApiError(403, "FIXED_ORDERS_DISABLED", "Les reservations a prix fixe sont desactivees.");
      }
      const zone = await queryOne<any>(`SELECT id, name, status FROM zones WHERE id = ?`, [payload.zone_id]);
      if (!zone || zone.status !== "active") throw new ApiError(400, "ZONE_INVALID", "La zone doit etre active.");
      if (payload.desired_date < new Date().toISOString().slice(0, 10)) {
        throw new ApiError(400, "DATE_IN_PAST", "Choisissez une date a venir.");
      }

      const price = await computeOrderPrice(payload);
      const summary = price.lines.map((line) => `${line.quantity} × ${line.name}`).join(", ");
      const title = `${price.service_name} : ${summary}`.slice(0, 250);
      const description = [
        payload.description?.trim() || null,
        `Prestations : ${summary}.`,
        `Adresse : ${payload.address_line}${payload.postal_code ? `, ${payload.postal_code}` : ""} (${zone.name}).`,
      ].filter(Boolean).join("\n");

      const requestId = createId("req");
      const hasCategoryId = await hasColumn("requests", "category_id");
      await withTransaction(async (connection) => {
        const columns = [
          "id", "client_user_id", ...(hasCategoryId ? ["category_id"] : []), "service_id", "zone_id", "title", "description",
          "desired_date", "time_window_start", "time_window_end", "urgency", "budget_min_cents", "budget_max_cents", "work_mode",
          "status", "pricing_mode", "address_line", "postal_code", "subtotal_cents", "urgent_surcharge_cents", "travel_fee_cents",
          "client_service_fee_cents", "discount_cents", "tax_cents", "total_cents", "commission_rate_bps", "commission_cents",
          "travel_margin_cents", "provider_payout_cents",
        ];
        const values = [
          requestId, req.user!.id, ...(hasCategoryId ? [price.category_id] : []), price.service_id, payload.zone_id, title, description,
          payload.desired_date, payload.time_window_start ?? null, payload.time_window_end ?? null, payload.urgency,
          price.total_cents, price.total_cents, "onsite", "payment_pending", "fixed", payload.address_line, payload.postal_code ?? null,
          price.subtotal_cents, price.urgent_surcharge_cents, price.travel_fee_cents, price.client_service_fee_cents, price.discount_cents,
          0, price.total_cents, price.commission_rate_bps, price.commission_cents, price.travel_margin_cents, price.provider_payout_cents,
        ];
        await connection.execute(
          `INSERT INTO requests (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          values,
        );
        for (const line of price.lines) {
          await connection.execute(
            `INSERT INTO request_items (id, request_id, service_item_id, name_snapshot, unit_label_snapshot, unit_price_cents, quantity, line_total_cents)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [createId("ritem"), requestId, line.service_item_id, line.name, line.unit_label, line.unit_price_cents, line.quantity, line.line_total_cents],
          );
        }
      });

      const { frontendUrl, locale } = frontendBase(req);
      const withRequestId = (url: string) => {
        const parsed = new URL(url);
        parsed.searchParams.set("request_id", requestId);
        return parsed.toString();
      };
      const successUrl = withRequestId(payload.success_url ?? `${frontendUrl}/${locale}/app/demandes?order_payment=success`);
      const cancelUrl = withRequestId(payload.cancel_url ?? `${frontendUrl}/${locale}/app/demandes?order_payment=cancelled`);
      const currency = price.currency.toLowerCase();
      const taxBehavior = settings.stripe_tax_enabled ? { tax_behavior: "exclusive" as const } : {};
      const lineItems = [
        ...price.lines.map((line) => ({
          quantity: line.quantity,
          price_data: {
            currency,
            unit_amount: line.unit_price_cents,
            product_data: { name: line.name, description: `${price.service_name} · ${line.unit_label}` },
            ...taxBehavior,
          },
        })),
        ...(price.urgent_surcharge_cents > 0
          ? [{ quantity: 1, price_data: { currency, unit_amount: price.urgent_surcharge_cents, product_data: { name: "Supplement intervention urgente" }, ...taxBehavior } }]
          : []),
        ...(price.travel_fee_cents > 0
          ? [{ quantity: 1, price_data: { currency, unit_amount: price.travel_fee_cents, product_data: { name: "Frais de deplacement" }, ...taxBehavior } }]
          : []),
        ...(price.client_service_fee_cents > 0
          ? [{ quantity: 1, price_data: { currency, unit_amount: price.client_service_fee_cents, product_data: { name: "Frais de service Jobizy" }, ...taxBehavior } }]
          : []),
      ];

      let checkoutSession;
      try {
        checkoutSession = await getStripeClient().checkout.sessions.create({
          mode: "payment",
          customer_email: req.user!.email,
          line_items: lineItems,
          success_url: successUrl,
          cancel_url: cancelUrl,
          ...(settings.stripe_tax_enabled ? { automatic_tax: { enabled: true }, billing_address_collection: "required" as const } : {}),
          payment_intent_data: { transfer_group: `request_${requestId}`, metadata: { local_request_id: requestId } },
          metadata: { local_request_id: requestId, user_id: req.user!.id, kind: "service_order" },
        });
      } catch (error) {
        await execute(`UPDATE requests SET status = 'cancelled', updated_at = NOW() WHERE id = ?`, [requestId]);
        const message = error instanceof Error ? error.message : "Erreur Stripe";
        throw new ApiError(502, "CHECKOUT_FAILED", `Le paiement n'a pas pu etre prepare : ${message}`);
      }

      const paymentId = createId("pay");
      await execute(
        `INSERT INTO payments (id, user_id, payment_type, related_entity_type, related_entity_id,
          amount_cents, tax_amount_cents, total_amount_cents, currency, provider, provider_checkout_session_id, status)
         VALUES (?, ?, 'service_order', 'order', ?, ?, 0, ?, ?, 'stripe', ?, 'pending')`,
        [paymentId, req.user!.id, requestId, price.total_cents, price.total_cents, price.currency, checkoutSession.id],
      );
      await execute(`UPDATE requests SET order_payment_id = ?, payment_id = ? WHERE id = ?`, [paymentId, paymentId, requestId]);

      return created(res, { request_id: requestId, checkout_url: checkoutSession.url, total_cents: price.total_cents, currency: price.currency });
    }),
  );

  // Paiement d'une commande en attente (ex. le client a fermé la page Stripe).
  router.post(
    "/orders/:id/checkout",
    authRequired,
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const requestRow = await queryOne<any>(`SELECT * FROM requests WHERE id = ?`, [String(req.params.id)]);
      if (!requestRow || requestRow.client_user_id !== req.user!.id) throw new ApiError(404, "REQUEST_NOT_FOUND", "Commande introuvable.");
      if (requestRow.status !== "payment_pending") throw new ApiError(409, "ORDER_NOT_PAYABLE", "Cette commande n'attend pas de paiement.");
      const payment = await queryOne<any>(
        `SELECT * FROM payments WHERE id = ? AND payment_type = 'service_order'`,
        [requestRow.order_payment_id],
      );
      if (!payment?.provider_checkout_session_id) throw new ApiError(404, "PAYMENT_NOT_FOUND", "Paiement introuvable.");
      const session = await getStripeClient().checkout.sessions.retrieve(payment.provider_checkout_session_id);
      if (session.status === "open" && session.url) return ok(res, { checkout_url: session.url });
      throw new ApiError(410, "CHECKOUT_EXPIRED", "La session de paiement a expire. Refaites la reservation.");
    }),
  );

  // Vérifie le paiement auprès de Stripe au retour du client (sans attendre le webhook).
  router.post(
    "/orders/:id/confirm-payment",
    authRequired,
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const requestRow = await queryOne<any>(`SELECT * FROM requests WHERE id = ?`, [String(req.params.id)]);
      if (!requestRow || requestRow.client_user_id !== req.user!.id) throw new ApiError(404, "REQUEST_NOT_FOUND", "Commande introuvable.");
      if (!requestRow.order_payment_id) throw new ApiError(404, "PAYMENT_NOT_FOUND", "Paiement introuvable.");
      const outcome = await finalizeOrderPayment(requestRow.order_payment_id);
      return ok(res, { ...outcome, request: await queryOne<any>(`SELECT * FROM requests WHERE id = ?`, [requestRow.id]) });
    }),
  );

  // Détail d'une commande (client, ou prestataire à qui elle a été proposée).
  router.get(
    "/orders/:id",
    authRequired,
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const requestRow = await queryOne<any>(
        `SELECT r.*, ${await localizedColumn(requestLocale(req), "services", "s", "name", "service_name")}, z.name AS zone_name
           FROM requests r JOIN services s ON s.id = r.service_id JOIN zones z ON z.id = r.zone_id
          WHERE r.id = ?`,
        [String(req.params.id)],
      );
      if (!requestRow) throw new ApiError(404, "REQUEST_NOT_FOUND", "Commande introuvable.");
      const isClient = requestRow.client_user_id === req.user!.id;
      if (!isClient) {
        const profile = await queryOne<any>(`SELECT id FROM provider_profiles WHERE user_id = ?`, [req.user!.id]);
        const match = profile
          ? await queryOne<any>(`SELECT id FROM matches WHERE request_id = ? AND provider_profile_id = ?`, [requestRow.id, profile.id])
          : null;
        if (!match) throw new ApiError(403, "REQUEST_FORBIDDEN", "Acces refuse a cette commande.");
      }
      const items = await loadOrderItems(requestRow.id);
      const base = {
        id: requestRow.id,
        title: requestRow.title,
        status: requestRow.status,
        pricing_mode: requestRow.pricing_mode,
        service_name: requestRow.service_name,
        zone_name: requestRow.zone_name,
        desired_date: requestRow.desired_date,
        time_window_start: requestRow.time_window_start,
        time_window_end: requestRow.time_window_end,
        urgency: requestRow.urgency,
        selection_deadline_at: requestRow.selection_deadline_at,
        items,
      };
      if (isClient) {
        return ok(res, {
          ...base,
          address_line: requestRow.address_line,
          postal_code: requestRow.postal_code,
          subtotal_cents: requestRow.subtotal_cents,
          urgent_surcharge_cents: requestRow.urgent_surcharge_cents,
          travel_fee_cents: requestRow.travel_fee_cents,
          client_service_fee_cents: requestRow.client_service_fee_cents,
          discount_cents: requestRow.discount_cents,
          tax_cents: requestRow.tax_cents,
          total_cents: requestRow.total_cents,
        });
      }
      return ok(res, { ...base, provider_payout_cents: requestRow.provider_payout_cents });
    }),
  );

  // Le prestataire se déclare disponible : crée une offre au prix fixe que le client pourra choisir.
  router.post(
    "/orders/:id/available",
    authRequired,
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const requestRow = await queryOne<any>(`SELECT * FROM requests WHERE id = ?`, [String(req.params.id)]);
      if (!requestRow || requestRow.pricing_mode !== "fixed") throw new ApiError(404, "REQUEST_NOT_FOUND", "Commande introuvable.");
      if (!["published", "in_discussion"].includes(requestRow.status)) {
        throw new ApiError(409, "REQUEST_NOT_OPEN", "Cette commande n'est plus ouverte.");
      }
      if (requestRow.selection_deadline_at && new Date(requestRow.selection_deadline_at).getTime() < Date.now()) {
        throw new ApiError(409, "REQUEST_NOT_OPEN", "Le delai de cette commande est depasse.");
      }
      const profile = await queryOne<any>(`SELECT * FROM provider_profiles WHERE user_id = ?`, [req.user!.id]);
      if (!profile || profile.provider_status !== "active") {
        throw new ApiError(403, "PROVIDER_NOT_ACTIVE", "Le profil prestataire doit etre actif.");
      }
      const match = await queryOne<any>(
        `SELECT id FROM matches WHERE request_id = ? AND provider_profile_id = ? AND is_visible_to_provider = 1`,
        [requestRow.id, profile.id],
      );
      const covers = await queryOne<any>(
        `SELECT 1 AS ok
           FROM provider_services ps
           JOIN provider_zones pz ON pz.provider_profile_id = ps.provider_profile_id AND pz.zone_id = ?
           JOIN services s ON s.id = ps.service_id
          WHERE ps.provider_profile_id = ? AND ps.service_id = ? AND ps.status = 'active'
            AND (s.requires_license = 0 OR ? = 1)`,
        [requestRow.zone_id, profile.id, requestRow.service_id, Number(profile.license_verified ?? 0)],
      );
      if (!match && !covers) throw new ApiError(403, "REQUEST_FORBIDDEN", "Cette commande ne correspond pas a vos services et zones.");
      const existing = await queryOne<any>(`SELECT id, status FROM quotes WHERE request_id = ? AND provider_profile_id = ?`, [requestRow.id, profile.id]);
      if (existing) throw new ApiError(409, "QUOTE_ALREADY_EXISTS", "Vous vous etes deja declare disponible.");

      const [hasOffersCount, hasNewOffersCount, hasActionRequired] = await Promise.all([
        hasColumn("requests", "offers_count"),
        hasColumn("requests", "new_offers_count"),
        hasColumn("requests", "action_required_client"),
      ]);
      const quoteId = createId("quote");
      await withTransaction(async (connection) => {
        await connection.execute(
          `INSERT INTO quotes (id, request_id, provider_profile_id, message, estimated_price_cents, proposed_date, proposed_time_window, status, is_fixed_price)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', 1)`,
          [
            quoteId,
            requestRow.id,
            profile.id,
            "Disponible pour cette commande au prix fixe.",
            requestRow.total_cents,
            requestRow.desired_date,
            requestRow.time_window_start && requestRow.time_window_end
              ? `${String(requestRow.time_window_start).slice(0, 5)}-${String(requestRow.time_window_end).slice(0, 5)}`
              : null,
          ],
        );
        if (!match) {
          await connection.execute(
            `INSERT INTO matches (id, request_id, provider_profile_id, match_score, match_reason, is_visible_to_provider, notified_at, responded_at)
             VALUES (?, ?, ?, 90, ?, 1, NOW(), NOW())`,
            [createId("match"), requestRow.id, profile.id, JSON.stringify({ reason: "fixed_price_order" })],
          );
        } else {
          await connection.execute(`UPDATE matches SET responded_at = NOW() WHERE id = ?`, [match.id]);
        }
        const assignments = [
          ...(hasOffersCount ? ["offers_count = offers_count + 1"] : []),
          ...(hasNewOffersCount ? ["new_offers_count = new_offers_count + 1"] : []),
          ...(hasActionRequired ? ["action_required_client = 1"] : []),
          "status = CASE WHEN status = 'published' THEN 'in_discussion' ELSE status END",
          "updated_at = NOW()",
        ];
        await connection.execute(`UPDATE requests SET ${assignments.join(", ")} WHERE id = ?`, [requestRow.id]);
        await notifyUser(
          connection,
          requestRow.client_user_id,
          "quote_received",
          "Un prestataire est disponible",
          `${profile.display_name || profile.business_name} est disponible pour « ${requestRow.title} ». Choisissez votre prestataire.`,
        );
      });
      void sendEventEmail({
        userId: requestRow.client_user_id,
        type: "quote_received",
        title: "Un prestataire est disponible",
        body: `${profile.display_name || profile.business_name} est disponible pour « ${requestRow.title} ». Choisissez votre prestataire depuis votre espace Jobizy.`,
      });
      return created(res, await queryOne<any>(`SELECT * FROM quotes WHERE id = ?`, [quoteId]));
    }),
  );

  // ── Versements prestataire (Stripe Connect Express) ───────────────────────
  router.get(
    "/provider-profiles/me/payouts",
    authRequired,
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const profile = await queryOne<any>(`SELECT id, stripe_account_id, payouts_enabled FROM provider_profiles WHERE user_id = ?`, [req.user!.id]);
      if (!profile) throw new ApiError(404, "PROVIDER_PROFILE_NOT_FOUND", "Profil prestataire introuvable.");
      let payoutsEnabled = Number(profile.payouts_enabled) === 1;
      let detailsSubmitted = false;
      if (profile.stripe_account_id) {
        try {
          const account = await getStripeClient().accounts.retrieve(profile.stripe_account_id);
          payoutsEnabled = Boolean(account.payouts_enabled);
          detailsSubmitted = Boolean(account.details_submitted);
          if (payoutsEnabled !== (Number(profile.payouts_enabled) === 1)) {
            await execute(`UPDATE provider_profiles SET payouts_enabled = ? WHERE id = ?`, [payoutsEnabled ? 1 : 0, profile.id]);
          }
        } catch {
          // Compte inaccessible : on garde la dernière valeur connue.
        }
      }
      const pending = await queryOne<{ total: number }>(
        `SELECT COALESCE(SUM(provider_payout_cents), 0) AS total FROM missions WHERE provider_profile_id = ? AND payout_status = 'pending'`,
        [profile.id],
      );
      const paid = await queryOne<{ total: number }>(
        `SELECT COALESCE(SUM(provider_payout_cents), 0) AS total FROM missions WHERE provider_profile_id = ? AND payout_status = 'transferred'`,
        [profile.id],
      );
      return ok(res, {
        connected: Boolean(profile.stripe_account_id),
        details_submitted: detailsSubmitted,
        payouts_enabled: payoutsEnabled,
        pending_payout_cents: Number(pending?.total ?? 0),
        transferred_payout_cents: Number(paid?.total ?? 0),
      });
    }),
  );

  router.post(
    "/provider-profiles/me/payouts/onboarding",
    authRequired,
    asyncHandler(async (req, res) => {
      await ensureFixedPricingSchema();
      const profile = await queryOne<any>(`SELECT id, stripe_account_id FROM provider_profiles WHERE user_id = ?`, [req.user!.id]);
      if (!profile) throw new ApiError(404, "PROVIDER_PROFILE_NOT_FOUND", "Profil prestataire introuvable.");
      const stripe = getStripeClient();
      let accountId = profile.stripe_account_id as string | null;
      try {
        if (!accountId) {
          const account = await stripe.accounts.create({
            type: "express",
            country: "CA",
            email: req.user!.email,
            capabilities: { transfers: { requested: true } },
            metadata: { local_provider_profile_id: profile.id },
          });
          accountId = account.id;
          await execute(`UPDATE provider_profiles SET stripe_account_id = ? WHERE id = ?`, [accountId, profile.id]);
        }
        const { frontendUrl, locale } = frontendBase(req);
        const link = await stripe.accountLinks.create({
          account: accountId,
          type: "account_onboarding",
          refresh_url: `${frontendUrl}/${locale}/pro/parametres?payouts=refresh`,
          return_url: `${frontendUrl}/${locale}/pro/parametres?payouts=done`,
        });
        return ok(res, { url: link.url });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Erreur Stripe";
        throw new ApiError(502, "STRIPE_CONNECT_FAILED", `Configuration des versements impossible : ${message}`);
      }
    }),
  );

  return router;
}
