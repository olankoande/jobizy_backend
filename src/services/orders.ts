/**
 * Cycle de vie d'une commande à prix fixe :
 *  paiement confirmé → demande publiée et envoyée aux prestataires de la zone
 *  → les prestataires se déclarent disponibles → le client en choisit un (mission)
 *  → mission terminée → versement au prestataire (Stripe Connect) après le délai réglé.
 * Sans choix avant la date limite, la commande expire et le client est remboursé.
 */
import { PoolConnection } from "mysql2/promise";
import Stripe from "stripe";
import { execute, query, queryOne, withTransaction } from "../core/db";
import { ApiError } from "../core/errors";
import { createId } from "../core/store";
import { sendEventEmail } from "./email";
import { ensureFixedPricingSchema } from "./fixed-pricing-schema";
import { createInvoiceForPayment } from "./invoice";
import { getPricingSettings } from "./pricing";
import { sendPushToUser } from "./push";
import { writeAuditLog } from "./request-publication";
import { getStripeClient } from "./stripe";

const fmtMoney = (cents: number, currency = "CAD") =>
  new Intl.NumberFormat("fr-CA", { style: "currency", currency }).format(cents / 100);

export async function notifyUser(connection: PoolConnection | null, userId: string, type: string, title: string, body: string) {
  const sql = `INSERT INTO notifications (id, user_id, type, title, body, channel, is_read, sent_at)
               VALUES (?, ?, ?, ?, ?, 'in_app', 0, NOW())`;
  const params = [createId("notif"), userId, type, title, body];
  if (connection) await connection.execute(sql, params);
  else await execute(sql, params);

  queryOne<{ push_enabled: number }>(`SELECT push_enabled FROM notification_preferences WHERE user_id = ?`, [userId])
    .then((prefs) => (prefs?.push_enabled ? sendPushToUser(userId, { title, body }) : undefined))
    .catch(() => undefined);
}

/** Envoie la commande aux prestataires actifs qui couvrent ce service et cette zone. */
export async function matchFixedOrder(connection: PoolConnection, requestRow: any) {
  const [providers] = await connection.query<any[]>(
    `SELECT DISTINCT pp.id, pp.user_id
       FROM provider_profiles pp
       JOIN provider_services ps ON ps.provider_profile_id = pp.id AND ps.service_id = ? AND ps.status = 'active'
       JOIN provider_zones pz ON pz.provider_profile_id = pp.id AND pz.zone_id = ?
       JOIN services s ON s.id = ps.service_id
      WHERE pp.provider_status = 'active'
        AND pp.user_id != ?
        AND (s.requires_license = 0 OR pp.license_verified = 1)`,
    [requestRow.service_id, requestRow.zone_id, requestRow.client_user_id],
  );

  let created = 0;
  for (const provider of providers as any[]) {
    const [existing] = await connection.query<any[]>(
      `SELECT id FROM matches WHERE request_id = ? AND provider_profile_id = ?`,
      [requestRow.id, provider.id],
    );
    if ((existing as any[]).length > 0) continue;
    await connection.execute(
      `INSERT INTO matches (id, request_id, provider_profile_id, match_score, match_reason, is_visible_to_provider, notified_at)
       VALUES (?, ?, ?, 90, ?, 1, NOW())`,
      [createId("match"), requestRow.id, provider.id, JSON.stringify({ reason: "fixed_price_order" })],
    );
    const payout = fmtMoney(Number(requestRow.provider_payout_cents ?? 0));
    await notifyUser(connection, provider.user_id, "fixed_order_matched", "Nouvelle commande a prix fixe", `${requestRow.title} · vous recevez ${payout}`);
    void sendEventEmail({
      userId: provider.user_id,
      type: "new_match",
      title: "Nouvelle commande a prix fixe",
      body: `${requestRow.title}\n\nMontant que vous recevrez : ${payout}. Indiquez si vous etes disponible depuis votre espace prestataire.`,
    });
    created += 1;
  }
  return created;
}

