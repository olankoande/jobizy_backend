import { Router } from "express";
import { expireCheckoutSession, finalizeOrderPayment, recordStripeDispute, recordStripeRefund } from "../services/orders";
import Stripe from "stripe";
import { execute, hasColumn, query, queryOne, withTransaction } from "../core/db";
import { ApiError } from "../core/errors";
import { asyncHandler, ok } from "../core/http";
import { sendEventEmail } from "../services/email";
import { createInvoiceForPayment } from "../services/invoice";
import { createInAppNotification, publishRequest } from "../services/request-publication";
import { getStripeClient, getStripeConnectWebhookSecret, getStripeWebhookSecret } from "../services/stripe";
import { createId } from "../core/store";
import { detachConnectedAccount, syncConnectedAccount } from "../services/stripe-connect";

type StripeInvoiceLike = Stripe.Invoice & {
  subscription?: string | Stripe.Subscription | null;
  payment_intent?: string | Stripe.PaymentIntent | null;
  tax?: number | null;
  customer_name?: string | null;
  lines?: {
    data?: Array<{
      period?: {
        start?: number | null;
        end?: number | null;
      };
    }>;
  };
  status_transitions?: {
    paid_at?: number | null;
  };
};

type StripeInvoiceCompat = StripeInvoiceLike & {
  parent?: { subscription_details?: { subscription?: string | Stripe.Subscription | null } | null } | null;
  total_taxes?: Array<{ amount?: number | null }> | null;
  payments?: { data?: Array<{ payment?: { payment_intent?: string | Stripe.PaymentIntent | null } | null }> } | null;
};

function stripeId(value: string | { id: string } | null | undefined) {
  if (!value) return null;
  return typeof value === "string" ? value : value.id ?? null;
}

// Depuis l'API Stripe 2025-03-31 (basil), la periode courante est portee par les items
// de l'abonnement et non plus par l'abonnement lui-meme. On gere les deux formats.
function resolveStripePeriod(subscription: Stripe.Subscription, invoice?: StripeInvoiceLike | null) {
  const typed = subscription as Stripe.Subscription & {
    current_period_start?: number | null;
    current_period_end?: number | null;
  };
  const items = subscription.items?.data ?? [];
  const itemStarts = items
    .map((item) => (item as Stripe.SubscriptionItem & { current_period_start?: number | null }).current_period_start ?? null)
    .filter((value): value is number => typeof value === "number");
  const itemEnds = items
    .map((item) => (item as Stripe.SubscriptionItem & { current_period_end?: number | null }).current_period_end ?? null)
    .filter((value): value is number => typeof value === "number");
  const lineStarts =
    invoice?.lines?.data?.map((line) => line.period?.start ?? null).filter((v): v is number => typeof v === "number") ?? [];
  const lineEnds =
    invoice?.lines?.data?.map((line) => line.period?.end ?? null).filter((v): v is number => typeof v === "number") ?? [];

  const start =
    typeof typed.current_period_start === "number"
      ? typed.current_period_start
      : itemStarts.length > 0
        ? Math.min(...itemStarts)
        : lineStarts.length > 0
          ? Math.min(...lineStarts)
          : null;
  const end =
    typeof typed.current_period_end === "number"
      ? typed.current_period_end
      : itemEnds.length > 0
        ? Math.max(...itemEnds)
        : lineEnds.length > 0
          ? Math.max(...lineEnds)
          : null;
  return { start, end };
}

function resolveStripePeriodEnd(subscription: Stripe.Subscription, invoice?: StripeInvoiceLike | null) {
  return resolveStripePeriod(subscription, invoice).end;
}

function invoiceSubscriptionId(invoice: StripeInvoiceCompat) {
  return stripeId(invoice.subscription as any) ?? stripeId(invoice.parent?.subscription_details?.subscription as any);
}

