/**
 * Stripe Connect (comptes Express) pour les prestataires Jobizy.
 *
 * Les prestataires sont toujours des particuliers (travailleurs autonomes), jamais
 * des entreprises : chaque compte connecté est créé avec `entity_type: "individual"`
 * afin que le formulaire Stripe ne demande que l'identité de la personne, sans
 * numéro d'entreprise ni représentants. Le site web et le titre du poste, que Stripe exige
 * aussi des particuliers, sont préremplis pour ne pas dérouter le prestataire.
 *
 * Les comptes sont créés avec l'API Accounts v2 : Stripe refuse `POST /v1/accounts` aux
 * nouvelles plateformes. Les autres appels v1 (lecture, transferts, lien de connexion) et
 * l'événement `account.updated` restent valables pour ces comptes.
 */
import Stripe from "stripe";
import { execute, queryOne } from "../core/db";
import { ApiError } from "../core/errors";
import { notifyUser } from "./orders";
import { getStripeClient } from "./stripe";

/** Code d'activité Stripe : « Services personnels divers ». Modifiable par variable d'environnement. */
const DEFAULT_PROVIDER_MCC = "7299";

export type ConnectStatus = {
  connected: boolean;
  business_type: string | null;
  details_submitted: boolean;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  /** Informations que le prestataire doit fournir maintenant (codes Stripe). */
  requirements_due: string[];
  /** Informations déjà soumises que Stripe est en train de vérifier. */
  requirements_pending: string[];
  /** Raison pour laquelle le compte est restreint, si Stripe en donne une. */
  disabled_reason: string | null;
  /** Date limite (ISO) pour fournir les informations demandées, si Stripe en fixe une. */
  current_deadline: string | null;
};

type ProviderRow = {
  id: string;
  user_id: string;
  stripe_account_id: string | null;
  payouts_enabled: number;
  email: string;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  locale: string | null;
};

/** Convertit un numéro nord-américain au format E.164 attendu par Stripe ; sinon null. */
export function toE164(phone: string | null | undefined) {
  if (!phone) return null;
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+") && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

/** Page publique de Jobizy donnée à Stripe comme site du prestataire (absente en développement local). */
function publicSiteUrl() {
  const url = (process.env.FRONTEND_URL ?? "").trim().replace(/\/+$/, "");
  return url.startsWith("https://") ? url : null;
}

/**
 * Paramètres de création d'un compte Express pour un particulier au Canada. Le compte ne fait
 * que recevoir des transferts (configuration `recipient`) : c'est Jobizy qui encaisse le client,
 * paie les frais Stripe et répond des soldes négatifs.
 */
export function buildIndividualAccountParams(
  provider: Omit<ProviderRow, "stripe_account_id" | "payouts_enabled">,
): Stripe.V2.Core.AccountCreateParams {
  const firstName = provider.first_name?.trim();
  const lastName = provider.last_name?.trim();
  const phone = toE164(provider.phone);
  const siteUrl = publicSiteUrl();

  return {
    contact_email: provider.email,
    display_name: [firstName, lastName].filter(Boolean).join(" ") || provider.email,
    dashboard: "express",
    identity: {
      country: "CA",
      entity_type: "individual",
      individual: {
        email: provider.email,
        relationship: { title: "Travailleur autonome" },
        ...(firstName ? { given_name: firstName } : {}),
        ...(lastName ? { surname: lastName } : {}),
        ...(phone ? { phone } : {}),
      },
    },
    configuration: {
      recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
    },
    defaults: {
      currency: "cad",
      locales: [provider.locale?.toLowerCase().startsWith("en") ? "en-CA" : "fr-CA"],
      profile: {
        ...(siteUrl ? { business_url: siteUrl } : {}),
        product_description: "Services à domicile réalisés comme travailleur autonome via la plateforme Jobizy.",
      },
      responsibilities: { fees_collector: "application", losses_collector: "application" },
    },
    metadata: { local_provider_profile_id: provider.id, local_user_id: provider.user_id },
  };
}

/** Crée le compte ; un numéro de téléphone refusé par Stripe est laissé à saisir au prestataire. */
async function createIndividualAccount(stripe: Stripe, provider: ProviderRow) {
  const params = buildIndividualAccountParams(provider);
  try {
    return await stripe.v2.core.accounts.create(params);
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeError) || error.code !== "phone_invalid") throw error;
    delete params.identity?.individual?.phone;
    return stripe.v2.core.accounts.create(params);
  }
}

