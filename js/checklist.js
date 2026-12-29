/*
 * Checklist data and persistence helpers.
 *
 * This module owns the shape of a checklist item, the starter checklist,
 * status labels, and the browser-storage key. Keep changes to the saved item
 * format here so importing, loading, and cloud updates use the same rules.
 */

const PREVIEW_MODE = location.hostname.endsWith(".vercel.app");

export const STORAGE_KEY = PREVIEW_MODE
  ? "apartmentMoveMaster.preview.v5"
  : "apartmentMoveMaster.v5";

export const LEGACY_STORAGE_KEYS = PREVIEW_MODE
  ? []
  : [
      "apartmentMoveMaster.v4",
      "apartmentMoveMaster.v3",
      "apartmentMoveMaster.v2"
    ];

export const STATUSES = [
  "Done / arranged",
  "Packed",
  "Have it / bringing",
  "Household has it / provided",
  "Confirm with household",
  "Roommate has it / provided",
  "In progress",
  "Need to buy",
  "Need to prepare",
  "Need to confirm",
  "Confirm with roommate",
  "Need to check apartment",
  "Need to check",
  "Need to decide",
  "Not bringing",
  "Optional"
];

// Starter tasks and their notes. The final value marks assistant suggestions.
/**
 * General-purpose starter checklist for a typical North American household move.
 *
 * This list is deliberately independent of any individual account, belongings,
 * household composition, location, or previous conversation. Starter statuses
 * are blank so each person can assess their own situation.
 *
 * Row format: [name, category, status, priority, quantity, notes, suggested].
 */
