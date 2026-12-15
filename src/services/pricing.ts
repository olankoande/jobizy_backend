/**
 * Calcul du prix d'une commande à prix fixe. Le prix est toujours recalculé ici
 * à partir des prix en base : les montants envoyés par le navigateur sont ignorés.
 */
import { query, queryOne } from "../core/db";
import { ApiError } from "../core/errors";
import { ensureFixedPricingSchema } from "./fixed-pricing-schema";
import { type ApiLocale, localizedColumn, localizedColumns } from "./catalog-i18n";

export type PricingSettings = {
  fixed_orders_enabled: boolean;
  provider_commission_bps: number;
  client_service_fee_bps: number;
  travel_base_fee_cents: number;
  travel_included_km: number;
  travel_per_km_cents: number;
  travel_margin_bps: number;
  urgent_surcharge_bps: number;
  selection_window_hours: number;
  full_refund_hours_before: number;
  late_cancel_refund_bps: number;
  payout_delay_hours: number;
  stripe_tax_enabled: boolean;
};

export const PRICING_INTEGER_FIELDS = [
  "provider_commission_bps",
  "client_service_fee_bps",
  "travel_base_fee_cents",
  "travel_included_km",
  "travel_per_km_cents",
  "travel_margin_bps",
  "urgent_surcharge_bps",
  "selection_window_hours",
  "full_refund_hours_before",
  "late_cancel_refund_bps",
  "payout_delay_hours",
] as const;

export async function getPricingSettings(): Promise<PricingSettings> {
  await ensureFixedPricingSchema();
  const row = await queryOne<any>(`SELECT * FROM pricing_settings WHERE id = 1`);
  const num = (value: unknown, fallback: number) => (value === null || value === undefined ? fallback : Number(value));
  return {
    fixed_orders_enabled: Number(row?.fixed_orders_enabled ?? 1) === 1,
    provider_commission_bps: num(row?.provider_commission_bps, 1500),
    client_service_fee_bps: num(row?.client_service_fee_bps, 400),
    travel_base_fee_cents: num(row?.travel_base_fee_cents, 1500),
    travel_included_km: num(row?.travel_included_km, 15),
    travel_per_km_cents: num(row?.travel_per_km_cents, 100),
    travel_margin_bps: num(row?.travel_margin_bps, 1500),
    urgent_surcharge_bps: num(row?.urgent_surcharge_bps, 3000),
    selection_window_hours: Math.max(1, num(row?.selection_window_hours, 24)),
    full_refund_hours_before: num(row?.full_refund_hours_before, 24),
    late_cancel_refund_bps: num(row?.late_cancel_refund_bps, 5000),
    payout_delay_hours: num(row?.payout_delay_hours, 48),
    stripe_tax_enabled: Number(row?.stripe_tax_enabled ?? 0) === 1,
  };
}

export type OrderLineInput = { service_item_id: string; quantity: number };

export type OrderLine = {
  service_item_id: string;
  name: string;
  unit_label: string;
  unit_price_cents: number;
  quantity: number;
  line_total_cents: number;
  image_url: string | null;
};

export type OrderPrice = {
  service_id: string;
  service_name: string;
  category_id: string;
  currency: string;
  lines: OrderLine[];
  subtotal_cents: number;
  urgent_surcharge_cents: number;
  travel_fee_cents: number;
  client_service_fee_cents: number;
  discount_cents: number;
  tax_cents: number;
  taxes_calculated_at_checkout: boolean;
  total_cents: number;
  commission_rate_bps: number;
  commission_cents: number;
  travel_margin_cents: number;
  provider_payout_cents: number;
  urgent: boolean;
  client_service_fee_bps: number;
  urgent_surcharge_bps: number;
};

function bps(amount: number, rateBps: number) {
  return Math.round((amount * rateBps) / 10_000);
}

