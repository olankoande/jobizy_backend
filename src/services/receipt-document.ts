/** Mise en forme du reçu Jobizy : PDF (format Lettre) et courriel, en français ou en anglais. */
import fs from "fs";
import path from "path";
import PDFDocument from "pdfkit";
import type { ApiLocale } from "./catalog-i18n";
import { escapeHtml } from "./email";
import type { Receipt } from "./receipt";

const COLORS = {
  ink: "#0e2245",
  muted: "#56657d",
  blue: "#1748a8",
  orange: "#f7841e",
  border: "#e3e9f3",
  panel: "#f5f8fd",
  success: "#13915a",
  successSoft: "#e3f4ec",
  warning: "#9a5b00",
  warningSoft: "#fdf0dc",
};

const LABELS = {
  "fr-CA": {
    receipt: "Reçu de paiement",
    number: "Numéro de reçu",
    paidOn: "Date du paiement",
    method: "Moyen de paiement",
    reference: "Référence",
    billedTo: "Payé par",
    details: "Détails",
    provider: "Prestataire",
    providerPending: "À confirmer",
    plannedDate: "Date prévue",
    address: "Adresse du service",
    period: "Période couverte",
    description: "Description",
    quantity: "Qté",
    unitPrice: "Prix unitaire",
    amount: "Montant",
    subtotal: "Sous-total",
    taxes: "Taxes",
    total: "Total payé",
    refunded: "Remboursé",
    net: "Net après remboursement",
    status: { paid: "Payé", partially_refunded: "Remboursé en partie", refunded: "Remboursé" },
    gst: "No TPS",
    qst: "No TVQ",
    proof: "Ce reçu confirme le paiement reçu par Jobizy. Conservez-le pour vos dossiers.",
    questions: "Une question sur ce paiement ?",
    range: (start: string, end: string) => `Du ${start} au ${end}`,
    subject: (title: string, number: string) => `Votre reçu Jobizy : ${title} (${number})`,
    hello: (name: string) => `Bonjour ${name},`,
    thanks: "Merci, votre paiement est confirmé. Votre reçu est joint en PDF.",
    next: {
      order: (hours: number) =>
        `Les prestataires disponibles de votre zone vont se manifester et vous choisirez celui qui vous convient. Sans choix de votre part sous ${hours} h, la commande est annulée et remboursée.`,
      subscription: "Votre forfait est actif.",
      publication: "Votre demande est publiée et visible par les prestataires.",
    },
    viewReceipts: "Voir mes reçus",
    stripeReceipt: "Voir le reçu Stripe",
    team: "L'équipe Jobizy",
    filename: "recu-jobizy",
  },
  "en-CA": {
    receipt: "Payment receipt",
    number: "Receipt number",
    paidOn: "Payment date",
    method: "Payment method",
    reference: "Reference",
    billedTo: "Paid by",
    details: "Details",
    provider: "Provider",
    providerPending: "To be confirmed",
    plannedDate: "Planned date",
    address: "Service address",
    period: "Period covered",
    description: "Description",
    quantity: "Qty",
    unitPrice: "Unit price",
    amount: "Amount",
    subtotal: "Subtotal",
    taxes: "Taxes",
    total: "Total paid",
    refunded: "Refunded",
    net: "Net after refund",
    status: { paid: "Paid", partially_refunded: "Partially refunded", refunded: "Refunded" },
    gst: "GST no.",
    qst: "QST no.",
    proof: "This receipt confirms the payment received by Jobizy. Please keep it for your records.",
    questions: "Questions about this payment?",
    range: (start: string, end: string) => `${start} to ${end}`,
    subject: (title: string, number: string) => `Your Jobizy receipt: ${title} (${number})`,
    hello: (name: string) => `Hello ${name},`,
    thanks: "Thank you, your payment is confirmed. Your receipt is attached as a PDF.",
    next: {
      order: (hours: number) =>
        `Available providers in your area will respond and you will choose the one that suits you. If you don't choose within ${hours} hours, the order is cancelled and refunded.`,
      subscription: "Your plan is active.",
      publication: "Your request is posted and visible to providers.",
    },
    viewReceipts: "View my receipts",
    stripeReceipt: "View the Stripe receipt",
    team: "The Jobizy team",
    filename: "jobizy-receipt",
  },
} satisfies Record<ApiLocale, unknown>;

