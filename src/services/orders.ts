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

const MAX_REFUND_ATTEMPTS = 48;
const OPEN_DISPUTE_STATUSES = ["needs_response", "under_review", "warning_needs_response", "warning_under_review"];

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

/**
 * Stripe a répondu par un refus : l'opération n'a pas eu lieu et peut être retentée avec
 * une nouvelle clé d'idempotence. Après une coupure réseau ou une erreur 5xx, le résultat
 * est inconnu : il faut garder la même clé.
 */
function isDefinitiveStripeRefusal(error: unknown) {
  if (error instanceof ApiError) return true;
  if (!(error instanceof Stripe.errors.StripeError)) return false;
  const status = error.statusCode ?? 0;
  return status >= 400 && status < 500 && status !== 409 && status !== 429;
}

async function loadOrderPayment(requestId: string) {
  return queryOne<any>(
    `SELECT * FROM payments
      WHERE payment_type = 'service_order' AND related_entity_id = ?
      ORDER BY created_at DESC LIMIT 1`,
    [requestId],
  );
}

/** Part du prestataire, réduite dans la même proportion que le remboursement (fait ou demandé) du client. */
function payoutDueCents(basePayoutCents: number, payment: any) {
  const paid = Number(payment?.total_amount_cents ?? 0);
  if (paid <= 0) return basePayoutCents;
  const refunded = Math.min(paid, Math.max(Number(payment.refunded_amount_cents ?? 0), Number(payment.refund_target_cents ?? 0)));
  return Math.round((basePayoutCents * (paid - refunded)) / paid);
}

/** Récupère chez le prestataire la part déjà versée qui dépasse ce qui lui est dû. */
async function reverseExcessPayout(mission: any, dueCents: number) {
  try {
    const stripe = getStripeClient();
    const transfer = await stripe.transfers.retrieve(mission.stripe_transfer_id);
    const excess = transfer.amount - transfer.amount_reversed - dueCents;
    if (excess > 0) {
      await stripe.transfers.createReversal(
        transfer.id,
        { amount: excess, metadata: { local_mission_id: mission.id } },
        { idempotencyKey: `reversal_${mission.id}_${transfer.amount_reversed}_${excess}_${mission.payout_attempts}` },
      );
    }
    const updated = await execute(
      `UPDATE missions
          SET provider_payout_cents = ?, payout_status = ?, payout_error = NULL, payout_reversal_pending = 0, updated_at = NOW()
        WHERE id = ? AND payout_status = 'transferred' AND provider_payout_cents > ?`,
      [dueCents, dueCents > 0 ? "transferred" : "cancelled", mission.id, dueCents],
    );
    if (updated.affectedRows === 0) return;
    const recovered = Number(mission.provider_payout_cents) - dueCents;
    await writeAuditLog(null, null, "mission", mission.id, "payout_reversed", { amount_cents: recovered, transfer_id: transfer.id });
    await notifyUser(null, mission.provider_user_id, "payout_adjusted", "Versement ajuste", `${fmtMoney(recovered)} repris sur « ${mission.title} » apres le remboursement du client.`);
  } catch (error) {
    console.error("[orders] payout reversal failed", mission.id, error);
    await execute(
      `UPDATE missions SET payout_error = ?, payout_reversal_pending = 1, payout_attempts = payout_attempts + ?, updated_at = NOW() WHERE id = ?`,
      [`Reprise du versement impossible : ${errorText(error)}`.slice(0, 500), isDefinitiveStripeRefusal(error) ? 1 : 0, mission.id],
    );
  }
}