export function connectStatusFromAccount(account: Stripe.Account | null): ConnectStatus {
  if (!account) {
    return {
      connected: false,
      business_type: null,
      details_submitted: false,
      charges_enabled: false,
      payouts_enabled: false,
      requirements_due: [],
      requirements_pending: [],
      disabled_reason: null,
      current_deadline: null,
    };
  }
  const requirements = account.requirements;
  const due = new Set([...(requirements?.past_due ?? []), ...(requirements?.currently_due ?? [])]);
  return {
    connected: true,
    business_type: account.business_type ?? null,
    details_submitted: Boolean(account.details_submitted),
    charges_enabled: Boolean(account.charges_enabled),
    payouts_enabled: Boolean(account.payouts_enabled),
    requirements_due: [...due],
    requirements_pending: requirements?.pending_verification ?? [],
    disabled_reason: requirements?.disabled_reason ?? null,
    current_deadline: requirements?.current_deadline ? new Date(requirements.current_deadline * 1000).toISOString() : null,
  };
}

/** Journalise le refus exact de Stripe (jamais de donnée personnelle ni de clé). */
function logStripeError(action: string, providerId: string, error: unknown) {
  if (error instanceof Stripe.errors.StripeError) {
    console.error(`[connect] ${action} failed`, {
      provider_profile_id: providerId,
      type: error.type,
      code: error.code,
      param: error.param,
      status: error.statusCode,
      request_id: error.requestId,
      message: error.message,
    });
  } else {
    console.error(`[connect] ${action} failed`, { provider_profile_id: providerId, error });
  }
}

/**
 * Renseigne le secteur d'activité pour que le formulaire Stripe ne le demande pas au prestataire.
 * Passe par l'API v1 : en v2 ce code appartient à la configuration `merchant`, que ces comptes
 * n'ont pas. Un refus n'est pas bloquant : Stripe posera simplement la question.
 */
async function prefillIndustry(stripe: Stripe, accountId: string, providerId: string) {
  const mcc = process.env.STRIPE_CONNECT_PROVIDER_MCC?.trim() || DEFAULT_PROVIDER_MCC;
  await stripe.accounts
    .update(accountId, { business_profile: { mcc } })
    .catch((error) => logStripeError("industry prefill", providerId, error));
}

/** Codes Stripe (Accounts v2) qui demandent une action dans le tableau de bord de la plateforme. */
const PLATFORM_SETUP_CODES =
  /^(account_creation_(liability|requirement_collection|identity_verification|losses_collector)|account_create_activation_required|accounts_v2_access_blocked|non_connect_platform|platform_registration_required|connect_(identity_not_verified|profile_not_submitted)|cannot_create_)/;

/** Refus dû aux réglages Connect de la plateforme : le prestataire ne peut rien y faire. */
function isPlatformSetupError(error: unknown) {
  return (
    error instanceof Stripe.errors.StripeError &&
    (PLATFORM_SETUP_CODES.test(error.code ?? "") ||
      /platform-profile|losses|managing risk|responsibilit|signed up for connect|accounts v1/i.test(error.message))
  );
}

async function loadProvider(userId: string) {
  const provider = await queryOne<ProviderRow>(
    `SELECT pp.id, pp.user_id, pp.stripe_account_id, pp.payouts_enabled,
            u.email, u.first_name, u.last_name, u.phone, u.locale
       FROM provider_profiles pp
       JOIN users u ON u.id = pp.user_id
      WHERE pp.user_id = ?`,
    [userId],
  );
  if (!provider) throw new ApiError(404, "PROVIDER_PROFILE_NOT_FOUND", "Profil prestataire introuvable.");
  return provider;
}

/**
 * Enregistre l'état du compte Stripe sur le profil prestataire et prévient le
 * prestataire quand ses versements deviennent actifs.
 */
export async function syncConnectedAccount(account: Stripe.Account) {
  const provider = await queryOne<{ id: string; user_id: string; payouts_enabled: number }>(
    `SELECT id, user_id, payouts_enabled FROM provider_profiles WHERE stripe_account_id = ?`,
    [account.id],
  );
  if (!provider) return null;
  const status = connectStatusFromAccount(account);
  const wasEnabled = Number(provider.payouts_enabled) === 1;
  if (wasEnabled !== status.payouts_enabled) {
    await execute(`UPDATE provider_profiles SET payouts_enabled = ?, updated_at = NOW() WHERE id = ?`, [
      status.payouts_enabled ? 1 : 0,
      provider.id,
    ]);
    if (status.payouts_enabled) {
      await notifyUser(
        null,
        provider.user_id,
        "payouts_enabled",
        "Versements activés",
        "Votre compte Stripe est vérifié : vos gains seront versés sur votre compte bancaire après chaque mission terminée.",
      ).catch(() => undefined);
    } else if (status.details_submitted) {
      await notifyUser(
        null,
        provider.user_id,
        "payouts_restricted",
        "Versements suspendus",
        "Stripe a besoin d'informations supplémentaires pour continuer vos versements. Ouvrez Paramètres > Versements pour les fournir.",
      ).catch(() => undefined);
    }
  }
  return status;
}