/** Coordonnées de l'émetteur : seules les valeurs configurées dans l'environnement sont imprimées. */
function issuer() {
  const value = (key: string) => process.env[key]?.trim() || null;
  return {
    name: value("RECEIPT_COMPANY_NAME") ?? "Jobizy",
    address: value("RECEIPT_COMPANY_ADDRESS"),
    email: value("RECEIPT_SUPPORT_EMAIL") ?? "support@jobizy.ca",
    gst: value("RECEIPT_GST_NUMBER"),
    qst: value("RECEIPT_QST_NUMBER"),
  };
}

function money(cents: number, receipt: Receipt) {
  return new Intl.NumberFormat(receipt.locale, { style: "currency", currency: receipt.currency }).format(cents / 100);
}

function longDate(date: Date, locale: ApiLocale) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "America/Toronto" }).format(date);
}

function longDateTime(date: Date, locale: ApiLocale) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeStyle: "short", timeZone: "America/Toronto" }).format(date);
}

/** Colonne DATE sans heure : mysql2 la renvoie à minuit, heure du serveur. Aucun décalage de fuseau à appliquer. */
function calendarDay(value: Date | string, locale: ApiLocale) {
  const date = value instanceof Date ? value : new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(date);
}

function percentage(value: number, locale: ApiLocale) {
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(value);
  return locale === "fr-CA" ? `${number} %` : `${number}%`;
}

function detailRows(receipt: Receipt): Array<[string, string]> {
  const text = LABELS[receipt.locale];
  const rows: Array<[string, string]> = [];
  if (receipt.order) {
    rows.push([text.provider, receipt.order.provider_name ?? text.providerPending]);
    if (receipt.order.desired_date) rows.push([text.plannedDate, calendarDay(receipt.order.desired_date, receipt.locale)]);
    if (receipt.order.address) rows.push([text.address, receipt.order.address]);
  }
  if (receipt.period) {
    rows.push([text.period, text.range(longDate(receipt.period.start, receipt.locale), longDate(receipt.period.end, receipt.locale))]);
  }
  return rows;
}

function paymentRows(receipt: Receipt): Array<[string, string]> {
  const text = LABELS[receipt.locale];
  return [
    [text.number, receipt.number],
    [text.paidOn, longDateTime(receipt.paid_at, receipt.locale)],
    ...(receipt.payment_method ? [[text.method, receipt.payment_method] as [string, string]] : []),
  ];
}

function totalRows(receipt: Receipt): Array<{ label: string; value: string; strong?: boolean }> {
  const text = LABELS[receipt.locale];
  const taxes = receipt.taxes.length > 0
    ? receipt.taxes.map((tax) => ({
        label: tax.percentage ? `${tax.name} (${percentage(tax.percentage, receipt.locale)})` : tax.name,
        value: money(tax.amount_cents, receipt),
      }))
    : [{ label: text.taxes, value: money(receipt.tax_cents, receipt) }];
  return [
    { label: text.subtotal, value: money(receipt.subtotal_cents, receipt) },
    ...taxes,
    { label: `${text.total} (${receipt.currency})`, value: money(receipt.total_cents, receipt), strong: true },
    ...(receipt.refunded_cents > 0
      ? [
          { label: text.refunded, value: money(-receipt.refunded_cents, receipt) },
          { label: text.net, value: money(receipt.total_cents - receipt.refunded_cents, receipt), strong: true },
        ]
      : []),
  ];
}

export function receiptFileName(receipt: Receipt) {
  return `${LABELS[receipt.locale].filename}-${receipt.number}.pdf`;
}

/** Les polices intégrées au PDF ne couvrent que les caractères latins (Windows-1252). */
function pdfText(value: string) {
  return value
    .replace(/[\u202f\u2009\u2007]/g, "\u00a0")
    .replace(/\u2212/g, "-")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\u0020-\u007e\u00a0-\u00ff\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac\u2122]/gu, (char) => {
      const plain = char.normalize("NFD").replace(/\p{M}/gu, "");
      return /^[\u0020-\u007e]+$/.test(plain) ? plain : "?";
    });
}