function invoicePaymentIntentId(invoice: StripeInvoiceCompat) {
  const direct = stripeId(invoice.payment_intent as any);
  if (direct) return direct;
  for (const entry of invoice.payments?.data ?? []) {
    const id = stripeId(entry.payment?.payment_intent as any);
    if (id) return id;
  }
  return null;
}

function invoiceTaxCents(invoice: StripeInvoiceCompat) {
  if (typeof invoice.tax === "number") return invoice.tax;
  if (Array.isArray(invoice.total_taxes)) {
    return invoice.total_taxes.reduce((sum, tax) => sum + (tax.amount ?? 0), 0);
  }
  return null;
}

async function retrieveInvoiceWithPayments(invoiceId: string) {
  try {
    return (await getStripeClient().invoices.retrieve(invoiceId, { expand: ["payments"] })) as StripeInvoiceCompat;
  } catch {
    return (await getStripeClient().invoices.retrieve(invoiceId)) as StripeInvoiceCompat;
  }
}

async function markPaymentFailed(paymentIntentId: string) {
  let payment: any = null;

  await withTransaction(async (connection) => {
    const [paymentRows] = await connection.query<any[]>(
      `SELECT * FROM payments WHERE provider_payment_intent_id = ?`,
      [paymentIntentId],
    );
    payment = (paymentRows as any[])[0] ?? null;

    await connection.execute(
      `UPDATE payments
          SET status = 'failed', updated_at = NOW()
        WHERE provider_payment_intent_id = ?
          AND status NOT IN ('paid', 'refunded', 'partially_refunded')`,
      [paymentIntentId],
    );

    if (payment?.related_entity_type === "request" && payment.related_entity_id) {
      await connection.execute(
        `UPDATE requests
            SET status = 'draft', updated_at = NOW()
          WHERE id = ?
            AND status = 'payment_pending'`,
        [payment.related_entity_id],
      );
    }
  });

  if (payment?.user_id) {
    await createInAppNotification(
      null,
      payment.user_id,
      "request_publication_payment_failed",
      "Paiement de publication echoue",
      "Le paiement de publication de votre demande a echoue.",
    );
    await sendEventEmail({
      userId: payment.user_id,
      type: "request_publication_payment_failed",
      title: "Paiement de publication echoue",
      body: "Le paiement de publication de votre demande a echoue.",
    });
  }
}

async function handlePublicationCheckoutCompleted(session: Stripe.Checkout.Session) {
  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;

  if (!paymentIntentId) return;

  // Link the payment intent id to our pending payment record
  await withTransaction(async (connection) => {
    await connection.execute(
      `UPDATE payments
          SET provider_payment_intent_id = ?, updated_at = NOW()
        WHERE provider_checkout_session_id = ?
          AND status = 'pending'`,
      [paymentIntentId, session.id],
    );
  });

  // payment_intent.succeeded fires BEFORE checkout.session.completed, so by the time
  // we get here the record had no payment_intent_id yet and the success handler was skipped.
  // Trigger it now if the session is already paid and the payment is still pending.
  if (session.payment_status === "paid") {
    await handlePaymentIntentSucceeded({ id: paymentIntentId } as Stripe.PaymentIntent);
  }
}