export const SEED_ITEMS = [
  ["Bed and mattress", "Bedroom", "", "Essential", "As needed", "Confirm size, condition, and whether a frame or foundation is also needed.", 0],
  ["Bed frame or mattress foundation", "Bedroom", "", "Useful", "1", "Check whether the mattress can be used with the existing frame or foundation.", 0],
  ["Mattress protector", "Bedroom", "", "Useful", "1", "A washable protector helps keep the mattress clean.", 0],
  ["Sheets and pillowcases", "Bedroom", "", "Essential", "At least 1 set", "Check that the size matches the mattress.", 0],
  ["Pillows", "Bedroom", "", "Essential", "As needed", "", 0],
  ["Comforter, duvet or blankets", "Bedroom", "", "Essential", "As needed", "Consider the season and heating in the new home.", 0],
  ["Dresser or clothing storage", "Bedroom", "", "Useful", "As needed", "Check closet and built-in storage before buying additional furniture.", 0],
  ["Hangers", "Bedroom", "", "Useful", "As needed", "", 0],
  ["Bedside table and lamp", "Bedroom", "", "Useful", "As needed", "Check what furniture and lighting are already included.", 0],
  ["Window coverings", "Bedroom", "", "Useful", "As needed", "Inspect blinds, curtains, and privacy. Measure windows and confirm installation rules.", 0],
  ["Laundry hamper", "Bedroom / Laundry", "", "Useful", "1", "", 0],
  ["Bath towels", "Bathroom", "", "Essential", "At least 2 per person", "", 0],
  ["Hand towels and washcloths", "Bathroom", "", "Useful", "As needed", "", 0],
  ["Bath mat", "Bathroom", "", "Useful", "1", "Check whether the bathroom already has one.", 0],
  ["Shower curtain, liner and hooks", "Bathroom", "", "Essential", "If needed", "Only required if there is no shower door or existing curtain.", 0],
  ["Toiletries and personal care items", "Bathroom", "", "Essential", "As needed", "Include everyday items and regularly used personal care products.", 0],
  ["Toilet paper and hand soap", "Bathroom", "", "Essential", "Starter supply", "Have these available before the first night.", 0],
  ["Toilet brush and plunger", "Bathroom", "", "Useful", "1 each", "Check whether these are already supplied.", 0],
  ["Bathroom wastebasket", "Bathroom", "", "Useful", "1", "", 0],
  ["Shower caddy or bathroom organizer", "Bathroom", "", "Optional", "As needed", "Useful when the shower or vanity has limited storage.", 0],
  ["Hair dryer and grooming tools", "Bathroom", "", "Personal", "As needed", "", 0],
  ["First-aid kit and basic medications", "Bathroom / Safety", "", "Useful", "1 kit", "Include commonly used supplies and check expiration dates.", 0],
  ["Dinner plates, bowls and serving dishes", "Kitchen", "", "Essential", "As needed", "Coordinate with household members to avoid duplicate purchases.", 0],
  ["Drinking glasses, mugs and water bottles", "Kitchen", "", "Essential", "As needed", "", 0],
  ["Cutlery", "Kitchen", "", "Essential", "Set for household", "", 0],
  ["Cooking pots and pans", "Kitchen", "", "Essential", "Basic set", "A saucepan and frying pan cover many everyday meals.", 0],
  ["Cooking utensils", "Kitchen", "", "Useful", "Basic set", "Include a spatula, cooking spoon, tongs, whisk, and ladle as needed.", 0],
  ["Kitchen knives and knife storage", "Kitchen", "", "Essential", "Basic set", "A chef's knife and paring knife are a useful starting point.", 0],
  ["Cutting boards", "Kitchen", "", "Essential", "1–2", "Consider separate boards for raw meat and ready-to-eat foods.", 0],
  ["Can opener, peeler and kitchen scissors", "Kitchen", "", "Useful", "1 each", "", 0],
  ["Colander or strainer", "Kitchen", "", "Useful", "1", "", 0],
  ["Measuring cups and spoons", "Kitchen", "", "Useful", "1 set", "", 0],
  ["Food storage containers and wraps", "Kitchen", "", "Useful", "Starter set", "Include containers for leftovers and packed lunches.", 0],
  ["Dish soap, sponges and dish towels", "Kitchen", "", "Essential", "Starter supply", "", 0],
  ["Dish drying rack", "Kitchen", "", "Useful", "If needed", "Check whether there is a dishwasher and enough counter space.", 0],
  ["Garbage and recycling bins", "Kitchen", "", "Essential", "As required", "Check local collection rules and whether bins are provided.", 0],
  ["Small appliances", "Kitchen", "", "Optional", "As needed", "Consider a kettle, toaster, microwave, coffee maker, or other regularly used appliances.", 0],
  ["Basic pantry and cooking ingredients", "Kitchen", "", "Essential", "Starter supply", "Plan a small grocery shop for the first few days.", 0],
  ["Reusable food and shopping bags", "Kitchen", "", "Useful", "A few", "", 0],
  ["Sofa or comfortable seating", "Living room", "", "Useful", "As needed", "Coordinate with household members and measure the room before purchasing.", 0],
  ["Coffee table or side tables", "Living room", "", "Optional", "As needed", "Only if useful for the room layout.", 0],
  ["Living room lighting", "Living room", "", "Useful", "As needed", "Check overhead lighting and existing lamps first.", 0],
  ["TV, media equipment and cables", "Living room / Electronics", "", "Optional", "As needed", "", 0],
  ["Rugs and floor protectors", "Living room", "", "Optional", "As needed", "Measure the space and consider floor type and furniture placement.", 0],
  ["Entryway mat, hooks or shoe storage", "Entryway", "", "Useful", "As needed", "Check available entryway space and building rules.", 0],
  ["Laundry basket", "Laundry", "", "Useful", "1–2", "Choose a size and style that is easy to carry to the washer and dryer.", 0],
  ["Laundry detergent and stain remover", "Laundry", "", "Essential", "Starter supply", "", 0],
  ["Drying rack and laundry supplies", "Laundry", "", "Optional", "As needed", "Useful for air-drying and delicate clothing.", 0],
  ["Vacuum cleaner", "Cleaning", "", "Essential", "1", "Check flooring, household needs, and whether a suitable vacuum is already available.", 0],
  ["Broom and dustpan", "Cleaning", "", "Useful", "1 set", "", 0],
  ["Mop and floor cleaner", "Cleaning", "", "Useful", "As needed", "Choose a cleaner suitable for the home's flooring.", 0],
  ["All-purpose cleaner and disinfectant", "Cleaning", "", "Essential", "Starter supply", "Follow product labels and avoid mixing cleaning chemicals.", 0],
  ["Microfibre cloths, sponges and scrub brushes", "Cleaning", "", "Useful", "Starter set", "", 0],
  ["Rubber gloves and cleaning tools", "Cleaning", "", "Useful", "As needed", "", 0],
  ["Garbage bags and recycling supplies", "Cleaning", "", "Essential", "Starter supply", "Check local recycling and waste-sorting requirements.", 0],
  ["Paper towels, tissues and toilet cleaning supplies", "Cleaning", "", "Useful", "Starter supply", "", 0],
  ["Moving boxes or reusable totes", "Moving supplies", "", "Essential", "As needed", "Estimate the number of boxes after sorting belongings. Reuse or borrow where practical.", 0],
  ["Packing tape and marker", "Moving supplies", "", "Essential", "1–2 rolls and 1 marker", "", 0],
  ["Bubble wrap, packing paper or protective padding", "Moving supplies", "", "Useful", "As needed", "Protect fragile items and fill empty space in boxes.", 0],
  ["Mattress and furniture protection", "Moving supplies", "", "Useful", "As needed", "Use suitable bags, blankets, or covers to protect items during transport.", 0],
  ["Labels for boxes and room destinations", "Moving supplies", "", "Useful", "As needed", "Label boxes by room and note fragile contents.", 0],
  ["Moving vehicle, movers or helpers", "Moving supplies", "", "Essential", "As needed", "Arrange help in advance and confirm the schedule.", 0],
  ["Dolly, hand truck or moving straps", "Moving supplies", "", "Optional", "As needed", "Borrow or rent if possible; use safe lifting practices.", 0],
  ["Work gloves and utility knife", "Moving supplies", "", "Useful", "As needed", "Keep the utility knife safely stored.", 0],
  ["First-night essentials bag", "Moving day", "", "Essential", "1 bag", "Pack clothes, toiletries, medications, chargers, towel, bedding, water, snacks, and basic cleaning supplies.", 0],
  ["Keep daily-use items and chargers accessible", "Moving day", "", "Useful", "1 small bag", "Set aside items that should not be buried in moving boxes.", 0],
  ["Basic toolkit", "Tools and maintenance", "", "Useful", "1 set", "A screwdriver set, hammer, pliers, tape measure, and adjustable wrench are a practical start.", 0],
  ["Batteries, flashlight and spare bulbs", "Tools and maintenance", "", "Useful", "As needed", "", 0],
  ["Extension cords and surge protectors", "Electronics", "", "Useful", "As needed", "Use appropriately rated products and avoid overloading outlets.", 0],
  ["Smoke and carbon monoxide alarm check", "Safety", "", "Essential", "At move-in", "Confirm alarms are installed and working; report missing or faulty equipment.", 0],
  ["Fire extinguisher and fire escape information", "Safety", "", "Useful", "As appropriate", "Check building provisions and know the exit routes.", 0],
  ["Emergency contacts and building instructions", "Safety / Admin", "", "Essential", "1 copy", "Record emergency maintenance, property management, and local emergency information.", 0],
  ["Lease, identification and important documents", "Administration", "", "Essential", "1 folder", "Keep copies of the lease, identification, insurance, and move-in instructions accessible.", 0],
  ["Keys, access cards, fobs and mailbox keys", "Administration", "", "Essential", "As issued", "Confirm which keys and access devices are provided and how replacements are handled.", 0],
  ["Move-in inspection and condition photos", "Administration", "", "Essential", "At move-in", "Document existing damage, cleanliness, and appliance condition; keep a dated copy.", 0],
  ["Tenant or renters insurance", "Administration", "", "Essential", "Before move-in", "Check lease requirements, coverage, deductibles, and effective dates.", 0],
  ["Rent, deposits and payment details", "Administration", "", "Essential", "Before move-in", "Confirm amounts, due dates, accepted payment methods, and receipts.", 0],
  ["Address changes and mail forwarding", "Administration", "", "Useful", "As needed", "Update banks, employers, government services, subscriptions, and other important accounts.", 0],
  ["Internet service and Wi-Fi setup", "Utilities and services", "", "Useful", "As needed", "Confirm provider availability, activation date, equipment, and account responsibility.", 0],
  ["Electricity, gas, water and other utilities", "Utilities and services", "", "Essential", "As applicable", "Confirm which utilities are included, which need accounts, and service start dates.", 0],
  ["Parking, loading area and elevator booking", "Administration", "", "Useful", "Before move-in", "Check building move-in rules, loading access, elevator reservations, and permitted hours.", 0],
  ["Appliances, heating, cooling and plumbing check", "Property inspection", "", "Essential", "At move-in", "Test included appliances and locate thermostat, electrical panel, and water shut-off information where accessible.", 0],
  ["Window, door and lock check", "Property inspection", "", "Essential", "At move-in", "Check locks, windows, screens, and entry instructions; report concerns to property management.", 0],
  ["Laundry facilities and building rules", "Property inspection", "", "Useful", "At move-in", "Confirm washer and dryer access, payment method, hours, and shared-facility rules.", 0],
  ["Garbage, recycling and compost instructions", "Property inspection", "", "Useful", "At move-in", "Find collection days, sorting requirements, and designated disposal areas.", 0],
  ["Measure rooms, doorways and large furniture", "Property inspection", "", "Useful", "Before moving", "Measure large items and the route through entrances, hallways, stairs, and elevators.", 0],
  ["Confirm household inventory and shared purchases", "Administration", "", "Useful", "Before buying", "Coordinate with other residents to identify what is already supplied and avoid duplicate purchases.", 0]
];