/** Aligne la commande et le versement du prestataire sur ce qui a été remboursé au client. */
export async function syncOrderWithRefunds(requestId: string) {
  const [payment, requestRow] = await Promise.all([
    loadOrderPayment(requestId),
    queryOne<any>(`SELECT * FROM requests WHERE id = ?`, [requestId]),
  ]);
  if (!payment || !requestRow) return;

  // Commande entièrement remboursée avant le choix d'un prestataire : plus personne ne doit l'accepter.
  if (Number(payment.refunded_amount_cents) >= Number(payment.total_amount_cents)) {
    const closed = await execute(
      `UPDATE requests SET status = 'cancelled', updated_at = NOW()
        WHERE id = ? AND status IN ('published', 'in_discussion')
          AND NOT EXISTS (SELECT 1 FROM missions m WHERE m.request_id = requests.id)`,
      [requestId],
    );
    if (closed.affectedRows > 0) {
      await execute(`UPDATE matches SET is_visible_to_provider = 0 WHERE request_id = ?`, [requestId]);
      await execute(`UPDATE quotes SET status = 'closed_lost', updated_at = NOW() WHERE request_id = ? AND status = 'sent'`, [requestId]);
    }
  }

  const missions = await query<any>(
    `SELECT m.*, pp.user_id AS provider_user_id, r.title
       FROM missions m
       JOIN provider_profiles pp ON pp.id = m.provider_profile_id
       JOIN requests r ON r.id = m.request_id
      WHERE m.request_id = ? AND m.payout_status IN ('pending', 'blocked', 'transferred')`,
    [requestId],
  );
  for (const mission of missions) {
    const due = payoutDueCents(Number(requestRow.provider_payout_cents ?? mission.provider_payout_cents ?? 0), payment);
    if (mission.payout_status === "transferred") {
      if (due < Number(mission.provider_payout_cents ?? 0)) await reverseExcessPayout(mission, due);
      continue;
    }
    await execute(
      `UPDATE missions
          SET provider_payout_cents = ?, payout_status = CASE WHEN ? > 0 THEN payout_status ELSE 'cancelled' END, updated_at = NOW()
        WHERE id = ? AND payout_status IN ('pending', 'blocked')`,
      [due, due, mission.id],
    );
  }
}

/** Exécute chez Stripe le remboursement demandé. En cas d'échec, la demande reste en base pour être retentée. */
async function processPendingRefund(paymentId: string, actorUserId: string | null) {
  const payment = await queryOne<any>(`SELECT * FROM payments WHERE id = ?`, [paymentId]);
  if (!payment || payment.refund_target_cents === null) return { refunded_cents: 0, skipped: true, pending: false };
  const paid = Number(payment.total_amount_cents);
  const target = Number(payment.refund_target_cents);
  const requestId = String(payment.related_entity_id);
  const reason = payment.refund_reason ?? "";

  let result: { refunded_cents: number; skipped: boolean; pending: boolean; error?: string };
  try {
    if (!payment.provider_payment_intent_id) {
      throw new ApiError(409, "PAYMENT_INTENT_MISSING", "Paiement Stripe introuvable pour ce remboursement.");
    }
    const stripe = getStripeClient();
    const intent = await stripe.paymentIntents.retrieve(payment.provider_payment_intent_id, { expand: ["latest_charge"] });
    // Le montant déjà remboursé est lu chez Stripe : une tentative dont la réponse s'est perdue n'est pas refaite.
    const charge = intent.latest_charge as Stripe.Charge | null;
    const already = charge?.amount_refunded ?? Number(payment.refunded_amount_cents ?? 0);
    const amount = target - already;
    let refundId: string | null = null;
    if (amount > 0) {
      const refund = await stripe.refunds.create(
        { payment_intent: intent.id, amount, metadata: { local_request_id: requestId, reason } },
        { idempotencyKey: `refund_${payment.id}_${already}_${target}_${payment.refund_attempts}` },
      );
      refundId = refund.id;
    }
    const total = Math.max(already, target);
    const refunded = Math.max(0, total - Number(payment.refunded_amount_cents ?? 0));
    const updated = await execute(
      `UPDATE payments
          SET refunded_amount_cents = ?, status = ?, refund_target_cents = NULL, refund_error = NULL, refund_attempts = 0, updated_at = NOW()
        WHERE id = ? AND refund_target_cents = ?`,
      [total, total >= paid ? "refunded" : "partially_refunded", payment.id, target],
    );
    if (updated.affectedRows > 0 && refunded > 0) {
      await writeAuditLog(null, actorUserId, "payment", payment.id, "refunded", { amount_cents: refunded, reason, stripe_refund_id: refundId });
      await notifyUser(null, payment.user_id, "order_refunded", "Remboursement effectue", `${fmtMoney(refunded, payment.currency)} rembourses (${reason}).`);
    }
    result = { refunded_cents: refunded, skipped: false, pending: false };
  } catch (error) {
    console.error("[orders] refund failed, will retry", payment.id, error);
    await execute(
      `UPDATE payments SET refund_error = ?, refund_attempts = refund_attempts + ?, updated_at = NOW() WHERE id = ?`,
      [errorText(error), isDefinitiveStripeRefusal(error) ? 1 : 0, payment.id],
    );
    result = { refunded_cents: 0, skipped: false, pending: true, error: errorText(error) };
  }
  await syncOrderWithRefunds(requestId);
  return result;
}

