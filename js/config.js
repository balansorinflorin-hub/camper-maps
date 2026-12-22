// App configuration: data sources, region and POI categories.

export const REGION = {
  // Romania + Republic of Moldova, with a little margin.
  bounds: [[43.45, 20.1], [48.55, 30.3]],
  center: [45.9, 25.0],
  zoom: 7,
  countries: 'ro,md',
};

export const OVERPASS = [
  // Checked with real queries on 2026-12-22. Both allow use in apps, without a key.
  'https://ovp.dresel.systems/api/interpreter',
  'https://maps.vk.com/osm/tools/overpass/api/interpreter',
  // Reserves: did not answer correctly that day.
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];

export const VALHALLA = 'https://valhalla1.openstreetmap.de';
export const NOMINATIM = 'https://nominatim.openstreetmap.org';
export const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
export const OPEN_METEO_ELEV = 'https://api.open-meteo.com/v1/elevation';
export const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
export const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';

/** Base map on first start. Raise DEFAULT_BASE_REV to apply a new default once to existing users too. */
export const DEFAULT_BASE = 'Satelit cu drumuri și nume';
export const DEFAULT_BASE_REV = 1;

// Outside towns Esri has no imagery at zoom 19 ("Map data not yet available"), so 18 is enlarged there.
// On dense phone screens ask for one zoom level more, drawn at half size: sharp instead of blurred.
const sharp = (globalThis.devicePixelRatio || 1) >= 2 && !globalThis.navigator?.connection?.saveData;
const IMAGERY = {
  maxZoom: 19, attribution: 'Imagini &copy; Esri, Maxar, Earthstar Geographics',
  ...(sharp ? { tileSize: 128, zoomOffset: 1, maxNativeZoom: 17 } : { maxNativeZoom: 18 }),
};

export const BASE_LAYERS = {
  'Hartă rutieră': {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    opts: { maxZoom: 19, attribution: '&copy; OpenStreetMap' },
  },
  'Relief / munte': {
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    opts: { maxZoom: 17, subdomains: 'abc', attribution: '&copy; OpenStreetMap, SRTM | OpenTopoMap (CC-BY-SA)' },
  },
  Satelit: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    opts: IMAGERY,
  },
  'Satelit cu drumuri și nume': {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    opts: IMAGERY,
    // Transparent label layers drawn on top of the imagery.
    overlays: [
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    ],
  },
};

export const HIKING_OVERLAY = {
  url: 'https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png',
  // Above any base map, also one chosen later.
  opts: { maxZoom: 18, opacity: 0.8, zIndex: 5, attribution: 'Trasee &copy; waymarkedtrails.org' },
};

/**
 * POI categories. Order matters: a feature is assigned to the first matching category.
 * `q` = Overpass selectors (without trailing ;), `match` = client-side test on OSM tags.
 */
export const CATEGORIES = [
  {
    id: 'dump', label: 'Deversare WC / ape gri', icon: '🚽', color: '#7b3fa0', on: true,
    q: ['nwr[amenity=sanitary_dump_station]', 'nwr[sanitary_dump_station=yes]', 'nwr[amenity=waste_disposal][waste~"chemical_toilet"]'],
    match: (t) => t.amenity === 'sanitary_dump_station' || t.sanitary_dump_station === 'yes' || /chemical_toilet/.test(t.waste || ''),
  },
  {
    id: 'water', label: 'Apă potabilă', icon: '💧', color: '#1170c9', on: true,
    q: [
      'nwr[amenity=drinking_water]', 'nwr[amenity=water_point]', 'nwr[man_made=water_tap][drinking_water!=no]',
      'nwr[natural=spring][drinking_water=yes]', 'nwr[man_made=water_well][drinking_water=yes]', 'nwr[water_point=yes]',
    ],
    match: (t) =>
      t.amenity === 'drinking_water' || t.amenity === 'water_point' || t.water_point === 'yes' ||
      (t.man_made === 'water_tap' && t.drinking_water !== 'no') ||
      ((t.natural === 'spring' || t.man_made === 'water_well') && t.drinking_water === 'yes'),
  },
  {
    id: 'camper_area', label: 'Aree autorulote', icon: '🚐', color: '#0b8a6b', on: true,
    q: ['nwr[tourism=caravan_site]'],
    match: (t) => t.tourism === 'caravan_site',
  },
  {
    id: 'campsite', label: 'Campinguri', icon: '⛺', color: '#2e7d32', on: true,
    q: ['nwr[tourism=camp_site]'],
    match: (t) => t.tourism === 'camp_site',
  },
  {
    id: 'parking_free', label: 'Parcări gratuite', icon: '🅿️', color: '#1f5fa8', on: true,
    q: ['nwr[amenity=parking][fee=no]', 'nwr[amenity=parking][motorhome~"yes|designated"]'],
    match: (t) => t.amenity === 'parking' && (t.fee === 'no' || (/yes|designated/.test(t.motorhome || '') && t.fee !== 'yes')),
  },
  {
    id: 'lpg', label: 'GPL (autogas)', icon: '🔥', color: '#d1501b', on: true,
    q: ['nwr[amenity=fuel]["fuel:lpg"=yes]'],
    match: (t) => t.amenity === 'fuel' && t['fuel:lpg'] === 'yes',
  },
  {
    id: 'fuel', label: 'Benzinării', icon: '⛽', color: '#c62828', on: true,
    q: ['nwr[amenity=fuel]'],
    match: (t) => t.amenity === 'fuel',
  },
  {
    id: 'ev', label: 'Încărcare electrică', icon: '🔌', color: '#00838f', on: false,
    q: ['nwr[amenity=charging_station]'],
    match: (t) => t.amenity === 'charging_station',
  },
  {
    id: 'shower', label: 'Dușuri', icon: '🚿', color: '#0277bd', on: false,
    q: ['nwr[amenity=shower]'],
    match: (t) => t.amenity === 'shower',
  },
  {
    id: 'toilets', label: 'Toalete publice', icon: '🚻', color: '#5d4037', on: false,
    q: ['nwr[amenity=toilets]'],
    match: (t) => t.amenity === 'toilets',
  },
  {
    id: 'shop', label: 'Magazine alimentare', icon: '🛒', color: '#ef6c00', on: false,
    q: ['nwr[shop~"^(supermarket|convenience)$"]'],
    match: (t) => t.shop === 'supermarket' || t.shop === 'convenience',
  },
  {
    id: 'laundry', label: 'Spălătorii haine', icon: '🧺', color: '#6a1b9a', on: false,
    q: ['nwr[shop=laundry]'],
    match: (t) => t.shop === 'laundry',
  },
  {
    id: 'repair', label: 'Service / vulcanizare', icon: '🔧', color: '#455a64', on: false,
    q: ['nwr[shop~"^(car_repair|tyres)$"]'],
    match: (t) => t.shop === 'car_repair' || t.shop === 'tyres',
  },
  {
    id: 'hut', label: 'Cabane / refugii', icon: '🛖', color: '#795548', on: false,
    q: ['nwr[tourism~"^(alpine_hut|wilderness_hut)$"]', 'nwr[amenity=shelter][shelter_type!=public_transport]'],
    match: (t) => t.tourism === 'alpine_hut' || t.tourism === 'wilderness_hut' || (t.amenity === 'shelter' && t.shelter_type !== 'public_transport'),
  },
  {
    id: 'viewpoint', label: 'Puncte de belvedere', icon: '🏞️', color: '#558b2f', on: false,
    q: ['nwr[tourism=viewpoint]', 'nwr[tourism=picnic_site]'],
    match: (t) => t.tourism === 'viewpoint' || t.tourism === 'picnic_site',
  },
];

