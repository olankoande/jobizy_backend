import { Router } from "express";
import { authRequired } from "../core/auth";
import { ApiError } from "../core/errors";
import { asyncHandler, ok } from "../core/http";
import { verifyReceiptToken } from "../core/tokens";
import { type ApiLocale, requestLocale } from "../services/catalog-i18n";
import { listReceipts, loadReceipt } from "../services/receipt";

export function receiptsRouter() {
  const router = Router();

  // Reçus de l'utilisateur connecté (commandes, forfaits, publications).
  router.get(
    "/receipts",
    authRequired,
    asyncHandler(async (req, res) => ok(res, await listReceipts(req.user!.id, requestLocale(req)))),
  );

  // PDF d'un reçu : lien signé temporaire, ou session du propriétaire ou d'un admin.
  router.get(
    "/receipts/:id/pdf",
    asyncHandler(async (req, res) => {
      const receiptId = String(req.params.id);
      const signed = typeof req.query.token === "string" && verifyReceiptToken(req.query.token) === receiptId;
      if (!signed && !req.user) throw new ApiError(401, "UNAUTHENTICATED", "Lien expire. Ouvrez vos recus depuis votre compte Jobizy.");
      const receipt = await loadReceipt(receiptId);
      if (!receipt || (!signed && receipt.userId !== req.user!.id && req.user!.role !== "admin")) {
        throw new ApiError(404, "RECEIPT_NOT_FOUND", "Recu introuvable.");
      }
      const lang = req.query.lang;
      const locale: ApiLocale | null = lang === "en-CA" || lang === "fr-CA" ? lang : null;
      const { filename, content } = await receipt.pdf(locale);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
      res.setHeader("Cache-Control", "private, no-store");
      return res.send(content);
    }),
  );

  return router;
}
