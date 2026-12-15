/**
 * Catalogue initial des services à prix fixe (73 prestations).
 * Idempotent : insère ou met à jour par slug. À lancer après un démarrage du backend
 * (qui crée les tables) : node scripts/seed-fixed-catalog.mjs
 * Variables : DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD.
 * Option --plans : met aussi le plan Pro à 19,99 $/mois et Starter à 9,99 $/mois.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

// Images des prestations : assets/catalog/<slug>.jpg, chargees dans media_files
// et servies par le backend (/api/v1/media/<id>). Une image televersee dans l'admin n'est jamais ecrasee ;
// les anciennes images du catalogue (catalog-*) qui ne servent plus sont supprimees a la fin.
const IMAGE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "catalog");

async function upsertCatalogImage(connection, slug) {
  for (const [ext, mime] of [["jpg", "image/jpeg"], ["png", "image/png"], ["svg", "image/svg+xml"]]) {
    const file = path.join(IMAGE_DIR, `${slug}.${ext}`);
    if (!existsSync(file)) continue;
    const data = readFileSync(file);
    // L'empreinte du fichier dans l'id : une image changee a une nouvelle URL (pas de vieux cache navigateur).
    const id = `catalog-${slug}-${createHash("sha1").update(data).digest("hex").slice(0, 8)}`;
    await connection.execute(
      `INSERT INTO media_files (id, filename, mime_type, size_bytes, data) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE filename = VALUES(filename), mime_type = VALUES(mime_type), size_bytes = VALUES(size_bytes), data = VALUES(data)`,
      [id, `${slug}.${ext}`, mime, data.length, data],
    );
    return `/api/v1/media/${id}`;
  }
  return null;
}

const NOTE_REGULATED =
  "Les interventions reglementees doivent etre reservees aux prestataires disposant des qualifications necessaires dans la province concernee.";

// [slug, nom, unité, prix en $]
const CATALOG = [
  {
    category: { slug: "montage-installation", name: "Montage et installation", icon: "toolbox", sort: 5, description: "Montage de meubles et petites installations a prix fixe." },
    services: [
      {
        slug: "montage-de-meubles",
        name: "Montage de meubles",
        description: "Montage de meubles en kit, a l'unite.",
        items: [
          ["montage-chaise", "Montage d'une chaise", "Unité", 25],
          ["montage-table", "Montage d'une table", "Unité", 45],
          ["montage-bureau", "Montage d'un bureau", "Unité", 60],
          ["montage-lit", "Montage d'un lit", "Unité", 80],
          ["montage-commode", "Montage d'une commode", "Unité", 75],
          ["montage-armoire-standard", "Montage d'une armoire standard", "Unité", 120],
        ],
      },
      {
        slug: "installations-murales",
        name: "Installations murales",
        description: "Fixation au mur de supports, rideaux, stores, etageres et cadres.",
        items: [
          ["installation-support-tv", "Installation d'un support TV", "Unité", 90],
          ["installation-rideaux", "Installation de rideaux", "Fenêtre", 45],
          ["installation-stores", "Installation de stores", "Fenêtre", 50],
          ["installation-etagere", "Installation d'une étagère", "Unité", 40],
          ["accrochage-tableau", "Accrochage d'un tableau", "Unité", 20],
        ],
      },
      {
        slug: "montage-exterieur",
        name: "Montage d'équipements extérieurs",
        description: "Montage de barbecue et de trampoline.",
        items: [
          ["montage-barbecue", "Montage d'un barbecue", "Unité", 80],
          ["montage-trampoline", "Montage d'un trampoline", "Unité", 150],
        ],
      },
    ],
  },
  {
    category: { slug: "jardinage-exterieur", name: "Jardinage et entretien extérieur", icon: "leaf", sort: 6, description: "Pelouse, haies, feuilles et nettoyage exterieur a prix fixe." },
    services: [
      {
        slug: "entretien-pelouse-jardin",
        name: "Entretien de pelouse et jardin",
        description: "Tonte, taille, desherbage, arrosage et plantations.",
        items: [
          ["tonte-pelouse-200", "Tonte de pelouse jusqu'à 200 m²", "Intervention", 45],
          ["tonte-pelouse-200-500", "Tonte de pelouse de 200 à 500 m²", "Intervention", 75],
          ["taille-haies", "Taille de haies", "Mètre linéaire", 10],
          ["ramassage-feuilles", "Ramassage de feuilles", "Terrain jusqu'à 200 m²", 80],
          ["desherbage", "Désherbage", "10 m²", 35],
          ["arrosage-jardin", "Arrosage de jardin", "Visite", 25],
          ["plantation-fleurs", "Plantation de fleurs", "Bac", 30],
        ],
      },
      {
        slug: "nettoyage-exterieur",
        name: "Nettoyage extérieur",
        description: "Terrasse, gouttieres accessibles et lavage a pression.",
        items: [
          ["nettoyage-terrasse", "Nettoyage de terrasse", "m²", 5],
          ["nettoyage-gouttieres", "Nettoyage de gouttières accessibles", "Mètre linéaire", 6],
          ["lavage-pression-entree", "Lavage à pression d'une entrée", "Jusqu'à 30 m²", 100],
        ],
      },
    ],
  },
  {
    category: { slug: "deneigement", name: "Déneigement", icon: "snowflake", sort: 7, description: "Deneigement d'entrees, trottoirs, escaliers, voitures et balcons." },
    services: [
      {
        slug: "deneigement-residentiel",
        name: "Déneigement résidentiel",
        description: "Deneigement a l'intervention.",
        pricing_note: "Le prix peut varier automatiquement selon l'epaisseur de neige.",
        items: [
          ["deneigement-entree-simple", "Déneigement d'une entrée simple", "Intervention", 35],
          ["deneigement-entree-double", "Déneigement d'une entrée double", "Intervention", 55],
          ["deneigement-trottoir", "Déneigement d'un trottoir", "Jusqu'à 10 mètres", 25],
          ["deneigement-escalier", "Déneigement d'un escalier", "Jusqu'à 10 marches", 20],
          ["deneigement-voiture", "Déneigement d'une voiture", "Véhicule", 25],
          ["epandage-sel", "Épandage de sel", "Entrée standard", 20],
          ["deneigement-balcon", "Déneigement d'un balcon", "Balcon standard", 40],
        ],
      },
    ],
  },
  {
    category: { slug: "mecanique automobile", existing: true },
    services: [
      {
        slug: "entretien-automobile",
        name: "Entretien automobile",
        description: "Lavage, nettoyage, phares, roues et essuie-glaces.",
        items: [
          ["lavage-exterieur-auto", "Lavage extérieur", "Véhicule", 35],
          ["nettoyage-interieur-auto", "Nettoyage intérieur", "Véhicule", 60],
          ["nettoyage-complet-auto", "Nettoyage complet", "Véhicule", 100],
          ["nettoyage-sieges-auto", "Nettoyage des sièges", "Siège", 25],
          ["polissage-phares", "Polissage des phares", "Paire", 70],
          ["changement-roues-jantes", "Changement de roues sur jantes", "4 roues", 80],
          ["remplacement-essuie-glaces", "Remplacement des essuie-glaces", "Paire, main-d'œuvre", 20],
          ["restauration-plastiques-interieurs", "Restauration des plastiques intérieurs", "Véhicule", 50],
        ],
      },
    ],
  },
  {
    category: { slug: "maison-entretien", existing: true },
    services: [
      {
        slug: "petites-reparations-domestiques",
        name: "Petites réparations domestiques",
        description: "Poignees, moustiquaires, murs, silicone, portes et coupe-froid.",
        pricing_note: NOTE_REGULATED,
        items: [
          ["remplacement-poignee-porte", "Remplacement d'une poignée de porte", "Unité", 40],
          ["remplacement-moustiquaire", "Remplacement d'une moustiquaire", "Unité", 60],
          ["reparation-petit-trou-mur", "Réparation d'un petit trou dans un mur", "Unité", 50],
          ["remplacement-silicone-baignoire", "Remplacement du silicone de baignoire", "Baignoire", 80],
          ["remplacement-siege-toilette", "Remplacement d'un siège de toilette", "Unité", 35],
          ["lubrification-portes", "Lubrification de portes", "Porte", 15],
          ["installation-coupe-froid", "Installation de coupe-froid", "Porte", 45],
          ["reglage-porte-armoire", "Réglage d'une porte d'armoire", "Porte", 25],
          ["peinture-porte-standard", "Peinture d'une porte standard", "Unité", 80],
        ],
      },
    ],
  },
  {
    category: { slug: "tech-numerique", existing: true },
    services: [
      {
        slug: "assistance-informatique-domicile",
        name: "Assistance informatique à domicile",
        description: "Configuration d'appareils, reseau, courriel et transfert de donnees.",
        items: [
          ["configuration-ordinateur-neuf", "Configuration d'un ordinateur neuf", "Appareil", 80],
          ["installation-imprimante", "Installation d'une imprimante", "Appareil", 50],
          ["configuration-routeur-wifi", "Configuration d'un routeur Wi-Fi", "Appareil", 75],
          ["installation-windows", "Installation de Windows", "Ordinateur, hors licence", 100],
          ["configuration-boite-courriel", "Configuration d'une boîte courriel", "Compte", 35],
          ["configuration-microsoft-365", "Configuration Microsoft 365", "Poste, hors abonnement", 60],
          ["installation-antivirus", "Installation d'un antivirus", "Appareil, hors licence", 40],
          ["configuration-telephone", "Configuration d'un téléphone", "Appareil", 50],
          ["transfert-donnees-standard", "Transfert de données standard", "Jusqu'à 100 Go", 80],
          ["configuration-smart-tv", "Configuration d'une Smart TV", "Appareil", 50],
        ],
      },
    ],
  },
  {
    category: { slug: "demenagement-livraison", name: "Déménagement et livraison", icon: "truck", sort: 8, description: "Deplacement d'objets lourds, enlevement et livraison locale." },
    services: [
      {
        slug: "deplacement-enlevement-objets",
        name: "Déplacement et enlèvement d'objets",
        description: "Deplacement de meubles lourds, enlevement et emballage.",
        items: [
          ["deplacement-canape-maison", "Déplacement d'un canapé dans une maison", "Unité", 60],
          ["deplacement-refrigerateur", "Déplacement d'un réfrigérateur", "Unité", 90],
          ["enlevement-matelas", "Enlèvement d'un matelas", "Unité", 60],
          ["enlevement-canape", "Enlèvement d'un canapé", "Unité", 90],
          ["emballage-cartons", "Emballage de cartons", "Carton standard", 10],
        ],
      },
      {
        slug: "livraison-locale",
        name: "Livraison locale",
        description: "Livraison de colis et de meubles, recuperation d'achats.",
        travel_fee_cents: 0,
        items: [
          ["livraison-petit-colis", "Livraison locale d'un petit colis", "Jusqu'à 10 km", 25],
          ["livraison-meuble-standard", "Livraison d'un meuble standard", "Jusqu'à 10 km", 80],
          ["recuperation-achat-marketplace", "Récupération d'un achat Marketplace", "Jusqu'à 10 km", 50],
        ],
      },
    ],
  },
  {
    category: { slug: "services-particuliers", name: "Services aux particuliers", icon: "paw", sort: 9, description: "Animaux, courses, repassage, organisation et surveillance." },
    services: [
      {
        slug: "soins-animaux",
        name: "Soins des animaux",
        description: "Promenade de chien et visite a domicile.",
        items: [
          ["promenade-chien", "Promenade de chien", "30 minutes", 20],
          ["visite-domicile-animal", "Visite à domicile pour animal", "30 minutes", 25],
        ],
      },
      {
        slug: "aide-a-domicile",
        name: "Aide à domicile",
        description: "Courses, repassage, organisation, plantes, surveillance et decorations.",
        items: [
          ["courses-alimentaires", "Courses alimentaires", "Mission standard", 30],
          ["repassage-vetements", "Repassage de vêtements", "Panier standard", 40],
          ["organisation-placard", "Organisation d'un placard", "Placard standard", 80],
          ["arrosage-plantes-absence", "Arrosage de plantes pendant une absence", "Visite", 20],
          ["surveillance-residence", "Surveillance visuelle d'une résidence", "Visite", 30],
          ["montage-decorations-fete", "Montage de décorations de fête", "Kit standard", 80],
        ],
      },
    ],
  },
];

async function main() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER ?? "root",
    password: process.env.DB_PASSWORD ?? "",
    database: process.env.DB_NAME ?? "jobizy",
  });

  const [tables] = await connection.query(
    `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('service_items', 'media_files')`,
  );
  if (tables.length < 2) {
    throw new Error("La table service_items n'existe pas encore : demarrez d'abord le backend pour appliquer la migration.");
  }

  let itemCount = 0;
  let serviceCount = 0;
  await connection.beginTransaction();
  try {
    for (const block of CATALOG) {
      const [catRows] = await connection.query(`SELECT id FROM categories WHERE slug = ?`, [block.category.slug]);
      let categoryId = catRows[0]?.id;
      if (!categoryId) {
        if (block.category.existing) throw new Error(`Categorie existante introuvable : ${block.category.slug}`);
        categoryId = randomUUID();
        await connection.execute(
          `INSERT INTO categories (id, name, slug, description, status, sort_order, icon) VALUES (?, ?, ?, ?, 'active', ?, ?)`,
          [categoryId, block.category.name, block.category.slug, block.category.description, block.category.sort, block.category.icon],
        );
      }

      for (const [serviceIndex, service] of block.services.entries()) {
        const [svcRows] = await connection.query(`SELECT id FROM services WHERE slug = ?`, [service.slug]);
        let serviceId = svcRows[0]?.id;
        const minPrice = Math.min(...service.items.map((item) => item[3]));
        const priceLabel = `A partir de ${minPrice} $`;
        if (!serviceId) {
          serviceId = randomUUID();
          await connection.execute(
            `INSERT INTO services (id, category_id, name, slug, description, status, sort_order, price_label, pricing_mode, pricing_note, travel_fee_cents)
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 'fixed', ?, ?)`,
            [serviceId, categoryId, service.name, service.slug, service.description, 10 + serviceIndex, priceLabel, service.pricing_note ?? null, service.travel_fee_cents ?? null],
          );
        } else {
          await connection.execute(
            `UPDATE services SET category_id = ?, name = ?, description = ?, price_label = ?, pricing_mode = 'fixed', pricing_note = ?, travel_fee_cents = ? WHERE id = ?`,
            [categoryId, service.name, service.description, priceLabel, service.pricing_note ?? null, service.travel_fee_cents ?? null, serviceId],
          );
        }
        serviceCount += 1;

        let firstImage = null;
        for (const [itemIndex, [slug, name, unit, price]] of service.items.entries()) {
          const imageUrl = await upsertCatalogImage(connection, slug);
          firstImage = firstImage ?? imageUrl;
          await connection.execute(
            `INSERT INTO service_items (id, service_id, name, slug, unit_label, unit_price_cents, sort_order, status, image_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
             ON DUPLICATE KEY UPDATE service_id = VALUES(service_id), name = VALUES(name), unit_label = VALUES(unit_label),
                                     unit_price_cents = VALUES(unit_price_cents), sort_order = VALUES(sort_order),
                                     image_url = IF(image_url IS NULL OR image_url LIKE '/api/v1/media/catalog-%', VALUES(image_url), image_url)`,
            [randomUUID(), serviceId, name, slug, unit, Math.round(price * 100), itemIndex, imageUrl],
          );
          itemCount += 1;
        }
        const serviceImage = (await upsertCatalogImage(connection, service.slug)) ?? firstImage;
        if (serviceImage) {
          await connection.execute(
            `UPDATE services SET image_url = ? WHERE id = ? AND (image_url IS NULL OR image_url LIKE '/api/v1/media/catalog-%')`,
            [serviceImage, serviceId],
          );
        }
      }
    }

    await connection.execute(
      `DELETE FROM media_files WHERE id LIKE 'catalog-%'
         AND CONCAT('/api/v1/media/', id) NOT IN (SELECT image_url FROM service_items WHERE image_url IS NOT NULL)
         AND CONCAT('/api/v1/media/', id) NOT IN (SELECT image_url FROM services WHERE image_url IS NOT NULL)`,
    );

    if (process.argv.includes("--plans")) {
      await connection.execute(`UPDATE plans SET price_cents = 1999 WHERE code = 'pro'`);
      await connection.execute(`UPDATE plans SET price_cents = 999 WHERE code = 'starter'`);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    await connection.end();
  }
  console.log(`Catalogue a prix fixe : ${serviceCount} services, ${itemCount} prestations.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