async function handlePaymentIntentSucceeded(paymentIntent: Stripe.PaymentIntent) {
  const payment = await queryOne<any>(
    `SELECT * FROM payments WHERE provider_payment_intent_id = ?`,
    [paymentIntent.id],
  );

  if (!payment) {
    return;
  }

  // Commande à prix fixe : traitement dédié (taxes Stripe, publication, envoi aux prestataires).
  if (payment.payment_type === "service_order") {
    await finalizeOrderPayment(payment.id);
    return;
  }

  // Guard: avoid double-processing if checkout.session.completed already handled this payment
  const alreadyPaid = payment.status === "paid";

  let invoice: any = null;

  await withTransaction(async (connection) => {
    await connection.execute(
      `UPDATE payments
          SET status = 'paid',
              paid_at = COALESCE(paid_at, NOW()),
              provider_payment_intent_id = ?,
              updated_at = NOW()
        WHERE id = ?`,
      [paymentIntent.id, payment.id],
    );

    invoice = await createInvoiceForPayment(connection, {
      paymentId: payment.id,
      userId: payment.user_id,
      subtotalCents: payment.amount_cents,
      taxCents: payment.tax_amount_cents,
      totalCents: payment.total_amount_cents,
      currency: payment.currency,
      billingName: null,
    });

    if (payment.related_entity_type === "request" && payment.related_entity_id) {
      const [requestRows] = await connection.query<any[]>(
        `SELECT * FROM requests WHERE id = ?`,
        [payment.related_entity_id],
      );
      const request = (requestRows as any[])[0];

      if (request) {
        await publishRequest(connection, request);
      }
    }
  });

  if (alreadyPaid) {
    return;
  }

  const fmt = new Intl.NumberFormat("fr-CA", { style: "currency", currency: payment.currency ?? "CAD" });
  const montant = fmt.format((payment.total_amount_cents ?? payment.amount_cents ?? 0) / 100);
  const generatedInvoice: any = invoice;
  const receiptLine = generatedInvoice
    ? `\n\nRecu n° ${generatedInvoice.invoice_number} joint en piece attachee.`
    : "";

  await createInAppNotification(
    null,
    payment.user_id,
    "request_publication_payment_succeeded",
    "Paiement de publication confirme",
    `Le paiement de publication de votre demande (${montant}) a bien ete confirme. Votre demande est maintenant publiee.`,
  );

  // Email unique : confirmation + statut publié + reçu PDF joint
  await sendEventEmail({
    userId: payment.user_id,
    type: "request_publication_payment_succeeded",
    title: "Paiement de publication confirme",
    body: `Le paiement de publication de votre demande a bien ete confirme.\n\nMontant regle : ${montant}\n\nVotre demande est maintenant publiee et visible par les prestataires.${receiptLine}`,
    ...(generatedInvoice ? {
      attachments: [
        {
          filename: `${generatedInvoice.invoice_number}.pdf`,
          path: generatedInvoice.pdf_path ?? undefined,
          url: generatedInvoice.pdf_url ?? undefined,
          contentType: "application/pdf",
        },
      ],
    } : {}),
  });

  if (generatedInvoice) {
    await createInAppNotification(
      null,
      payment.user_id,
      "invoice_available",
      "Recu disponible",
      `Votre recu ${generatedInvoice.invoice_number} est disponible.`,
    );
  }
}

async function hasProcessedStripeEvent(eventId: string) {
  return (
    (await queryOne(
      `SELECT id
         FROM audit_logs
        WHERE entity_type = 'stripe_event'
          AND entity_id = ?
          AND action = 'processed'
        LIMIT 1`,
      [eventId],
    )) !== null
  );
}

async function markStripeEventProcessed(event: Stripe.Event) {
  await withTransaction(async (connection) => {
    await connection.execute(
      `INSERT INTO audit_logs (id, actor_user_id, entity_type, entity_id, action, old_values_json, new_values_json, ip_address)
       VALUES (?, NULL, 'stripe_event', ?, 'processed', NULL, ?, NULL)`,
      [createId("audit"), event.id, JSON.stringify({ type: event.type, created: event.created })],
    );
  });
}