function loadLogo() {
  const file = path.resolve(process.cwd(), "assets", "brand", "logo-jobizy.png");
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

const LEFT = 50;
const RIGHT = 562;
const WIDTH = RIGHT - LEFT;
const PAGE_BOTTOM = 700;

export async function renderReceiptPdf(receipt: Receipt): Promise<Buffer> {
  const text = LABELS[receipt.locale];
  const company = issuer();
  const doc = new PDFDocument({
    size: "LETTER",
    margin: 0,
    bufferPages: true,
    lang: receipt.locale,
    info: { Title: `${text.receipt} ${receipt.number}`, Author: company.name },
  });
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  /** Écrit un texte et renvoie sa hauteur. */
  const write = (
    value: string,
    x: number,
    y: number,
    options: { width: number; size?: number; bold?: boolean; color?: string; align?: "left" | "right" | "center" },
  ) => {
    const content = pdfText(value);
    const layout = { width: options.width, align: options.align ?? "left", lineGap: 2 } as const;
    doc.font(options.bold ? "Helvetica-Bold" : "Helvetica").fontSize(options.size ?? 10).fillColor(options.color ?? COLORS.ink);
    const height = doc.heightOfString(content, layout);
    doc.text(content, x, y, layout);
    return height;
  };
  const rule = (y: number, x = LEFT) => doc.moveTo(x, y).lineTo(RIGHT, y).lineWidth(1).strokeColor(COLORS.border).stroke();
  const pageStart = () => {
    doc.rect(0, 0, doc.page.width, 6).fill(COLORS.orange);
    return 40;
  };

  // En-tête
  let y = pageStart();
  const logo = loadLogo();
  if (logo) doc.image(logo, LEFT, y - 8, { height: 84 });
  else write(company.name, LEFT, y + 10, { width: 200, size: 26, bold: true, color: COLORS.blue });
  write(text.receipt, 262, y, { width: 300, size: 22, bold: true, align: "right" });
  write(receipt.number, 262, y + 30, { width: 300, size: 11, color: COLORS.muted, align: "right" });
  const status = text.status[receipt.status];
  doc.font("Helvetica-Bold").fontSize(10);
  const pillWidth = doc.widthOfString(status) + 24;
  const paid = receipt.status === "paid";
  doc.roundedRect(RIGHT - pillWidth, y + 50, pillWidth, 22, 11).fill(paid ? COLORS.successSoft : COLORS.warningSoft);
  write(status, RIGHT - pillWidth, y + 56, { width: pillWidth, bold: true, align: "center", color: paid ? COLORS.success : COLORS.warning });

  // Payeur et paiement
  y = 142;
  rule(y);
  y += 18;
  const columnWidth = 240;
  const rightColumn = RIGHT - columnWidth;
  let leftY = y + write(text.billedTo, LEFT, y, { width: columnWidth, size: 9, color: COLORS.muted }) + 3;
  if (receipt.billed_to.name) leftY += write(receipt.billed_to.name, LEFT, leftY, { width: columnWidth, size: 12, bold: true }) + 2;
  for (const line of [...receipt.billed_to.address, receipt.billed_to.email]) {
    leftY += write(line, LEFT, leftY, { width: columnWidth, color: COLORS.muted }) + 1;
  }
  let rightY = y;
  for (const [label, value] of paymentRows(receipt)) {
    rightY += write(label, rightColumn, rightY, { width: columnWidth, size: 9, color: COLORS.muted }) + 1;
    rightY += write(value, rightColumn, rightY, { width: columnWidth, bold: true }) + 7;
  }
  y = Math.max(leftY, rightY) + 12;

  // Service ou forfait
  const details = detailRows(receipt);
  const labelWidth = 120;
  const valueWidth = WIDTH - labelWidth - 32;
  doc.font("Helvetica-Bold").fontSize(13);
  const titleHeight = doc.heightOfString(pdfText(receipt.title), { width: WIDTH - 32, lineGap: 2 });
  doc.font("Helvetica").fontSize(10);
  const rowHeights = details.map(([, value]) => doc.heightOfString(pdfText(value), { width: valueWidth, lineGap: 2 }) + 4);
  const panelHeight = 28 + titleHeight + rowHeights.reduce((sum, height) => sum + height, 0) + (details.length > 0 ? 6 : 0);
  doc.roundedRect(LEFT, y, WIDTH, panelHeight, 10).fill(COLORS.panel);
  let panelY = y + 14;
  panelY += write(receipt.title, LEFT + 16, panelY, { width: WIDTH - 32, size: 13, bold: true }) + 6;
  details.forEach(([label, value], index) => {
    write(label, LEFT + 16, panelY, { width: labelWidth, color: COLORS.muted });
    write(value, LEFT + 16 + labelWidth, panelY, { width: valueWidth });
    panelY += rowHeights[index];
  });
  y += panelHeight + 24;

  // Lignes
  const columns = { label: LEFT, quantity: 330, unit: 370, amount: 472 };
  const tableHead = () => {
    write(text.description, columns.label, y, { width: 270, size: 9, color: COLORS.muted });
    write(text.quantity, columns.quantity, y, { width: 36, size: 9, color: COLORS.muted, align: "right" });
    write(text.unitPrice, columns.unit, y, { width: 96, size: 9, color: COLORS.muted, align: "right" });
    write(text.amount, columns.amount, y, { width: 90, size: 9, color: COLORS.muted, align: "right" });
    y += 16;
    rule(y);
    y += 10;
  };
  const newPage = () => {
    doc.addPage();
    y = pageStart();
  };
  tableHead();
  for (const line of receipt.lines) {
    if (y > PAGE_BOTTOM - 40) {
      newPage();
      tableHead();
    }
    let height = write(line.label, columns.label, y, { width: 270, bold: true });
    write(String(line.quantity), columns.quantity, y, { width: 36, align: "right" });
    write(money(line.unit_cents, receipt), columns.unit, y, { width: 96, align: "right" });
    write(money(line.total_cents, receipt), columns.amount, y, { width: 90, align: "right" });
    if (line.detail) height += write(line.detail, columns.label, y + height, { width: 270, size: 9, color: COLORS.muted });
    y += height + 3;
    rule(y);
    y += 8;
  }

  // Totaux
  const totals = totalRows(receipt);
  if (y + totals.reduce((sum, row) => sum + (row.strong ? 35 : 19), 4) > PAGE_BOTTOM + 4) newPage();
  y += 4;
  for (const row of totals) {
    if (row.strong) {
      rule(y, 322);
      y += 9;
    }
    write(row.label, 322, y, { width: 150, bold: row.strong, size: row.strong ? 11 : 10, color: row.strong ? COLORS.ink : COLORS.muted });
    write(row.value, columns.amount - 10, y, { width: 100, bold: row.strong, size: row.strong ? 13 : 10, align: "right" });
    y += row.strong ? 26 : 19;
  }

  // Pied de page, sur chaque page
  const taxNumbers = [company.gst && `${text.gst} ${company.gst}`, company.qst && `${text.qst} ${company.qst}`].filter(Boolean).join("   ");
  const footer = [
    [company.name, company.address].filter(Boolean).join(" · "),
    taxNumbers,
    receipt.payment_reference && `${text.reference} ${receipt.payment_reference}`,
    `${text.questions} ${company.email}`,
  ].filter(Boolean);
  const pages = doc.bufferedPageRange();
  for (let page = pages.start; page < pages.start + pages.count; page += 1) {
    doc.switchToPage(page);
    rule(712);
    let footerY = 720;
    footerY += write(text.proof, LEFT, footerY, { width: WIDTH, size: 8, color: COLORS.muted });
    write(footer.join("   |   "), LEFT, footerY, { width: WIDTH, size: 8, color: COLORS.muted });
    if (pages.count > 1) write(`${page + 1} / ${pages.count}`, LEFT, 768, { width: WIDTH, size: 8, color: COLORS.muted, align: "right" });
  }
  doc.end();
  return finished;
}

export function buildReceiptEmail(receipt: Receipt) {
  const text = LABELS[receipt.locale];
  const company = issuer();
  const base = (process.env.FRONTEND_URL ?? "http://localhost:5173").trim().replace(/\/+$/, "");
  const receiptsUrl = `${base}/${receipt.locale}/${receipt.kind === "subscription" ? "pro" : "app"}/recus`;
  const next =
    receipt.kind !== "order"
      ? text.next[receipt.kind]
      : receipt.order?.choose_within_hours
        ? text.next.order(receipt.order.choose_within_hours)
        : null;
  const hello = text.hello(receipt.billed_to.name ?? receipt.billed_to.email);
  const info = [...paymentRows(receipt), ...detailRows(receipt)];
  const totals = totalRows(receipt);
  const colon = receipt.locale === "en-CA" ? ":" : " :";
  const lineLabel = (line: Receipt["lines"][number]) => (line.quantity > 1 ? `${line.quantity} × ${line.label}` : line.label);

  const plain = [
    hello,
    "",
    text.thanks,
    ...(next ? [next] : []),
    "",
    receipt.title,
    ...info.map(([label, value]) => `${label}${colon} ${value}`),
    "",
    ...receipt.lines.map((line) => `${lineLabel(line)}${colon} ${money(line.total_cents, receipt)}`),
    ...totals.map((row) => `${row.label}${colon} ${row.value}`),
    "",
    `${text.viewReceipts}${colon} ${receiptsUrl}`,
    ...(receipt.stripe_receipt_url ? [`${text.stripeReceipt}${colon} ${receipt.stripe_receipt_url}`] : []),
    "",
    `${text.questions} ${company.email}`,
    text.team,
  ].join("\n");

  const infoHtml = info
    .map(
      ([label, value]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:${COLORS.muted};vertical-align:top;">${escapeHtml(label)}</td><td style="padding:4px 0;text-align:right;font-weight:600;">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  const linesHtml = receipt.lines
    .map(
      (line) =>
        `<tr><td style="padding:10px 12px 10px 0;border-bottom:1px solid ${COLORS.border};">${escapeHtml(lineLabel(line))}${line.detail ? `<br /><span style="font-size:12px;color:${COLORS.muted};">${escapeHtml(line.detail)}</span>` : ""}</td><td style="padding:10px 0;border-bottom:1px solid ${COLORS.border};text-align:right;white-space:nowrap;vertical-align:top;">${escapeHtml(money(line.total_cents, receipt))}</td></tr>`,
    )
    .join("");
  const totalsHtml = totals
    .map(
      (row) =>
        `<tr><td style="padding:6px 12px 6px 0;${row.strong ? "font-weight:700;font-size:16px;" : `color:${COLORS.muted};`}">${escapeHtml(row.label)}</td><td style="padding:6px 0;text-align:right;white-space:nowrap;${row.strong ? "font-weight:700;font-size:18px;" : ""}">${escapeHtml(row.value)}</td></tr>`,
    )
    .join("");
  const table = `role="presentation" width="100%" cellspacing="0" cellpadding="0"`;

  const html = `<!doctype html>
<html lang="${receipt.locale}">
  <head><meta charset="utf-8" /><meta name="viewport" content="width=device-width" /></head>
  <body style="margin:0;padding:0;background:${COLORS.panel};font-family:Arial,sans-serif;color:${COLORS.ink};">
    <table ${table} style="padding:24px 12px;"><tr><td align="center">
      <table ${table} style="max-width:600px;background:#ffffff;border-radius:16px;border:1px solid ${COLORS.border};border-top:5px solid ${COLORS.orange};">
        <tr><td style="padding:28px 28px 0;">
          <img src="${escapeHtml(base)}/logo.png" alt="Jobizy" width="88" height="88" style="display:block;" />
          <h1 style="margin:12px 0 4px;font-size:24px;line-height:1.25;">${escapeHtml(text.receipt)}</h1>
          <div style="font-size:32px;font-weight:700;color:${COLORS.blue};margin:8px 0 16px;">${escapeHtml(money(receipt.total_cents, receipt))}</div>
          <p style="margin:0 0 8px;font-size:15px;line-height:1.6;">${escapeHtml(hello)}</p>
          <p style="margin:0 0 8px;font-size:15px;line-height:1.6;">${escapeHtml(text.thanks)}</p>
          ${next ? `<p style="margin:0 0 8px;font-size:15px;line-height:1.6;">${escapeHtml(next)}</p>` : ""}
        </td></tr>
        <tr><td style="padding:16px 28px 0;">
          <div style="background:${COLORS.panel};border-radius:12px;padding:16px;">
            <div style="font-size:16px;font-weight:700;margin-bottom:8px;">${escapeHtml(receipt.title)}</div>
            <table ${table} style="font-size:14px;line-height:1.5;">${infoHtml}</table>
          </div>
        </td></tr>
        <tr><td style="padding:16px 28px 0;">
          <table ${table} style="font-size:14px;line-height:1.5;">${linesHtml}</table>
          <table ${table} style="font-size:14px;line-height:1.5;margin-top:8px;">${totalsHtml}</table>
        </td></tr>
        <tr><td style="padding:20px 28px 0;">
          <a href="${escapeHtml(receiptsUrl)}" style="display:inline-block;background:${COLORS.blue};color:#ffffff;text-decoration:none;padding:13px 22px;border-radius:10px;font-weight:700;font-size:15px;">${escapeHtml(text.viewReceipts)}</a>
          ${receipt.stripe_receipt_url ? `<div style="margin-top:14px;font-size:14px;"><a href="${escapeHtml(receipt.stripe_receipt_url)}" style="color:${COLORS.blue};">${escapeHtml(text.stripeReceipt)}</a></div>` : ""}
        </td></tr>
        <tr><td style="padding:24px 28px 28px;font-size:13px;line-height:1.6;color:${COLORS.muted};">
          ${escapeHtml(text.questions)} <a href="mailto:${escapeHtml(company.email)}" style="color:${COLORS.blue};">${escapeHtml(company.email)}</a><br />${escapeHtml(text.team)}
        </td></tr>
      </table>
    </td></tr></table>
  </body>
</html>`;

  return { subject: text.subject(receipt.title, receipt.number), text: plain, html };
}