export async function computeOrderPrice(input: {
  service_id: string;
  items: OrderLineInput[];
  urgency?: string | null;
  distance_km?: number | null;
}, locale: ApiLocale = "fr-CA"): Promise<OrderPrice> {
  // `locale` ne sert qu'à l'affichage (aperçu du panier) : une commande enregistrée garde les libellés français.
  const settings = await getPricingSettings();
  const serviceName = await localizedColumn(locale, "services", "s", "name");
  const itemTexts = await localizedColumns(locale, "service_items", "service_items", ["name", "unit_label"]);
  const service = await queryOne<any>(
    `SELECT s.id, ${serviceName}, s.status, s.category_id, s.pricing_mode, s.travel_fee_cents, s.urgent_allowed,
            c.commission_bps_override
       FROM services s
       JOIN categories c ON c.id = s.category_id
      WHERE s.id = ?`,
    [input.service_id],
  );
  if (!service || service.status !== "active") {
    throw new ApiError(400, "SERVICE_INVALID", "Le service doit etre actif.");
  }
  if (service.pricing_mode !== "fixed") {
    throw new ApiError(400, "SERVICE_NOT_FIXED_PRICE", "Ce service fonctionne sur devis.");
  }

  // Regroupe les quantités par prestation (une même prestation envoyée deux fois est additionnée).
  const quantities = new Map<string, number>();
  for (const line of input.items) {
    const quantity = Math.floor(Number(line.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    quantities.set(line.service_item_id, (quantities.get(line.service_item_id) ?? 0) + quantity);
  }
  if (quantities.size === 0) {
    throw new ApiError(400, "ORDER_EMPTY", "Ajoutez au moins une prestation.");
  }

  const ids = [...quantities.keys()];
  const items = await query<any>(
    `SELECT id, ${itemTexts}, unit_price_cents, min_quantity, max_quantity, quantity_step, image_url, status
       FROM service_items
      WHERE service_id = ? AND id IN (${ids.map(() => "?").join(", ")})`,
    [service.id, ...ids],
  );
  const byId = new Map(items.map((item) => [item.id, item]));

  const lines: OrderLine[] = [];
  for (const [itemId, quantity] of quantities) {
    const item = byId.get(itemId);
    if (!item || item.status !== "active") {
      throw new ApiError(400, "SERVICE_ITEM_INVALID", "Une prestation n'est plus disponible.");
    }
    const min = Number(item.min_quantity ?? 1);
    const max = item.max_quantity === null || item.max_quantity === undefined ? null : Number(item.max_quantity);
    const step = Math.max(1, Number(item.quantity_step ?? 1));
    if (quantity < min || (max !== null && quantity > max) || (quantity - min) % step !== 0) {
      throw new ApiError(400, "SERVICE_ITEM_QUANTITY_INVALID", `Quantite invalide pour « ${item.name} ».`);
    }
    const unitPrice = Number(item.unit_price_cents);
    lines.push({
      service_item_id: item.id,
      name: item.name,
      unit_label: item.unit_label,
      unit_price_cents: unitPrice,
      quantity,
      line_total_cents: unitPrice * quantity,
      image_url: item.image_url ?? null,
    });
  }

  const subtotal = lines.reduce((sum, line) => sum + line.line_total_cents, 0);
  const urgent = input.urgency === "urgent" && Number(service.urgent_allowed ?? 1) === 1;
  const urgentSurcharge = urgent ? bps(subtotal, settings.urgent_surcharge_bps) : 0;

  // Déplacement : forfait (propre au service ou général) couvrant un rayon de base,
  // puis supplément au km au-delà quand la distance est connue.
  const baseTravel = service.travel_fee_cents !== null && service.travel_fee_cents !== undefined
    ? Number(service.travel_fee_cents)
    : settings.travel_base_fee_cents;
  const distance = Number(input.distance_km ?? 0);
  const extraKm = distance > settings.travel_included_km ? Math.ceil(distance - settings.travel_included_km) : 0;
  const travelFee = baseTravel + extraKm * settings.travel_per_km_cents;

  const workAmount = subtotal + urgentSurcharge;
  const clientServiceFee = bps(workAmount, settings.client_service_fee_bps);
  const discount = 0;
  const total = workAmount + travelFee + clientServiceFee - discount;

  const commissionRate = service.commission_bps_override !== null && service.commission_bps_override !== undefined
    ? Number(service.commission_bps_override)
    : settings.provider_commission_bps;
  const commission = bps(workAmount, commissionRate);
  const travelMargin = bps(travelFee, settings.travel_margin_bps);
  const providerPayout = workAmount - commission + (travelFee - travelMargin);

  const currencyRow = await queryOne<{ currency: string }>(`SELECT currency FROM platform_settings WHERE id = 1`);

  return {
    service_id: service.id,
    service_name: service.name,
    category_id: service.category_id,
    currency: currencyRow?.currency ?? "CAD",
    lines,
    subtotal_cents: subtotal,
    urgent_surcharge_cents: urgentSurcharge,
    travel_fee_cents: travelFee,
    client_service_fee_cents: clientServiceFee,
    discount_cents: discount,
    tax_cents: 0,
    taxes_calculated_at_checkout: settings.stripe_tax_enabled,
    total_cents: total,
    commission_rate_bps: commissionRate,
    commission_cents: commission,
    travel_margin_cents: travelMargin,
    provider_payout_cents: providerPayout,
    urgent,
    client_service_fee_bps: settings.client_service_fee_bps,
    urgent_surcharge_bps: settings.urgent_surcharge_bps,
  };
}