/**
 * Rembourse une commande, totalement ou en partie (en points de base du montant payé), et
 * ajuste le versement du prestataire. Si Stripe refuse, `pending` vaut true et la tâche
 * périodique réessaie.
 */
export async function refundOrder(
  requestId: string,
  refundBps: number,
  reason: string,
  actorUserId: string | null,
) {
  await ensureFixedPricingSchema();
  const payment = await loadOrderPayment(requestId);
  if (!payment || !["paid", "partially_refunded"].includes(payment.status)) {
    return { refunded_cents: 0, skipped: true, pending: false };
  }
  const paid = Number(payment.total_amount_cents);
  const target = Math.min(paid, Math.round((paid * Math.max(0, Math.min(10_000, refundBps))) / 10_000));
  if (target <= Number(payment.refunded_amount_cents ?? 0)) return { refunded_cents: 0, skipped: true, pending: false };

  await execute(
    `UPDATE payments
        SET refund_target_cents = GREATEST(COALESCE(refund_target_cents, 0), ?), refund_reason = ?, updated_at = NOW()
      WHERE id = ?`,
    [target, reason.slice(0, 255), payment.id],
  );
  return processPendingRefund(payment.id, actorUserId);
}

/** Webhook charge.refunded : enregistre aussi les remboursements faits directement dans Stripe. */
export async function recordStripeRefund(chargeId: string) {
  await ensureFixedPricingSchema();
  // Relu chez Stripe : les événements peuvent arriver dans le désordre.
  const charge = await getStripeClient().charges.retrieve(chargeId);
  const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
  if (!paymentIntentId || charge.amount_refunded <= 0) return;
  const payment = await queryOne<any>(`SELECT * FROM payments WHERE provider_payment_intent_id = ?`, [paymentIntentId]);
  if (!payment || !["paid", "partially_refunded", "refunded"].includes(payment.status)) return;

  const total = charge.amount_refunded;
  const added = total - Number(payment.refunded_amount_cents ?? 0);
  await execute(`UPDATE payments SET refunded_amount_cents = ?, status = ?, updated_at = NOW() WHERE id = ?`, [
    total,
    total >= Number(payment.total_amount_cents) ? "refunded" : "partially_refunded",
    payment.id,
  ]);
  if (payment.payment_type !== "service_order") return;
  // Un remboursement lancé par Jobizy (refund_target_cents renseigné) envoie déjà sa propre notification.
  if (added > 0 && payment.refund_target_cents === null) {
    await writeAuditLog(null, null, "payment", payment.id, "refunded", { amount_cents: added, reason: "stripe_dashboard", stripe_charge_id: charge.id });
    await notifyUser(null, payment.user_id, "order_refunded", "Remboursement effectue", `${fmtMoney(added, payment.currency)} rembourses.`);
  }
  await syncOrderWithRefunds(payment.related_entity_id);
}

