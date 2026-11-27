/**
 * Places a free-text address on the map without sending it anywhere: the
 * address is matched against built-in Sri Lankan towns and, failing that,
 * countries. Precision is town level, which is what sales planning needs.
 */

// [name, lat, lng, ...extra spellings]. Coordinates are town centres.
const TOWNS = [
  ["Colombo", 6.9271, 79.8612, "colombo 1", "colombo 2", "colombo 3", "colombo 4", "colombo 5", "colombo 6", "colombo 7", "colombo 8", "colombo 9", "colombo 10", "colombo 11", "colombo 12", "colombo 13", "colombo 14", "colombo 15", "colombo 01", "colombo 02", "colombo 03", "colombo 04", "colombo 05", "colombo 06", "colombo 07", "colombo 08", "colombo 09", "bambalapitiya", "kollupitiya", "wellawatte", "wellawatta", "borella", "dematagoda", "kotahena", "maradana", "pettah", "cinnamon gardens", "havelock town", "kirulapone", "narahenpita", "grandpass", "mattakkuliya", "modara", "slave island"],
  ["Dehiwala", 6.8511, 79.8659],
  ["Mount Lavinia", 6.839, 79.8653, "mt lavinia"],
  ["Ratmalana", 6.82, 79.88],
  ["Nugegoda", 6.8649, 79.8997],
  ["Boralesgamuwa", 6.841, 79.901],
  ["Maharagama", 6.848, 79.9265],
  ["Kotte", 6.8868, 79.9187, "sri jayawardenepura kotte", "sri jayewardenepura kotte", "pita kotte", "ethul kotte"],
  ["Thalawathugoda", 6.874, 79.939],
  ["Battaramulla", 6.899, 79.918],
  ["Rajagiriya", 6.908, 79.897],
  ["Kolonnawa", 6.933, 79.888],
  ["Wellampitiya", 6.939, 79.896],
  ["Malabe", 6.9061, 79.9696],
  ["Athurugiriya", 6.879, 79.989],
  ["Kaduwela", 6.9356, 79.9844],
  ["Pannipitiya", 6.846, 79.948],
  ["Kottawa", 6.841, 79.965],
  ["Homagama", 6.8441, 80.0024],
  ["Piliyandala", 6.8018, 79.9227],
  ["Kesbewa", 6.7953, 79.94],
  ["Moratuwa", 6.773, 79.8816],
  ["Panadura", 6.7132, 79.9026],
  ["Horana", 6.7159, 80.0626],
  ["Kalutara", 6.5854, 79.9607],
  ["Beruwala", 6.4788, 79.9828],
  ["Avissawella", 6.9533, 80.21],
  ["Wattala", 6.989, 79.892],
  ["Kelaniya", 6.9553, 79.922],
  ["Kiribathgoda", 6.98, 79.929],
  ["Kadawatha", 7.001, 79.953],
  ["Ragama", 7.028, 79.918],
  ["Ja-Ela", 7.0744, 79.8919, "ja ela", "jaela"],
  ["Katunayake", 7.17, 79.884],
  ["Negombo", 7.2083, 79.8358],
  ["Gampaha", 7.0917, 79.9997],
  ["Delgoda", 6.987, 80.014],
  ["Minuwangoda", 7.1663, 79.9533],
  ["Veyangoda", 7.155, 80.096],
  ["Nittambuwa", 7.144, 80.096],
  ["Divulapitiya", 7.224, 80.015],
  ["Kandy", 7.2906, 80.6337, "mahanuwara"],
  ["Peradeniya", 7.269, 80.594],
  ["Katugastota", 7.317, 80.621],
  ["Gampola", 7.164, 80.577],
  ["Nawalapitiya", 7.055, 80.534],
  ["Matale", 7.4675, 80.6234],
  ["Dambulla", 7.86, 80.6517],
  ["Sigiriya", 7.957, 80.76],
  ["Nuwara Eliya", 6.9497, 80.7891, "nuwaraeliya"],
  ["Hatton", 6.8916, 80.5955],
  ["Badulla", 6.9934, 81.055],
  ["Bandarawela", 6.829, 80.99],
  ["Ella", 6.8667, 81.0466],
  ["Haputale", 6.768, 80.958],
  ["Welimada", 6.904, 80.913],
  ["Monaragala", 6.8728, 81.3507, "moneragala"],
  ["Wellawaya", 6.737, 81.102],
  ["Ratnapura", 6.6828, 80.3992],
  ["Balangoda", 6.655, 80.699],
  ["Embilipitiya", 6.343, 80.849],
  ["Kegalle", 7.2513, 80.3464, "kegalla"],
  ["Mawanella", 7.253, 80.444],
  ["Galle", 6.0535, 80.221],
  ["Hikkaduwa", 6.1395, 80.1063],
  ["Ambalangoda", 6.235, 80.054],
  ["Elpitiya", 6.292, 80.165],
  ["Unawatuna", 6.01, 80.249],
  ["Matara", 5.9549, 80.555],
  ["Weligama", 5.975, 80.429],
  ["Mirissa", 5.9483, 80.4716],
  ["Akuressa", 6.095, 80.476],
  ["Hambantota", 6.1241, 81.1185],
  ["Tangalle", 6.024, 80.794, "tangalla"],
  ["Tissamaharama", 6.279, 81.287],
  ["Ambalantota", 6.118, 81.025],
  ["Kurunegala", 7.4863, 80.3623],
  ["Kuliyapitiya", 7.469, 80.04],
  ["Puttalam", 8.0362, 79.8283],
  ["Chilaw", 7.5758, 79.7953],
  ["Wennappuwa", 7.349, 79.85],
  ["Anuradhapura", 8.3114, 80.4037],
  ["Polonnaruwa", 7.9403, 81.0188],
  ["Trincomalee", 8.5874, 81.2152],
  ["Batticaloa", 7.731, 81.6747],
  ["Kalmunai", 7.409, 81.835],
  ["Ampara", 7.2975, 81.682],
  ["Jaffna", 9.6615, 80.0255],
  ["Point Pedro", 9.8167, 80.2333],
  ["Kilinochchi", 9.3803, 80.377],
  ["Mannar", 8.981, 79.9044],
  ["Vavuniya", 8.7514, 80.4971],
  ["Mullaitivu", 9.2671, 80.8142],
];

