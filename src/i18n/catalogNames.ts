/**
 * Dutch and French names of the catalogue categories and services, which are
 * stored in English. The web app shows these names (its messages under
 * `nav.catalogNames`), so a search in the visitor's language has to know them.
 * Keep both in step when a translated service is added; a service that is
 * missing here is still found by its English name.
 */
export interface CatalogName {
  en: string;
  nl: string;
  fr: string;
  /** Other words for it: from the footer and service pages, and the name of the profession. */
  also?: { en?: string[]; nl?: string[]; fr?: string[] };
}

export const CATEGORY_NAMES: readonly CatalogName[] = [
  { en: "Small tasks", nl: "Kleine klussen", fr: "Petits travaux" },
  { en: "Interior", nl: "Interieur", fr: "Intérieur" },
  { en: "Exterior", nl: "Exterieur", fr: "Extérieur" },
  { en: "Outdoor work", nl: "Buitenwerk", fr: "Travaux extérieurs" },
  { en: "Renovation", nl: "Renovatie", fr: "Rénovation" },
  { en: "Inspections", nl: "Inspecties", fr: "Inspections" },
];

export const SERVICE_NAMES: readonly CatalogName[] = [
  { en: "Architect", nl: "Architect", fr: "Architecte" },
  { en: "Asbestos Removal", nl: "Asbestverwijdering", fr: "Désamiantage" },
  { en: "Basement Conversion", nl: "Kelderverbouwing", fr: "Aménagement de sous-sol" },
  { en: "Bathroom Installation", nl: "Badkamerinstallatie", fr: "Installation de salle de bain", also: { en: ["Bathroom Remodeling"], nl: ["Badkamerrenovatie"], fr: ["Rénovation de salle de bain"] } },
  { en: "Boiler Service", nl: "Ketelonderhoud", fr: "Entretien de chaudière" },
  { en: "Cleaning", nl: "Schoonmaak", fr: "Nettoyage", also: { en: ["Cleaner"], nl: ["Schoonmaker", "Poetshulp"], fr: ["Agent d'entretien"] } },
  { en: "Demolition", nl: "Afbraakwerken", fr: "Démolition", also: { nl: ["Sloopwerkzaamheden", "Sloper"], fr: ["Démolisseur"] } },
  { en: "Demolition Service", nl: "Afbraakwerken", fr: "Démolition", also: { nl: ["Sloopwerkzaamheden", "Sloper"], fr: ["Démolisseur"] } },
  { en: "Demolition Plan", nl: "Sloopplan", fr: "Plan de démolition" },
  { en: "Driveways & Garages", nl: "Opritten en garages", fr: "Allées et garages" },
  { en: "Drywall & Plaster", nl: "Gipskarton en pleisterwerk", fr: "Plaques de plâtre et enduits", also: { en: ["Plasterer"], nl: ["Stukadoor", "Pleisteraar"], fr: ["Plâtrier"] } },
  { en: "EV Charger", nl: "Laadpaal", fr: "Borne de recharge", also: { en: ["EV Charging Station"], nl: ["Laadstation"] } },
  { en: "Electrical Installation Condition Report", nl: "Keuring elektrische installatie", fr: "Contrôle de l'installation électrique" },
  { en: "Electrician", nl: "Elektricien", fr: "Électricien", also: { en: ["Electrical Work"], nl: ["Elektriciteitswerken"], fr: ["Travaux électriques", "Électricité"] } },
  { en: "Exterior Cleaning", nl: "Buitenreiniging", fr: "Nettoyage extérieur" },
  { en: "Façade Work", nl: "Gevelwerken", fr: "Travaux de façade" },
  { en: "Fencing & Gates", nl: "Omheiningen en poorten", fr: "Clôtures et portails" },
  { en: "Flooring", nl: "Vloeren", fr: "Revêtements de sol", also: { nl: ["Vloerder"], fr: ["Carreleur"] } },
  { en: "Full Renovation", nl: "Volledige renovatie", fr: "Rénovation complète" },
  { en: "Gas Safety Check", nl: "Gaskeuring", fr: "Contrôle de sécurité gaz" },
  { en: "Groundworks & Foundations", nl: "Grondwerken en funderingen", fr: "Terrassement et fondations" },
  { en: "HVAC", nl: "HVAC", fr: "CVC", also: { en: ["Heating", "Air conditioning"], nl: ["Verwarming", "Airco"], fr: ["Chauffagiste", "Chauffage", "Climatisation"] } },
  { en: "Handyman", nl: "Klusjesman", fr: "Homme à tout faire" },
  { en: "Home Survey", nl: "Woninginspectie: EPC & Asbest", fr: "Inspection du logement" },
  { en: "Insulation", nl: "Isolatie", fr: "Isolation", also: { nl: ["Isoleerder"], fr: ["Isolateur"] } },
  { en: "Interior Design", nl: "Interieurontwerp", fr: "Design d'intérieur", also: { en: ["Interior Designer"], nl: ["Interieurdesign", "Interieurarchitect"], fr: ["Architecture d'intérieur", "Architecte d'intérieur"] } },
  { en: "Kitchen Fitting", nl: "Keukenmontage", fr: "Montage de cuisine" },
  { en: "Kitchen Installation", nl: "Keukeninstallatie", fr: "Installation de cuisine", also: { en: ["Kitchen Remodeling"], nl: ["Keukenrenovatie"], fr: ["Rénovation de cuisine"] } },
  { en: "Landscaping", nl: "Tuinaanleg", fr: "Aménagement paysager", also: { en: ["Gardener"], nl: ["Tuinman", "Tuinier", "Hovenier"], fr: ["Jardinier", "Paysagiste"] } },
  { en: "Loft Conversion", nl: "Zolderverbouwing", fr: "Aménagement de combles" },
  { en: "Moving Services", nl: "Verhuisdiensten", fr: "Services de déménagement", also: { en: ["Mover"], nl: ["Verhuizer"], fr: ["Déménageur"] } },
  { en: "Oil Tank Inspection", nl: "Keuring stookolietank", fr: "Contrôle de citerne à mazout" },
  { en: "Organizer", nl: "Opruimcoach & Ordener", fr: "Organisation d'intérieur" },
  { en: "Painter & Wallpaperer", nl: "Schilder en behanger", fr: "Peintre-tapissier", also: { en: ["Painting"], nl: ["Schilderwerk"], fr: ["Peinture"] } },
  { en: "Pest Control", nl: "Ongediertebestrijding", fr: "Lutte antiparasitaire" },
  { en: "Plumbing", nl: "Loodgieter", fr: "Plomberie", also: { en: ["Plumber"], nl: ["Loodgieterij", "Loodgieterswerk"], fr: ["Plombier"] } },
  { en: "Pools & Spas", nl: "Zwembaden en spa's", fr: "Piscines et spas" },
  { en: "Roofing", nl: "Dakwerken", fr: "Toiture", also: { en: ["Roofer"], nl: ["Dakdekker", "Dakwerker"], fr: ["Couvreur"] } },
  { en: "Room & Office Refurbishment", nl: "Kamer- en kantoorrenovatie", fr: "Rénovation de pièces et de bureaux" },
  { en: "Skip Hire", nl: "Containerverhuur", fr: "Location de conteneurs" },
  { en: "Smart Home", nl: "Slimme Woning Domotica", fr: "Maison connectée" },
  { en: "Solar PV & Battery Storage", nl: "Zonnepanelen & Batterij", fr: "Panneaux solaires et batterie", also: { nl: ["Zonnepanelen en thuisbatterij"] } },
  { en: "Solar Panel & Battery", nl: "Zonnepanelen & Batterij", fr: "Panneaux solaires et batterie", also: { nl: ["Zonnepanelen en thuisbatterij"] } },
  { en: "Structural Works", nl: "Ruwbouw", fr: "Travaux de structure", also: { nl: ["Structurele werken"] } },
  { en: "Sun blinds", nl: "Zonwering", fr: "Stores solaires" },
  { en: "Window Cleaning", nl: "Ruitenwasser", fr: "Nettoyage de vitres", also: { en: ["Window Cleaner"], nl: ["Ramen wassen", "Glazenwasser", "Glazenwassen"], fr: ["Nettoyage des vitres", "Laveur de vitres"] } },
  { en: "Windows & Doors", nl: "Ramen en deuren", fr: "Fenêtres et portes" },
  { en: "Carpentry", nl: "Schrijnwerk", fr: "Menuiserie", also: { en: ["Carpenter", "Joiner"], nl: ["Schrijnwerker", "Timmerman"], fr: ["Menuisier", "Charpentier"] } },
  { en: "Septic system", nl: "Septische put", fr: "Fosse septique" },
];
