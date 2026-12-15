/**
 * Traductions anglaises (en-CA) du catalogue de base.
 * Clés : slug pour categories / services / service_items, id pour zones, code pour plans.
 * Appliquées seulement si la colonne « _en » est vide : l'admin garde la main.
 */
type Translations = Record<string, Record<string, Record<string, string>>>;

const from = (amount: number) => `From $${amount}`;

export const CATALOG_TRANSLATIONS: Translations = {
  categories: {
    "maison-entretien": {
      name: "Home & Maintenance",
      description: "Residential maintenance and upkeep services.",
      marketing_title: "Keep your home in shape, hassle-free",
      marketing_subtitle: "Painting, repairs and upkeep with clear, comparable quotes.",
    },
    "mecanique automobile": {
      name: "Auto mechanics",
      description: "Car mechanic services.",
    },
    "metiers-specialises": {
      name: "Skilled trades",
      description: "Plumbing, electrical and technical work.",
      marketing_title: "Local pros when it really matters",
      marketing_subtitle: "Emergencies, installations and technical work with clear timelines.",
    },
    "tech-numerique": {
      name: "Tech & Digital",
      description: "Troubleshooting, setup and IT support.",
      marketing_title: "Tech support made simple",
      marketing_subtitle: "Troubleshooting and setup with a clearer, faster brief.",
    },
    "montage-installation": {
      name: "Assembly & installation",
      description: "Furniture assembly and small installations at a fixed price.",
    },
    "jardinage-exterieur": {
      name: "Gardening & outdoor care",
      description: "Lawn, hedges, leaves and outdoor cleaning at a fixed price.",
    },
    deneigement: {
      name: "Snow removal",
      description: "Snow clearing for driveways, sidewalks, stairs, cars and balconies.",
    },
    "demenagement-livraison": {
      name: "Moving & delivery",
      description: "Moving heavy items, removal and local delivery.",
    },
    "services-particuliers": {
      name: "Personal services",
      description: "Pets, errands, ironing, organizing and home watch.",
    },
  },

  services: {
    "depannage-ordinateur-portable": {
      name: "Laptop troubleshooting",
      description: "Slow computer, migration and software restoration.",
      marketing_title: "A computer back in shape, without the jargon",
      price_label: "Quick diagnosis, then remote or on-site service",
      indicative_price_label: "Quick diagnosis, then remote or on-site service",
    },
    "peinture-appartement-3-1-2": {
      name: "Painting a 3½ apartment",
      description: "Wall painting and finishing touch-ups.",
      marketing_title: "Refresh your place in a short window",
      price_label: "Materials and finishes included depending on wall condition",
      indicative_price_label: "Materials and finishes included depending on wall condition",
    },
    "reparation-fuite-eau": {
      name: "Water leak repair",
      description: "Fast repair of leaks under sinks, valves or pipes.",
      marketing_title: "Fast service with standard parts",
      price_label: "Local emergency, quote in under an hour",
      indicative_price_label: "Local emergency, quote in under an hour",
    },
    "installation-borne-ve": {
      name: "EV charger installation",
      description: "Residential 240V charger installation and panel check.",
      marketing_title: "A properly planned home installation",
      price_label: "Quoted after a technical visit and panel capacity check",
      indicative_price_label: "Quoted after a technical visit and panel capacity check",
    },
    "assistance-informatique-domicile": {
      name: "In-home computer help",
      description: "Device setup, network, email and data transfer.",
      price_label: from(35),
      indicative_price_label: from(35),
    },
    "deneigement-residentiel": {
      name: "Residential snow removal",
      description: "Snow removal per visit.",
      price_label: from(20),
      indicative_price_label: from(20),
      pricing_note: "The price may adjust automatically based on snow depth.",
    },
    "deplacement-enlevement-objets": {
      name: "Moving & item removal",
      description: "Moving heavy furniture, removal and packing.",
      price_label: from(10),
      indicative_price_label: from(10),
    },
    "entretien-automobile": {
      name: "Car care",
      description: "Washing, cleaning, headlights, wheels and wipers.",
      price_label: from(20),
      indicative_price_label: from(20),
    },
    "entretien-pelouse-jardin": {
      name: "Lawn & garden care",
      description: "Mowing, trimming, weeding, watering and planting.",
      price_label: from(10),
      indicative_price_label: from(10),
    },
    "montage-de-meubles": {
      name: "Furniture assembly",
      description: "Flat-pack furniture assembly, per item.",
      price_label: from(25),
      indicative_price_label: from(25),
    },
    "petites-reparations-domestiques": {
      name: "Small home repairs",
      description: "Handles, screens, walls, caulking, doors and weatherstripping.",
      price_label: from(15),
      indicative_price_label: from(15),
      pricing_note: "Regulated work must be booked with providers who hold the required qualifications in the province concerned.",
    },
    "soins-animaux": {
      name: "Pet care",
      description: "Dog walking and home visits.",
      price_label: from(20),
      indicative_price_label: from(20),
    },
    "aide-a-domicile": {
      name: "Home help",
      description: "Errands, ironing, organizing, plants, home watch and decorations.",
      price_label: from(20),
      indicative_price_label: from(20),
    },
    "installations-murales": {
      name: "Wall mounting",
      description: "Mounting brackets, curtains, blinds, shelves and frames.",
      price_label: from(20),
      indicative_price_label: from(20),
    },
    "livraison-locale": {
      name: "Local delivery",
      description: "Parcel and furniture delivery, purchase pickup.",
      price_label: from(25),
      indicative_price_label: from(25),
    },
    "nettoyage-exterieur": {
      name: "Outdoor cleaning",
      description: "Decks, reachable gutters and pressure washing.",
      price_label: from(5),
      indicative_price_label: from(5),
    },
    "montage-exterieur": {
      name: "Outdoor equipment assembly",
      description: "Barbecue and trampoline assembly.",
      price_label: from(80),
      indicative_price_label: from(80),
    },
  },

  service_items: {
    // Assistance informatique à domicile
    "configuration-ordinateur-neuf": { name: "New computer setup", unit_label: "Device" },
    "installation-imprimante": { name: "Printer installation", unit_label: "Device" },
    "configuration-routeur-wifi": { name: "Wi-Fi router setup", unit_label: "Device" },
    "installation-windows": { name: "Windows installation", unit_label: "Computer, licence not included" },
    "configuration-boite-courriel": { name: "Email account setup", unit_label: "Account" },
    "configuration-microsoft-365": { name: "Microsoft 365 setup", unit_label: "Workstation, subscription not included" },
    "installation-antivirus": { name: "Antivirus installation", unit_label: "Device, licence not included" },
    "configuration-telephone": { name: "Phone setup", unit_label: "Device" },
    "transfert-donnees-standard": { name: "Standard data transfer", unit_label: "Up to 100 GB" },
    "configuration-smart-tv": { name: "Smart TV setup", unit_label: "Device" },
    // Déneigement résidentiel
    "deneigement-entree-simple": { name: "Single driveway snow removal", unit_label: "Visit" },
    "deneigement-entree-double": { name: "Double driveway snow removal", unit_label: "Visit" },
    "deneigement-trottoir": { name: "Sidewalk snow removal", unit_label: "Up to 10 metres" },
    "deneigement-escalier": { name: "Stair snow removal", unit_label: "Up to 10 steps" },
    "deneigement-voiture": { name: "Car snow removal", unit_label: "Vehicle" },
    "epandage-sel": { name: "Salt spreading", unit_label: "Standard driveway" },
    "deneigement-balcon": { name: "Balcony snow removal", unit_label: "Standard balcony" },
    // Déplacement et enlèvement d'objets
    "deplacement-canape-maison": { name: "Moving a sofa within a home", unit_label: "Item" },
    "deplacement-refrigerateur": { name: "Moving a refrigerator", unit_label: "Item" },
    "enlevement-matelas": { name: "Mattress removal", unit_label: "Item" },
    "enlevement-canape": { name: "Sofa removal", unit_label: "Item" },
    "emballage-cartons": { name: "Box packing", unit_label: "Standard box" },
    // Entretien automobile
    "lavage-exterieur-auto": { name: "Exterior wash", unit_label: "Vehicle" },
    "nettoyage-interieur-auto": { name: "Interior cleaning", unit_label: "Vehicle" },
    "nettoyage-complet-auto": { name: "Full detailing", unit_label: "Vehicle" },
    "nettoyage-sieges-auto": { name: "Seat cleaning", unit_label: "Seat" },
    "polissage-phares": { name: "Headlight polishing", unit_label: "Pair" },
    "changement-roues-jantes": { name: "Wheel swap (tires on rims)", unit_label: "4 wheels" },
    "remplacement-essuie-glaces": { name: "Wiper blade replacement", unit_label: "Pair, labour" },
    "restauration-plastiques-interieurs": { name: "Interior trim restoration", unit_label: "Vehicle" },
    // Entretien de pelouse et jardin
    "tonte-pelouse-200": { name: "Lawn mowing up to 200 m²", unit_label: "Visit" },
    "tonte-pelouse-200-500": { name: "Lawn mowing 200 to 500 m²", unit_label: "Visit" },
    "taille-haies": { name: "Hedge trimming", unit_label: "Linear metre" },
    "ramassage-feuilles": { name: "Leaf raking", unit_label: "Lot up to 200 m²" },
    desherbage: { name: "Weeding", unit_label: "10 m²" },
    "arrosage-jardin": { name: "Garden watering", unit_label: "Visit" },
    "plantation-fleurs": { name: "Flower planting", unit_label: "Planter" },
    // Montage de meubles
    "montage-chaise": { name: "Chair assembly", unit_label: "Item" },
    "montage-table": { name: "Table assembly", unit_label: "Item" },
    "montage-bureau": { name: "Desk assembly", unit_label: "Item" },
    "montage-lit": { name: "Bed assembly", unit_label: "Item" },
    "montage-commode": { name: "Dresser assembly", unit_label: "Item" },
    "montage-armoire-standard": { name: "Standard wardrobe assembly", unit_label: "Item" },
    // Petites réparations domestiques
    "remplacement-poignee-porte": { name: "Door handle replacement", unit_label: "Item" },
    "remplacement-moustiquaire": { name: "Window screen replacement", unit_label: "Item" },
    "reparation-petit-trou-mur": { name: "Small wall hole repair", unit_label: "Item" },
    "remplacement-silicone-baignoire": { name: "Bathtub caulking replacement", unit_label: "Bathtub" },
    "remplacement-siege-toilette": { name: "Toilet seat replacement", unit_label: "Item" },
    "lubrification-portes": { name: "Door lubrication", unit_label: "Door" },
    "installation-coupe-froid": { name: "Weatherstripping installation", unit_label: "Door" },
    "reglage-porte-armoire": { name: "Cabinet door adjustment", unit_label: "Door" },
    "peinture-porte-standard": { name: "Standard door painting", unit_label: "Item" },
    // Soins des animaux
    "promenade-chien": { name: "Dog walking", unit_label: "30 minutes" },
    "visite-domicile-animal": { name: "In-home pet visit", unit_label: "30 minutes" },
    // Aide à domicile
    "courses-alimentaires": { name: "Grocery shopping", unit_label: "Standard errand" },
    "repassage-vetements": { name: "Clothes ironing", unit_label: "Standard basket" },
    "organisation-placard": { name: "Closet organizing", unit_label: "Standard closet" },
    "arrosage-plantes-absence": { name: "Plant watering while you're away", unit_label: "Visit" },
    "surveillance-residence": { name: "Home watch visit", unit_label: "Visit" },
    "montage-decorations-fete": { name: "Party decoration setup", unit_label: "Standard kit" },
    // Installations murales
    "installation-support-tv": { name: "TV wall mount installation", unit_label: "Item" },
    "installation-rideaux": { name: "Curtain installation", unit_label: "Window" },
    "installation-stores": { name: "Blind installation", unit_label: "Window" },
    "installation-etagere": { name: "Shelf installation", unit_label: "Item" },
    "accrochage-tableau": { name: "Picture hanging", unit_label: "Item" },
    // Livraison locale
    "livraison-petit-colis": { name: "Local small parcel delivery", unit_label: "Up to 10 km" },
    "livraison-meuble-standard": { name: "Standard furniture delivery", unit_label: "Up to 10 km" },
    "recuperation-achat-marketplace": { name: "Marketplace purchase pickup", unit_label: "Up to 10 km" },
    // Nettoyage extérieur
    "nettoyage-terrasse": { name: "Deck cleaning", unit_label: "m²" },
    "nettoyage-gouttieres": { name: "Reachable gutter cleaning", unit_label: "Linear metre" },
    "lavage-pression-entree": { name: "Driveway pressure washing", unit_label: "Up to 30 m²" },
    // Montage d'équipements extérieurs
    "montage-barbecue": { name: "Barbecue assembly", unit_label: "Item" },
    "montage-trampoline": { name: "Trampoline assembly", unit_label: "Item" },
  },

  zones: {
    zon_seed_canada: { marketing_blurb: "Nationwide coverage, with our core activity in Quebec." },
    zon_seed_montreal: { marketing_blurb: "Home emergencies, recurring upkeep and neighbourhood specialists with fast replies." },
    zon_seed_quebec: { marketing_blurb: "Local professionals organized by city and area." },
    zon_seed_laval: { marketing_blurb: "Family homes, condos and recurring services with verified providers." },
    zon_seed_longueuil: { marketing_blurb: "Nearby local services for upkeep, painting and quick jobs." },
    zon_seed_quebeccity: { marketing_blurb: "Planned projects and interior work with more predictable timelines." },
  },

  plans: {
    free: { name: "Free" },
    gratuit: { name: "Free" },
    pro: { name: "Pro" },
    elite: { name: "Elite" },
  },
};