// [name, lat, lng, ...extra spellings]. Coordinates are capitals / centres.
const COUNTRIES = [
  ["United States", 38.9, -77.04, "usa", "u s a", "united states of america", "us"],
  ["United Kingdom", 51.51, -0.13, "uk", "u k", "england", "scotland", "wales", "great britain", "britain"],
  ["Canada", 45.42, -75.7],
  ["Australia", -35.28, 149.13],
  ["New Zealand", -41.29, 174.78],
  ["Germany", 52.52, 13.4, "deutschland"],
  ["France", 48.86, 2.35],
  ["Netherlands", 52.37, 4.9, "holland", "the netherlands"],
  ["Belgium", 50.85, 4.35],
  ["Switzerland", 46.95, 7.45],
  ["Italy", 41.9, 12.5],
  ["Spain", 40.42, -3.7],
  ["Portugal", 38.72, -9.14],
  ["Sweden", 59.33, 18.07],
  ["Norway", 59.91, 10.75],
  ["Denmark", 55.68, 12.57],
  ["Finland", 60.17, 24.94],
  ["Poland", 52.23, 21.01],
  ["Austria", 48.21, 16.37],
  ["Ireland", 53.35, -6.26],
  ["Russia", 55.76, 37.62, "russian federation"],
  ["United Arab Emirates", 24.45, 54.38, "uae", "u a e", "dubai", "abu dhabi", "sharjah"],
  ["Saudi Arabia", 24.71, 46.68, "ksa"],
  ["Qatar", 25.29, 51.53, "doha"],
  ["Kuwait", 29.38, 47.99],
  ["Oman", 23.59, 58.41, "muscat"],
  ["Bahrain", 26.23, 50.59],
  ["India", 28.61, 77.21],
  ["Maldives", 4.18, 73.51],
  ["Pakistan", 33.68, 73.05],
  ["Bangladesh", 23.81, 90.41],
  ["Singapore", 1.35, 103.82],
  ["Malaysia", 3.14, 101.69, "kuala lumpur"],
  ["Thailand", 13.76, 100.5],
  ["China", 39.9, 116.4, "prc"],
  ["Hong Kong", 22.32, 114.17],
  ["Japan", 35.68, 139.69],
  ["South Korea", 37.57, 126.98, "korea", "republic of korea"],
  ["Mexico", 19.43, -99.13],
  ["Brazil", -15.79, -47.88],
  ["South Africa", -25.75, 28.19],
  ["Turkey", 39.93, 32.86, "turkiye"],
  ["Israel", 31.77, 35.21],
  ["Egypt", 30.04, 31.24],
];

// A town name followed by one of these is a street ("Galle Road"), not the town.
const STREET_WORDS = new Set([
  "road", "rd", "street", "st", "mawatha", "mw", "lane", "ln", "avenue", "ave",
  "place", "pl", "drive", "dr", "terrace", "gardens", "garden", "highway",
]);

const normalize = (text) =>
  ` ${String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;

const buildIndex = (rows, kind) =>
  rows
    .flatMap(([name, lat, lng, ...aliases]) =>
      [name, ...aliases].map((alias) => ({
        needle: normalize(alias),
        place: { key: `${kind}:${name}`, name, lat, lng, kind },
      })),
    )
    // Longer spellings first so "mount lavinia" beats "lavinia", "colombo 03" beats "colombo".
    .sort((a, b) => b.needle.length - a.needle.length);

const TOWN_INDEX = buildIndex(TOWNS, "town");
const COUNTRY_INDEX = buildIndex(COUNTRIES, "country");
const SRI_LANKA = normalize("sri lanka");

/** The place mentioned last in the address (towns usually come at the end). */
const lastMatch = (text, index) => {
  let best = null;
  for (const { needle, place } of index) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at === -1) break;
      from = at + 1;
      const nextWord = text.slice(at + needle.length).split(" ")[0];
      if (STREET_WORDS.has(nextWord)) continue;
      const end = at + needle.length;
      if (!best || end > best.end) best = { place, end };
    }
  }
  return best?.place || null;
};

/**
 * Locates an address. Sri Lankan addresses resolve to a town; foreign ones to
 * a country. `preferCountry` suits export invoices, where the country matters
 * more than a town name that happens to appear in the address.
 */
const locate = (address, { preferCountry = false } = {}) => {
  const text = normalize(address);
  if (text.trim() === "") return null;
  const town = lastMatch(text, TOWN_INDEX);
  const country = text.includes(SRI_LANKA) ? null : lastMatch(text, COUNTRY_INDEX);
  if (preferCountry) return country || town;
  return town || country;
};

module.exports = { locate, TOWNS, COUNTRIES };