function paymentIntentIdOf(session: Stripe.Checkout.Session) {
  return typeof session.payment_intent === "string"
    ? session.payment_intent
    : (session.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;
}

/**
 * Confirme le paiement d'une commande (appelé par le webhook Stripe ou au retour du client).
 * Idempotent : un deuxième appel ne republie pas la commande.
 */
export async function finalizeOrderPayment(paymentId: string, knownSession?: Stripe.Checkout.Session | null) {
  await ensureFixedPricingSchema();
  const payment = await queryOne<any>(`SELECT * FROM payments WHERE id = ?`, [paymentId]);
  if (!payment || payment.payment_type !== "service_order") {
    throw new ApiError(404, "PAYMENT_NOT_FOUND", "Paiement introuvable.");
  }

  let session = knownSession ?? null;
  if (payment.status !== "paid") {
    if (!session) {
      if (!payment.provider_checkout_session_id) {
        throw new ApiError(402, "ORDER_PAYMENT_REQUIRED", "Paiement non confirme.");
      }
      session = await getStripeClient().checkout.sessions.retrieve(payment.provider_checkout_session_id);
    }
    if (session.payment_status !== "paid") {
      throw new ApiError(402, "ORDER_PAYMENT_REQUIRED", "Paiement non encore confirme par Stripe.");
    }
  }

  const settings = await getPricingSettings();
  let invoice: any = null;
  const outcome = await withTransaction(async (connection) => {
    const [lockedRows] = await connection.query<any[]>(`SELECT * FROM payments WHERE id = ? FOR UPDATE`, [payment.id]);
    const locked = (lockedRows as any[])[0];
    const [requestRows] = await connection.query<any[]>(`SELECT * FROM requests WHERE id = ? FOR UPDATE`, [payment.related_entity_id]);
    const requestRow = (requestRows as any[])[0];
    if (!requestRow) throw new ApiError(404, "REQUEST_NOT_FOUND", "Commande introuvable.");

    if (locked.status !== "paid" && session) {
      const taxCents = Number(session.total_details?.amount_tax ?? 0);
      const totalCents = Number(session.amount_total ?? locked.total_amount_cents);
      await connection.execute(
        `UPDATE payments
            SET status = 'paid', paid_at = COALESCE(paid_at, NOW()),
                provider_payment_intent_id = COALESCE(provider_payment_intent_id, ?),
                tax_amount_cents = ?, total_amount_cents = ?, updated_at = NOW()
          WHERE id = ?`,
        [paymentIntentIdOf(session), taxCents, totalCents, locked.id],
      );
      await connection.execute(
        `UPDATE requests SET tax_cents = ?, total_cents = ?, updated_at = NOW() WHERE id = ?`,
        [taxCents, totalCents, requestRow.id],
      );
      invoice = await createInvoiceForPayment(connection, {
        paymentId: locked.id,
        userId: locked.user_id,
        subtotalCents: Number(locked.amount_cents),
        taxCents,
        totalCents,
        currency: locked.currency,
        billingName: null,
      });
    }

    if (requestRow.status !== "payment_pending") {
      return { published: false, requestId: requestRow.id, matches: 0 };
    }

    await connection.execute(
      `UPDATE requests
          SET status = 'published', published_at = NOW(),
              selection_deadline_at = DATE_ADD(NOW(), INTERVAL ? HOUR),
              expires_at = DATE_ADD(NOW(), INTERVAL ? HOUR),
              updated_at = NOW()
        WHERE id = ?`,
      [settings.selection_window_hours, settings.selection_window_hours, requestRow.id],
    );
    const [freshRows] = await connection.query<any[]>(`SELECT * FROM requests WHERE id = ?`, [requestRow.id]);
    const fresh = (freshRows as any[])[0];
    const matches = await matchFixedOrder(connection, fresh);
    await notifyUser(
      connection,
      fresh.client_user_id,
      "fixed_order_paid",
      "Reservation confirmee",
      `${fresh.title} : paiement recu. Les prestataires disponibles vont se manifester, vous choisirez celui qui vous convient.`,
    );
    return { published: true, requestId: requestRow.id, matches, clientUserId: fresh.client_user_id, title: fresh.title };
  });

  if (outcome.published && outcome.clientUserId) {
    void sendEventEmail({
      userId: outcome.clientUserId,
      type: "request_published",
      title: "Reservation confirmee",
      body: `Votre paiement pour « ${outcome.title} » est confirme.\n\nLes prestataires disponibles de votre zone vont se manifester. Vous choisirez celui qui vous convient depuis votre espace. Sans choix sous ${settings.selection_window_hours} h, la commande est annulee et remboursee.${invoice?.invoice_number ? `\n\nRecu n° ${invoice.invoice_number}.` : ""}`,
    });
  }
  return outcome;
}

/** Rembourse une commande, totalement ou en partie (en points de base du montant payé). */
export async function refundOrder(
  requestId: string,
  refundBps: number,
  reason: string,
  actorUserId: string | null,
) {
  await ensureFixedPricingSchema();
  const payment = await queryOne<any>(
    `SELECT * FROM payments
      WHERE payment_type = 'service_order' AND related_entity_id = ?
      ORDER BY created_at DESC LIMIT 1`,
    [requestId],
  );
  if (!payment || !["paid", "partially_refunded"].includes(payment.status)) {
    return { refunded_cents: 0, skipped: true };
  }
  const paid = Number(payment.total_amount_cents);
  const already = Number(payment.refunded_amount_cents ?? 0);
  const target = Math.min(paid, Math.round((paid * Math.max(0, Math.min(10_000, refundBps))) / 10_000));
  const amount = Math.max(0, target - already);
  if (amount === 0) return { refunded_cents: 0, skipped: true };
  if (!payment.provider_payment_intent_id) {
    throw new ApiError(409, "PAYMENT_INTENT_MISSING", "Paiement Stripe introuvable pour ce remboursement.");
  }

  const refund = await getStripeClient().refunds.create({
    payment_intent: payment.provider_payment_intent_id,
    amount,
    metadata: { local_request_id: requestId, reason },
  });
  const totalRefunded = already + amount;
  await execute(
    `UPDATE payments SET refunded_amount_cents = ?, status = ?, updated_at = NOW() WHERE id = ?`,
    [totalRefunded, totalRefunded >= paid ? "refunded" : "partially_refunded", payment.id],
  );
  await writeAuditLog(null, actorUserId, "payment", payment.id, "refunded", { amount_cents: amount, reason, stripe_refund_id: refund.id });
  await notifyUser(null, payment.user_id, "order_refunded", "Remboursement effectue", `${fmtMoney(amount, payment.currency)} rembourses (${reason}).`);
  return { refunded_cents: amount, skipped: false };
}

/** Pourcentage remboursé quand le client annule après le choix du prestataire. */
export async function clientCancellationRefundBps(requestRow: any) {
  const settings = await getPricingSettings();
  if (!requestRow.desired_date) return 10_000;
  const start = new Date(`${String(requestRow.desired_date).slice(0, 10)}T${requestRow.time_window_start ?? "08:00:00"}`);
  const hoursBefore = (start.getTime() - Date.now()) / 3_600_000;
  return hoursBefore >= settings.full_refund_hours_before ? 10_000 : settings.late_cancel_refund_bps;
}

/** Verse au prestataire le montant d'une mission terminée (Stripe Connect). */
export async function transferMissionPayout(missionId: string, actorUserId: string | null = null) {
  await ensureFixedPricingSchema();
  const mission = await queryOne<any>(
    `SELECT m.*, pp.stripe_account_id, pp.payouts_enabled, pp.user_id AS provider_user_id, r.title
       FROM missions m
       JOIN provider_profiles pp ON pp.id = m.provider_profile_id
       JOIN requests r ON r.id = m.request_id
      WHERE m.id = ?`,
    [missionId],
  );
  if (!mission) throw new ApiError(404, "MISSION_NOT_FOUND", "Mission introuvable.");
  if (mission.payout_status !== "pending") {
    throw new ApiError(409, "PAYOUT_NOT_PENDING", "Aucun versement en attente pour cette mission.");
  }
  if (!["terminee", "annulee"].includes(mission.status)) {
    throw new ApiError(409, "MISSION_NOT_COMPLETED", "La mission doit etre terminee avant le versement.");
  }
  if (!mission.stripe_account_id || Number(mission.payouts_enabled) !== 1) {
    await execute(`UPDATE missions SET payout_error = ?, updated_at = NOW() WHERE id = ?`, [
      "Le prestataire n'a pas termine la configuration de ses versements (Stripe).",
      mission.id,
    ]);
    return { transferred: false, reason: "PAYOUTS_NOT_ENABLED" };
  }

  const payment = await queryOne<any>(
    `SELECT * FROM payments WHERE payment_type = 'service_order' AND related_entity_id = ? ORDER BY created_at DESC LIMIT 1`,
    [mission.request_id],
  );
  const stripe = getStripeClient();
  let sourceTransaction: string | undefined;
  if (payment?.provider_payment_intent_id) {
    const intent = await stripe.paymentIntents.retrieve(payment.provider_payment_intent_id);
    sourceTransaction = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
  }

  const amount = Number(mission.provider_payout_cents ?? 0);
  if (amount <= 0) {
    await execute(`UPDATE missions SET payout_status = 'cancelled', updated_at = NOW() WHERE id = ?`, [mission.id]);
    return { transferred: false, reason: "NOTHING_TO_PAY" };
  }

  try {
    const transfer = await stripe.transfers.create({
      amount,
      currency: (payment?.currency ?? "CAD").toLowerCase(),
      destination: mission.stripe_account_id,
      transfer_group: `request_${mission.request_id}`,
      ...(sourceTransaction ? { source_transaction: sourceTransaction } : {}),
      metadata: { local_mission_id: mission.id },
    });
    await execute(
      `UPDATE missions SET payout_status = 'transferred', stripe_transfer_id = ?, payout_at = NOW(), payout_error = NULL, updated_at = NOW() WHERE id = ?`,
      [transfer.id, mission.id],
    );
    await writeAuditLog(null, actorUserId, "mission", mission.id, "payout_transferred", { amount_cents: amount, transfer_id: transfer.id });
    await notifyUser(null, mission.provider_user_id, "payout_sent", "Versement envoye", `${fmtMoney(amount)} pour « ${mission.title} ».`);
    return { transferred: true, transfer_id: transfer.id };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await execute(`UPDATE missions SET payout_error = ?, updated_at = NOW() WHERE id = ?`, [message.slice(0, 500), mission.id]);
    return { transferred: false, reason: message };
  }
}

/** Tâche périodique : expiration des commandes sans choix et versements arrivés à échéance. */
export async function runFixedOrderJobs() {
  try {
    await ensureFixedPricingSchema();
    const settings = await getPricingSettings();

    const expired = await query<any>(
      `SELECT r.id, r.client_user_id, r.title
         FROM requests r
        WHERE r.pricing_mode = 'fixed'
          AND r.status IN ('published', 'in_discussion')
          AND r.selection_deadline_at IS NOT NULL
          AND r.selection_deadline_at <= NOW()
          AND NOT EXISTS (SELECT 1 FROM missions m WHERE m.request_id = r.id)`,
    );
    for (const row of expired) {
      await execute(`UPDATE requests SET status = 'expired', updated_at = NOW() WHERE id = ?`, [row.id]);
      await execute(`UPDATE matches SET is_visible_to_provider = 0 WHERE request_id = ?`, [row.id]);
      await execute(`UPDATE quotes SET status = 'closed_lost', updated_at = NOW() WHERE request_id = ? AND status = 'sent'`, [row.id]);
      try {
        await refundOrder(row.id, 10_000, "aucun prestataire choisi dans le delai", null);
      } catch (error) {
        console.error("[orders] refund on expiry failed", row.id, error);
      }
      await notifyUser(null, row.client_user_id, "fixed_order_expired", "Commande expiree", `${row.title} : aucun prestataire choisi a temps, vous etes rembourse.`);
    }

    const due = await query<{ id: string }>(
      `SELECT id FROM missions
        WHERE payout_status = 'pending'
          AND dispute_opened = 0
          AND (
            (status = 'terminee' AND completed_at <= DATE_SUB(NOW(), INTERVAL ? HOUR))
            OR (status = 'annulee' AND cancelled_at <= DATE_SUB(NOW(), INTERVAL ? HOUR))
          )`,
      [settings.payout_delay_hours, settings.payout_delay_hours],
    );
    for (const mission of due) {
      await transferMissionPayout(mission.id).catch((error) => console.error("[orders] payout failed", mission.id, error));
    }
  } catch (error) {
    console.error("[orders] periodic job failed", error);
  }
}