export async function syncSubscriptionFromStripeSubscription(
  subscription: Stripe.Subscription,
  invoice?: StripeInvoiceLike | null,
) {
  const localStatus = mapStripeSubscriptionStatus(subscription.status);
  const { start: periodStart, end: periodEnd } = resolveStripePeriod(subscription, invoice);
  const endedAt = (subscription as Stripe.Subscription & { ended_at?: number | null }).ended_at ?? null;
  // Abonnement termine : la fin est la date reelle d'arret ; sinon la fin de la periode payee.
  const endsAtUnix = localStatus === "cancelled" || localStatus === "expired" ? endedAt ?? periodEnd : periodEnd;
  // Debut : date de debut de l'abonnement Stripe (premier paiement), sinon debut de periode courante.
  const startsAtUnix = subscription.start_date ?? periodStart;
  const localSubscriptionId =
    (
      await queryOne<{ id: string }>(
        `SELECT id
           FROM subscriptions
          WHERE stripe_subscription_id = ?
          LIMIT 1`,
        [subscription.id],
      )
    )?.id ??
    subscription.metadata?.local_subscription_id ??
    null;

  if (!localSubscriptionId) {
    return null;
  }

  // NB : MySQL evalue les affectations de gauche a droite, starts_at doit donc etre calcule
  // avant la mise a jour de status (on remplace la date provisoire quand le forfait passe actif).
  await execute(
    `UPDATE subscriptions
        SET starts_at = CASE
                          WHEN ? IS NULL THEN starts_at
                          WHEN starts_at IS NULL OR status = 'inactive' THEN FROM_UNIXTIME(?)
                          ELSE starts_at
                        END,
            stripe_subscription_id = ?,
            status = ?,
            ends_at = CASE WHEN ? IS NULL THEN ends_at ELSE FROM_UNIXTIME(?) END,
            cancel_at_period_end = ?,
            updated_at = NOW()
      WHERE id = ?`,
    [
      startsAtUnix ?? null,
      startsAtUnix ?? null,
      subscription.id,
      localStatus,
      endsAtUnix ?? null,
      endsAtUnix ?? null,
      subscription.cancel_at_period_end ? 1 : 0,
      localSubscriptionId,
    ],
  );

  // Un nouveau forfait paye remplace l'ancien : on clot les autres abonnements du prestataire
  // (et on arrete leur facturation Stripe) seulement une fois le nouveau confirme.
  if (localStatus === "active" || localStatus === "trial") {
    const others = await query<{ id: string; stripe_subscription_id: string | null }>(
      `SELECT o.id, o.stripe_subscription_id
         FROM subscriptions o
         JOIN subscriptions cur ON cur.id = ?
        WHERE o.provider_profile_id = cur.provider_profile_id
          AND o.id <> cur.id
          AND o.status IN ('active', 'trial', 'past_due')`,
      [localSubscriptionId],
    );
    for (const other of others) {
      if (other.stripe_subscription_id && other.stripe_subscription_id !== subscription.id) {
        try {
          await getStripeClient().subscriptions.cancel(other.stripe_subscription_id);
        } catch (error) {
          console.error("[stripe] cancel replaced subscription failed", other.stripe_subscription_id, error);
        }
      }
      // L'ancien forfait se termine au moment ou le nouveau commence.
      await execute(
        `UPDATE subscriptions
            SET status = 'expired',
                ends_at = CASE WHEN ? IS NULL THEN NOW() ELSE FROM_UNIXTIME(?) END,
                cancel_at_period_end = 0,
                updated_at = NOW()
          WHERE id = ?`,
        [startsAtUnix ?? null, startsAtUnix ?? null, other.id],
      );
    }
  }

  return localSubscriptionId;
}

export async function ensureSubscriptionCheckoutPaymentRecorded(session: Stripe.Checkout.Session) {
  if (session.mode !== "subscription" || !session.subscription) {
    return;
  }

  const stripeSubscription =
    typeof session.subscription === "string"
      ? await getStripeClient().subscriptions.retrieve(session.subscription)
      : session.subscription;

  // Le lien abonnement local <-> Stripe vient de la session si les metadonnees de l'abonnement manquent.
  if (!stripeSubscription.metadata?.local_subscription_id && session.metadata?.local_subscription_id) {
    await execute(
      `UPDATE subscriptions SET stripe_subscription_id = ? WHERE id = ? AND stripe_subscription_id IS NULL`,
      [stripeSubscription.id, session.metadata.local_subscription_id],
    );
  }

  await syncStripeSubscriptionAndLatestInvoice(stripeSubscription);
}