/** Broad planning estimates in CAD; these are editable placeholders, not quotes. */
const ESTIMATES = {
  "Mattress protector": 35,
  "Sheets and pillowcases": 45,
  "Pillows": 30,
  "Comforter, duvet or blankets": 70,
  "Bath towels": 35,
  "Shower curtain, liner and hooks": 25,
  "Toilet brush and plunger": 20,
  "First-aid kit and basic medications": 25,
  "Cooking pots and pans": 90,
  "Kitchen knives and knife storage": 45,
  "Cutting boards": 20,
  "Food storage containers and wraps": 25,
  "Dish soap, sponges and dish towels": 15,
  "Laundry basket": 20,
  "Laundry detergent and stain remover": 20,
  "Vacuum cleaner": 180,
  "Broom and dustpan": 20,
  "Mop and floor cleaner": 35,
  "All-purpose cleaner and disinfectant": 20,
  "Moving boxes or reusable totes": 50,
  "Packing tape and marker": 12,
  "Bubble wrap, packing paper or protective padding": 20,
  "Basic toolkit": 45,
  "Flashlight and spare batteries": 20,
  "Tenant or renters insurance": 25,
  "Internet service and Wi-Fi setup": 80
};

/** Safely read a checklist array from browser storage. */
export function safeLoad(storageKey) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || "null");

    if (Array.isArray(saved)) return saved;
    if (saved && Array.isArray(saved.items)) return saved.items;
  } catch (error) {
    // An invalid or inaccessible storage value should not prevent the app
    // from opening. The user can still restore a valid export backup.
  }

  return null;
}