/** Désactive les versements d'un compte retiré de la plateforme. */
export async function detachConnectedAccount(accountId: string) {
  await execute(
    `UPDATE provider_profiles SET payouts_enabled = 0, stripe_account_id = NULL, updated_at = NOW() WHERE stripe_account_id = ?`,
    [accountId],
  );
}

/** État des versements du prestataire, lu chez Stripe (et resynchronisé en base). */
export async function getProviderConnectStatus(userId: string) {
  const provider = await loadProvider(userId);
  if (!provider.stripe_account_id) return { provider, status: connectStatusFromAccount(null) };
  try {
    const account = await getStripeClient().accounts.retrieve(provider.stripe_account_id);
    const status = (await syncConnectedAccount(account)) ?? connectStatusFromAccount(account);
    return { provider, status };
  } catch (error) {
    logStripeError("account status", provider.id, error);
    // Stripe inaccessible : on renvoie la dernière valeur connue.
    return {
      provider,
      status: { ...connectStatusFromAccount(null), connected: true, payouts_enabled: Number(provider.payouts_enabled) === 1 },
    };
  }
}

/**
 * Crée (si besoin) le compte connecté individuel du prestataire et renvoie un lien
 * d'onboarding Stripe hébergé.
 */
export async function createProviderOnboardingLink(userId: string, urls: { refresh_url: string; return_url: string }) {
  const provider = await loadProvider(userId);
  const stripe = getStripeClient();
  let accountId = provider.stripe_account_id;
  try {
    if (!accountId) {
      const account = await createIndividualAccount(stripe, provider);
      accountId = account.id;
      await execute(`UPDATE provider_profiles SET stripe_account_id = ?, payouts_enabled = 0, updated_at = NOW() WHERE id = ?`, [
        accountId,
        provider.id,
      ]);
      await prefillIndustry(stripe, accountId, provider.id);
    } else {
      // Comptes créés avant ce changement : on les passe en particulier tant que
      // l'onboarding n'est pas terminé (Stripe refuse ensuite de modifier le type).
      const account = await stripe.accounts.retrieve(accountId);
      if (account.business_type !== "individual" && !account.details_submitted) {
        await stripe.accounts.update(accountId, { business_type: "individual" }).catch(() => undefined);
      }
      if (!account.business_profile?.mcc && !account.details_submitted) {
        await prefillIndustry(stripe, accountId, provider.id);
      }
    }
    const link = await stripe.v2.core.accountLinks.create({
      account: accountId,
      use_case: {
        type: "account_onboarding",
        account_onboarding: {
          configurations: ["recipient"],
          collection_options: { fields: "currently_due" },
          refresh_url: urls.refresh_url,
          return_url: urls.return_url,
        },
      },
    });
    return { url: link.url };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logStripeError("onboarding", provider.id, error);
    if (isPlatformSetupError(error)) {
      throw new ApiError(503, "STRIPE_CONNECT_PLATFORM_SETUP", "Les versements ne sont pas encore ouverts. L'equipe Jobizy doit terminer leur configuration.");
    }
    throw new ApiError(502, "STRIPE_CONNECT_FAILED", "Configuration des versements impossible. Reessayez.");
  }
}

/** Lien de connexion au tableau de bord Stripe Express du prestataire. */
export async function createProviderDashboardLink(userId: string) {
  const provider = await loadProvider(userId);
  if (!provider.stripe_account_id) {
    throw new ApiError(409, "PAYOUTS_NOT_CONFIGURED", "Configurez d'abord vos versements.");
  }
  try {
    const link = await getStripeClient().accounts.createLoginLink(provider.stripe_account_id);
    return { url: link.url };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Erreur Stripe";
    throw new ApiError(409, "STRIPE_DASHBOARD_UNAVAILABLE", `Tableau de bord Stripe indisponible : ${message}`);
  }
}