/** Webhooks charge.dispute.* : retient le versement tant que la contestation bancaire n'est pas gagnée. */
export async function recordStripeDispute(disputeId: string) {
  await ensureFixedPricingSchema();
  const dispute = await getStripeClient().disputes.retrieve(disputeId);
  const paymentIntentId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : dispute.payment_intent?.id;
  if (!paymentIntentId) return;
  const payment = await queryOne<any>(`SELECT * FROM payments WHERE provider_payment_intent_id = ?`, [paymentIntentId]);
  if (!payment) return;

  await execute(`UPDATE payments SET stripe_dispute_id = ?, stripe_dispute_status = ?, updated_at = NOW() WHERE id = ?`, [
    dispute.id,
    dispute.status,
    payment.id,
  ]);
  await writeAuditLog(null, null, "payment", payment.id, "stripe_dispute", {
    stripe_dispute_id: dispute.id,
    status: dispute.status,
    amount_cents: dispute.amount,
    reason: dispute.reason,
  });
  if (payment.payment_type !== "service_order") return;

  if (OPEN_DISPUTE_STATUSES.includes(dispute.status) || dispute.status === "lost") {
    const note = dispute.status === "lost" ? "Contestation bancaire perdue." : "Contestation bancaire en cours.";
    // Un versement déjà parti n'est pas repris automatiquement : l'équipe décide après la réponse à la contestation.
    await execute(
      `UPDATE missions
          SET payout_dispute_hold = CASE WHEN payout_status = 'pending' THEN 1 ELSE payout_dispute_hold END,
              payout_status = CASE WHEN payout_status = 'pending' THEN 'blocked' ELSE payout_status END,
              payout_error = ?, updated_at = NOW()
        WHERE request_id = ? AND payout_status IN ('pending', 'blocked', 'transferred')`,
      [note, payment.related_entity_id],
    );
    return;
  }
  await execute(
    `UPDATE missions
        SET payout_status = CASE WHEN payout_status = 'blocked' AND payout_dispute_hold = 1 THEN 'pending' ELSE payout_status END,
            payout_dispute_hold = 0, payout_error = NULL, updated_at = NOW()
      WHERE request_id = ? AND payout_status IN ('pending', 'blocked', 'transferred')`,
    [payment.related_entity_id],
  );
}