// Synchronise statut + dates et enregistre le paiement de la derniere facture si elle est payee.
export async function syncStripeSubscriptionAndLatestInvoice(stripeSubscription: Stripe.Subscription) {
  const latestInvoiceId = stripeId(stripeSubscription.latest_invoice as any);
  const latestInvoice = latestInvoiceId ? await retrieveInvoiceWithPayments(latestInvoiceId) : null;

  await syncSubscriptionFromStripeSubscription(stripeSubscription, latestInvoice);

  if (latestInvoice?.status === "paid") {
    await handleSubscriptionInvoicePaid(latestInvoice, stripeSubscription);
  }
}

async function handleSubscriptionInvoicePaid(rawInvoice: StripeInvoiceCompat, knownSubscription?: Stripe.Subscription) {
  const stripeSubscriptionId = invoiceSubscriptionId(rawInvoice);
  if (!stripeSubscriptionId) {
    return;
  }

  // Les evenements recents ne contiennent plus payment_intent : on recharge la facture avec ses paiements.
  const invoice =
    invoicePaymentIntentId(rawInvoice) || !rawInvoice.id ? rawInvoice : await retrieveInvoiceWithPayments(rawInvoice.id);
  const paymentIntentId = invoicePaymentIntentId(invoice);

  const subscription = await queryOne<{
    id: string;
    user_id: string;
    stripe_subscription_id: string | null;
  }>(
    `SELECT id, user_id, stripe_subscription_id
       FROM subscriptions
      WHERE stripe_subscription_id = ?
      LIMIT 1`,
    [stripeSubscriptionId],
  );

  const stripeSubscription =
    knownSubscription?.id === stripeSubscriptionId
      ? knownSubscription
      : await getStripeClient().subscriptions.retrieve(stripeSubscriptionId);
  await syncSubscriptionFromStripeSubscription(stripeSubscription, invoice);
  const currentPeriodEnd = resolveStripePeriodEnd(stripeSubscription, invoice);

  const localSubscription =
    subscription ??
    (await queryOne<{
      id: string;
      user_id: string;
      stripe_subscription_id: string | null;
    }>(
      `SELECT id, user_id, stripe_subscription_id
         FROM subscriptions
        WHERE id = ?
        LIMIT 1`,
      [stripeSubscription.metadata?.local_subscription_id ?? ""],
    ));

  const planInfo = localSubscription
    ? await queryOne<{ name: string; price_cents: number; currency: string }>(
        `SELECT p.name, p.price_cents, p.currency
           FROM plans p
           JOIN subscriptions s ON s.plan_id = p.id
          WHERE s.id = ?`,
        [localSubscription.id],
      )
    : null;

  if (!localSubscription) {
    return;
  }

  const hasPreviousPaidPayment = !!(await queryOne(
    `SELECT id FROM payments
      WHERE related_entity_type = 'subscription'
        AND related_entity_id = ?
        AND status = 'paid'
      LIMIT 1`,
    [localSubscription.id],
  ));
  const isFirstPayment = !hasPreviousPaidPayment;

  let invoiceRecord: any = null;
  let createdPayment = false;
  const invoiceTax = invoiceTaxCents(invoice);
  const subtotalCents = invoice.subtotal ?? Math.max((invoice.total ?? 0) - (invoiceTax ?? 0), 0);
  const taxCents = invoiceTax ?? Math.max((invoice.total ?? 0) - subtotalCents, 0);
  const totalCents = invoice.total ?? subtotalCents + taxCents;

  await withTransaction(async (connection) => {
    // Verrou sur l'abonnement : webhook et rapprochement a l'affichage peuvent arriver en meme temps.
    await connection.query(`SELECT id FROM subscriptions WHERE id = ? FOR UPDATE`, [localSubscription.id]);
    const [paymentRows] = await connection.query<any[]>(
      `SELECT * FROM payments
        WHERE (? IS NOT NULL AND provider_payment_intent_id = ?)
           OR provider_checkout_session_id = ?
        ORDER BY created_at ASC
        LIMIT 1`,
      [paymentIntentId ?? null, paymentIntentId ?? null, invoice.id],
    );
    const existingPayment = (paymentRows as any[])[0] ?? null;
    const paymentId = existingPayment?.id ?? createId("pay");
    const paidAtUnix = invoice.status_transitions?.paid_at ?? null;

    if (existingPayment) {
      await connection.execute(
        `UPDATE payments
            SET payment_type = 'provider_subscription',
                related_entity_type = 'subscription',
                related_entity_id = ?,
                amount_cents = ?,
                tax_amount_cents = ?,
                total_amount_cents = ?,
                currency = ?,
                provider = 'stripe',
                provider_payment_intent_id = COALESCE(provider_payment_intent_id, ?),
                provider_checkout_session_id = COALESCE(provider_checkout_session_id, ?),
                status = 'paid',
                paid_at = COALESCE(paid_at, CASE WHEN ? IS NULL THEN NOW() ELSE FROM_UNIXTIME(?) END),
                updated_at = NOW()
          WHERE id = ?`,
        [
          localSubscription.id,
          subtotalCents,
          taxCents,
          totalCents,
          (invoice.currency ?? "cad").toUpperCase(),
          paymentIntentId ?? null,
          invoice.id,
          paidAtUnix,
          paidAtUnix,
          paymentId,
        ],
      );
    } else {
      createdPayment = true;
      await connection.execute(
        `INSERT INTO payments (
          id, user_id, payment_type, related_entity_type, related_entity_id,
          amount_cents, tax_amount_cents, total_amount_cents, currency, provider,
          provider_payment_intent_id, provider_checkout_session_id, status, paid_at
        ) VALUES (?, ?, 'provider_subscription', 'subscription', ?, ?, ?, ?, ?, 'stripe', ?, ?, 'paid',
          CASE WHEN ? IS NULL THEN NOW() ELSE FROM_UNIXTIME(?) END)`,
        [
          paymentId,
          localSubscription.user_id,
          localSubscription.id,
          subtotalCents,
          taxCents,
          totalCents,
          (invoice.currency ?? "cad").toUpperCase(),
          paymentIntentId ?? null,
          invoice.id,
          paidAtUnix,
          paidAtUnix,
        ],
      );
    }

    invoiceRecord = await createInvoiceForPayment(connection, {
      paymentId,
      userId: localSubscription.user_id,
      subtotalCents,
      taxCents,
      totalCents,
      currency: (invoice.currency ?? "cad").toUpperCase(),
      billingName: invoice.customer_name ?? null,
    });

    if (currentPeriodEnd != null) {
      await connection.execute(
        `UPDATE subscriptions
            SET ends_at = FROM_UNIXTIME(?),
                updated_at = NOW()
          WHERE id = ?`,
        [currentPeriodEnd, localSubscription.id],
      );
    }
  });

  if (createdPayment) {
    const notifType = isFirstPayment ? "subscription_created" : "subscription_renewed";
    const notifTitle = isFirstPayment ? "Abonnement active" : "Paiement d'abonnement confirme";
    const planCurrency = planInfo?.currency ?? invoice.currency ?? "cad";
    const fmt = new Intl.NumberFormat("fr-CA", { style: "currency", currency: planCurrency.toUpperCase() });
    const montant = fmt.format(totalCents / 100);
    const planName = planInfo?.name ? ` — formule ${planInfo.name}` : "";
    const receiptLine = invoiceRecord
      ? `\n\nRecu n° ${invoiceRecord.invoice_number} joint en piece attachee.`
      : "";
    const notifBody = isFirstPayment
      ? `Votre abonnement est maintenant actif${planName}. Montant regle : ${montant}. Bienvenue !`
      : `Votre paiement d'abonnement a bien ete confirme${planName}. Montant regle : ${montant}.`;

    await createInAppNotification(null, localSubscription.user_id, notifType, notifTitle, notifBody);

    // Email unique : confirmation + recu PDF en piece jointe
    await sendEventEmail({
      userId: localSubscription.user_id,
      type: notifType,
      title: notifTitle,
      body: `${notifBody}${receiptLine}`,
      ...(invoiceRecord ? {
        attachments: [
          {
            filename: `${invoiceRecord.invoice_number}.pdf`,
            path: invoiceRecord.pdf_path ?? undefined,
            url: invoiceRecord.pdf_url ?? undefined,
            contentType: "application/pdf",
          },
        ],
      } : {}),
    });
  }

  // Notification in-app pour la disponibilite du recu (une seule fois par paiement)
  if (invoiceRecord && createdPayment) {
    await createInAppNotification(
      null,
      localSubscription.user_id,
      "invoice_available",
      "Recu disponible",
      `Votre recu ${invoiceRecord.invoice_number} est disponible.`,
    );
  }
}