/** Normalize imported, saved, or cloud-synced records to the current item shape. */
export function normalizeItem(item, index = 0) {
  return {
    id: String(item.id || `item-${Date.now()}-${index}`),
    name: String(item.name || "Untitled item"),
    cat: String(item.cat || "Other"),
    status: item.status === "" ? "" : (STATUSES.includes(item.status) ? item.status : "Need to check"),
    priority: ["Essential", "Useful", "Optional", "Personal"].includes(item.priority)
      ? item.priority
      : "Useful",
    qty: String(item.qty || ""),
    cost: item.cost === null || item.cost === undefined || item.cost === ""
      ? ""
      : Math.max(0, Number(item.cost) || 0),
    notes: String(item.notes || ""),
    suggested: Boolean(item.suggested)
  };
}

/** Create one checklist record from a starter row. */
function createStarterItem(row, index) {
  return {
    id: `seed-${index}`,
    name: row[0],
    cat: row[1],
    status: row[2],
    priority: row[3],
    qty: row[4],
    cost: ESTIMATES[row[0]] ?? "",
    notes: row[5],
    suggested: Boolean(row[6])
  };
}

/**
 * Load the user's saved checklist, preserving existing entries and IDs.
 *
 * Missing starter tasks are appended to an older saved checklist. This allows
 * the starter list to improve over time without replacing the user's edits.
 */
/**
 * Load a checklist without mixing public starter content into saved data.
 *
 * A genuinely new browser receives the general starter list. Existing browser
 * data (including legacy storage keys) is normalized but never appended to,
 * reset, or replaced with the public starter list. Cloud accounts continue to
 * load their own saved document through app.js.
 */
export function loadChecklist() {
  let savedItems = safeLoad(STORAGE_KEY);

  // Recover older local versions for returning users without changing their data.
  if (!savedItems) {
    for (const legacyKey of LEGACY_STORAGE_KEYS) {
      savedItems = safeLoad(legacyKey);
      if (savedItems) break;
    }
  }

  // Only an empty/new browser receives the public starter checklist.
  if (!savedItems) {
    return SEED_ITEMS.map(createStarterItem);
  }

  // Preserve every existing item, ID, status, note, category, and cost.
  return savedItems.map(normalizeItem);
}