/** Webhook checkout.session.expired : ferme une commande que le client n'a jamais payée. */
export async function expireCheckoutSession(sessionId: string) {
  await ensureFixedPricingSchema();
  const payment = await queryOne<any>(`SELECT * FROM payments WHERE provider_checkout_session_id = ? AND status = 'pending'`, [sessionId]);
  if (!payment) return;
  await execute(`UPDATE payments SET status = 'failed', updated_at = NOW() WHERE id = ? AND status = 'pending'`, [payment.id]);
  if (payment.payment_type === "service_order") {
    await execute(`UPDATE requests SET status = 'cancelled', updated_at = NOW() WHERE id = ? AND status = 'payment_pending'`, [
      payment.related_entity_id,
    ]);
  }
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
    `SELECT m.*, pp.stripe_account_id, pp.payouts_enabled, pp.user_id AS provider_user_id, r.title,
            r.provider_payout_cents AS order_payout_cents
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

  const payment = await loadOrderPayment(mission.request_id);
  if (payment && OPEN_DISPUTE_STATUSES.includes(payment.stripe_dispute_status)) {
    await execute(`UPDATE missions SET payout_error = ?, updated_at = NOW() WHERE id = ?`, ["Contestation bancaire en cours.", mission.id]);
    return { transferred: false, reason: "PAYMENT_DISPUTED" };
  }

  const amount = payoutDueCents(Number(mission.order_payout_cents ?? mission.provider_payout_cents ?? 0), payment);
  if (amount <= 0) {
    await execute(`UPDATE missions SET provider_payout_cents = 0, payout_status = 'cancelled', updated_at = NOW() WHERE id = ?`, [mission.id]);
    return { transferred: false, reason: "NOTHING_TO_PAY" };
  }

  try {
    const stripe = getStripeClient();
    const transferGroup = `request_${mission.request_id}`;
    // Un versement déjà créé dont la réponse s'est perdue est repris tel quel au lieu d'être refait.
    const existing = (await stripe.transfers.list({ transfer_group: transferGroup, limit: 100 })).data.find(
      (item) => item.metadata?.local_mission_id === mission.id && !item.reversed,
    );
    let transfer = existing;
    if (!transfer) {
      let sourceTransaction: string | undefined;
      if (payment?.provider_payment_intent_id) {
        const intent = await stripe.paymentIntents.retrieve(payment.provider_payment_intent_id);
        sourceTransaction = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
      }
      transfer = await stripe.transfers.create(
        {
          amount,
          currency: (payment?.currency ?? "CAD").toLowerCase(),
          destination: mission.stripe_account_id,
          transfer_group: transferGroup,
          ...(sourceTransaction ? { source_transaction: sourceTransaction } : {}),
          metadata: { local_mission_id: mission.id },
        },
        { idempotencyKey: `payout_${mission.id}_${amount}_${mission.payout_attempts}` },
      );
    }
    const sent = transfer.amount - transfer.amount_reversed;
    const updated = await execute(
      `UPDATE missions
          SET payout_status = 'transferred', provider_payout_cents = ?, stripe_transfer_id = ?, payout_at = NOW(), payout_error = NULL, updated_at = NOW()
        WHERE id = ? AND payout_status <> 'transferred'`,
      [sent, transfer.id, mission.id],
    );
    if (updated.affectedRows > 0) {
      await writeAuditLog(null, actorUserId, "mission", mission.id, "payout_transferred", { amount_cents: sent, transfer_id: transfer.id });
      await notifyUser(null, mission.provider_user_id, "payout_sent", "Versement envoye", `${fmtMoney(sent)} pour « ${mission.title} ».`);
    }
    // Un remboursement a pu être demandé pendant le versement.
    await syncOrderWithRefunds(mission.request_id);
    return { transferred: true, transfer_id: transfer.id };
  } catch (error) {
    console.error("[orders] payout failed", mission.id, error);
    await execute(
      `UPDATE missions SET payout_error = ?, payout_attempts = payout_attempts + ?, updated_at = NOW() WHERE id = ?`,
      [errorText(error), isDefinitiveStripeRefusal(error) ? 1 : 0, mission.id],
    );
    return { transferred: false, reason: errorText(error) };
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
      const refund = await refundOrder(row.id, 10_000, "aucun prestataire choisi dans le delai", null);
      const refundNote = refund.pending ? "votre remboursement est en cours de traitement" : "vous etes rembourse";
      await notifyUser(null, row.client_user_id, "fixed_order_expired", "Commande expiree", `${row.title} : aucun prestataire choisi a temps, ${refundNote}.`);
    }

    const pendingRefunds = await query<{ id: string }>(
      `SELECT id FROM payments WHERE payment_type = 'service_order' AND refund_target_cents IS NOT NULL AND refund_attempts < ?`,
      [MAX_REFUND_ATTEMPTS],
    );
    for (const payment of pendingRefunds) {
      await processPendingRefund(payment.id, null).catch((error) => console.error("[orders] refund retry failed", payment.id, error));
    }

    const pendingReversals = await query<{ request_id: string }>(
      `SELECT request_id FROM missions WHERE payout_status = 'transferred' AND payout_reversal_pending = 1 AND payout_attempts < ?`,
      [MAX_REFUND_ATTEMPTS],
    );
    for (const mission of pendingReversals) {
      await syncOrderWithRefunds(mission.request_id).catch((error) => console.error("[orders] reversal retry failed", mission.request_id, error));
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