const reconcileThrottle = new Map<string, number>();

/**
 * Rapprochement avec Stripe a l'affichage des abonnements : si le webhook n'est pas
 * (encore) arrive, on lit directement la session de paiement / l'abonnement Stripe pour
 * activer le forfait avec ses vraies dates, et on rattrape un renouvellement manque.
 */
export async function reconcileProviderSubscriptions(providerProfileId: string) {
  const now = Date.now();
  const last = reconcileThrottle.get(providerProfileId) ?? 0;
  if (now - last < 5_000) return;
  reconcileThrottle.set(providerProfileId, now);

  const hasSessionCol = await hasColumn("subscriptions", "stripe_checkout_session_id");
  const rows = await query<{
    id: string;
    status: string;
    stripe_subscription_id: string | null;
    stripe_checkout_session_id: string | null;
  }>(
    `SELECT id, status, stripe_subscription_id,
            ${hasSessionCol ? "stripe_checkout_session_id" : "NULL AS stripe_checkout_session_id"}
       FROM subscriptions
      WHERE provider_profile_id = ?
        AND (
              (status = 'inactive' AND created_at >= NOW() - INTERVAL 3 DAY)
           OR (status IN ('active', 'trial', 'past_due') AND stripe_subscription_id IS NOT NULL
               AND (ends_at IS NULL OR ends_at < NOW()))
        )
      ORDER BY created_at DESC
      LIMIT 5`,
    [providerProfileId],
  );

  const stripe = getStripeClient();
  for (const row of rows) {
    try {
      if (row.stripe_subscription_id) {
        const subscription = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
        await syncStripeSubscriptionAndLatestInvoice(subscription);
        continue;
      }
      if (row.stripe_checkout_session_id) {
        const session = await stripe.checkout.sessions.retrieve(row.stripe_checkout_session_id);
        if (session.status === "complete" && session.subscription) {
          await ensureSubscriptionCheckoutPaymentRecorded(session);
        }
        continue;
      }
      // Ancien enregistrement sans session : on retrouve l'abonnement Stripe par ses metadonnees.
      const found = await stripe.subscriptions.search({
        query: `metadata['local_subscription_id']:'${row.id.replace(/'/g, "")}'`,
        limit: 1,
      });
      if (found.data[0]) {
        await syncStripeSubscriptionAndLatestInvoice(found.data[0]);
      }
    } catch (error) {
      console.error("[stripe] reconcile subscription failed", row.id, error);
    }
  }
}