export const CAT_BY_ID = Object.fromEntries(CATEGORIES.map((c) => [c.id, c]));

export function categorize(tags) {
  for (const c of CATEGORIES) if (c.match(tags)) return c.id;
  return null;
}

/** Vehicle presets (meters / tonnes). */
/** Raise when Sorin's vehicle below changes: it then replaces the saved one exactly once. */
export const VEHICLE_REV = 1;
export const DEFAULT_VEHICLE = 'mine';
export const VEHICLE_PRESETS = {
  // Height, length and weight as given by the owner; the width is the usual one for this class.
  // speed = the highest speed it is driven at (the owner: 80-90 km/h, motorways included).
  mine: { label: 'Camperul meu', height: 3.0, width: 2.35, length: 6.5, weight: 3.5, speed: 85 },
  car_rtt: { label: 'Mașină cu cort pe plafon', height: 2.1, width: 1.9, length: 4.7, weight: 2.2, speed: 130 },
  microcamper: { label: 'Microcamper / van', height: 2.4, width: 2.0, length: 5.4, weight: 3.0, speed: 110 },
  campervan: { label: 'Autorulotă ≤ 3,5 t', height: 3.0, width: 2.35, length: 7.0, weight: 3.5, speed: 85 },
  motorhome: { label: 'Autorulotă > 3,5 t', height: 3.3, width: 2.4, length: 8.5, weight: 5.0, speed: 85 },
};

/** Human labels for interesting OSM tags in POI details. */
export const TAG_LABELS = {
  opening_hours: 'Program',
  fee: 'Taxă',
  charge: 'Cost',
  drinking_water: 'Apă potabilă',
  water_point: 'Punct apă',
  sanitary_dump_station: 'Deversare',
  'sanitary_dump_station:grey_water': 'Ape gri',
  'sanitary_dump_station:chemical_toilet': 'Casetă WC',
  waste: 'Deșeuri acceptate',
  power_supply: 'Curent electric',
  toilets: 'Toalete',
  shower: 'Duș',
  showers: 'Dușuri',
  internet_access: 'Internet',
  capacity: 'Locuri',
  'capacity:caravans': 'Locuri rulote',
  'capacity:motorhome': 'Locuri autorulote',
  maxstay: 'Ședere maximă',
  motorhome: 'Autorulote',
  caravans: 'Rulote',
  tents: 'Corturi',
  dog: 'Câini',
  access: 'Acces',
  surface: 'Suprafață',
  operator: 'Operator',
  brand: 'Brand',
  'fuel:lpg': 'GPL',
  'fuel:diesel': 'Motorină',
  'fuel:octane_95': 'Benzină 95',
  'fuel:adblue': 'AdBlue',
  socket: 'Prize',
  ele: 'Altitudine (m)',
  phone: 'Telefon',
  'contact:phone': 'Telefon',
  email: 'Email',
  'contact:email': 'Email',
  website: 'Site',
  'contact:website': 'Site',
  description: 'Descriere',
  note: 'Notă',
  check_date: 'Verificat la',
  survey_date: 'Verificat la',
};

export const VALUE_LABELS = { yes: 'da', no: 'nu', customers: 'doar clienți', private: 'privat', permissive: 'permis', designated: 'da (dedicat)', limited: 'limitat', leashed: 'în lesă', unknown: 'necunoscut' };