function mapStripeSubscriptionStatus(status: Stripe.Subscription.Status) {
  switch (status) {
    case "trialing":
      return "trial";
    case "active":
      return "active";
    case "past_due":
      return "past_due";
    case "canceled":
      return "cancelled";
    case "unpaid":
    case "incomplete":
    case "incomplete_expired":
      return "inactive";
    case "paused":
      return "expired";
    default:
      return "inactive";
  }
}

/** Vérifie la signature ; un secret erroné répond 400 (et non 500) pour être lisible dans Stripe. */
function verifyStripeEvent(body: unknown, signature: string, secret: string) {
  try {
    return getStripeClient().webhooks.constructEvent(body as Buffer, signature, secret);
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeSignatureVerificationError)) throw error;
    console.warn("[stripe] webhook signature refused");
    throw new ApiError(400, "STRIPE_SIGNATURE_INVALID", "Invalid Stripe signature");
  }
}

export function webhooksRouter() {
  const router = Router();

  router.post(
    "/webhooks/stripe",
    asyncHandler(async (req, res) => {
      const signature = req.header("stripe-signature");

      if (!signature) {
        throw new ApiError(400, "STRIPE_SIGNATURE_MISSING", "Missing Stripe signature");
      }

      const event = verifyStripeEvent(req.body, signature, getStripeWebhookSecret());

      if (await hasProcessedStripeEvent(event.id)) {
        return ok(res, { received: true, type: event.type, duplicate: true });
      }

      switch (event.type) {
        case "payment_intent.succeeded":
          await handlePaymentIntentSucceeded(event.data.object as Stripe.PaymentIntent);
          break;
        case "payment_intent.payment_failed":
        case "payment_intent.canceled":
          await markPaymentFailed((event.data.object as Stripe.PaymentIntent).id);
          break;
        case "checkout.session.completed": {
          const session = event.data.object as Stripe.Checkout.Session;
          if (session.mode === "subscription") {
            await ensureSubscriptionCheckoutPaymentRecorded(session);
          } else if (session.mode === "payment") {
            await handlePublicationCheckoutCompleted(session);
          }
          break;
        }
        case "checkout.session.expired":
          await expireCheckoutSession((event.data.object as Stripe.Checkout.Session).id);
          break;
        case "charge.refunded":
          await recordStripeRefund((event.data.object as Stripe.Charge).id);
          break;
        case "charge.dispute.created":
        case "charge.dispute.closed":
          await recordStripeDispute((event.data.object as Stripe.Dispute).id);
          break;
        case "customer.subscription.updated":
        case "customer.subscription.deleted":
          await syncSubscriptionFromStripeSubscription(event.data.object as Stripe.Subscription);
          break;
        case "invoice.paid":
          await handleSubscriptionInvoicePaid(event.data.object as StripeInvoiceCompat);
          break;
        default:
          break;
      }

      await markStripeEventProcessed(event);

      return ok(res, { received: true, type: event.type });
    }),
  );

  // Événements des comptes connectés (prestataires Stripe Connect Express).
  router.post(
    "/webhooks/stripe/connect",
    asyncHandler(async (req, res) => {
      const signature = req.header("stripe-signature");

      if (!signature) {
        throw new ApiError(400, "STRIPE_SIGNATURE_MISSING", "Missing Stripe signature");
      }

      const event = verifyStripeEvent(req.body, signature, getStripeConnectWebhookSecret());

      if (await hasProcessedStripeEvent(event.id)) {
        return ok(res, { received: true, type: event.type, duplicate: true });
      }

      switch (event.type) {
        case "account.updated":
          await syncConnectedAccount(event.data.object as Stripe.Account);
          break;
        case "account.application.deauthorized":
          if (event.account) await detachConnectedAccount(event.account);
          break;
        default:
          // payout.paid / payout.failed : accusé de réception seulement.
          break;
      }

      await markStripeEventProcessed(event);

      return ok(res, { received: true, type: event.type });
    }),
  );

  return router;
}
