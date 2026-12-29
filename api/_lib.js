// Shared helpers for Kulinary Decisions API routes.
// Files starting with "_" are not exposed as routes by Vercel.

const SESSION_TTL = 60 * 60 * 24; // sessions expire after 24h
const GOOGLE_KEY = process.env.GOOGLE_PLACES_API_KEY || "";
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
const APP_PASSCODE = process.env.APP_PASSCODE || "";
const MOCK = !GOOGLE_KEY;

// ---------- storage: Upstash Redis (prod) or in-memory (local dev) ----------
const mem = globalThis.__kvMem || (globalThis.__kvMem = new Map());

async function redis(cmd) {
  if (!REDIS_URL) return memCmd(cmd);
  const r = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error("Redis: " + j.error);
  return j.result;
}

function memCmd([op, key, ...args]) {
  op = op.toUpperCase();
  if (op === "GET") return mem.get(key) ?? null;
  if (op === "SET") { mem.set(key, args[0]); return "OK"; }
  if (op === "EXPIRE") return 1;
  if (op === "EXISTS") return mem.has(key) ? 1 : 0;
  if (op === "HSET") {
    const h = mem.get(key) || {};
    for (let i = 0; i < args.length; i += 2) h[args[i]] = String(args[i + 1]);
    mem.set(key, h);
    return 1;
  }
  if (op === "HGETALL") {
    const h = mem.get(key) || {};
    return Object.entries(h).flat();
  }
  throw new Error("mem op not supported: " + op);
}

const kv = {
  async getJSON(k) { const v = await redis(["GET", k]); return v ? JSON.parse(v) : null; },
  async setJSON(k, v, ttl = SESSION_TTL) { await redis(["SET", k, JSON.stringify(v), "EX", String(ttl)]); },
  async hset(k, obj, ttl = SESSION_TTL) {
    await redis(["HSET", k, ...Object.entries(obj).flat().map(String)]);
    await redis(["EXPIRE", k, String(ttl)]);
  },
  async hgetall(k) {
    const arr = (await redis(["HGETALL", k])) || [];
    const o = {};
    for (let i = 0; i < arr.length; i += 2) o[arr[i]] = arr[i + 1];
    return o;
  },
};

// ---------- http helpers ----------
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString();
  return s ? JSON.parse(s) : {};
}

function query(req) {
  return Object.fromEntries(new URL(req.url, "http://x").searchParams);
}

const clean = (s, n = 40) => String(s ?? "").replace(/[<>]/g, "").trim().slice(0, n);
const isId = (s) => /^[a-z0-9]{6,32}$/i.test(String(s || ""));
const isCode = (s) => /^[A-Z]{4}$/.test(String(s || ""));

function newCode() {
  const L = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I/O to avoid confusion
  let c = "";
  for (let i = 0; i < 4; i++) c += L[Math.floor(Math.random() * L.length)];
  return c;
}

// ---------- Google Places (New) ----------
const CUISINES = {
  anything: { label: "", type: "restaurant" },
  american: { label: "American", type: "american_restaurant" },
  mexican: { label: "Mexican", type: "mexican_restaurant" },
  italian: { label: "Italian", type: "italian_restaurant" },
  pizza: { label: "Pizza", type: "pizza_restaurant" },
  indian: { label: "Indian", type: "indian_restaurant" },
  chinese: { label: "Chinese", type: "chinese_restaurant" },
  japanese: { label: "Japanese", type: "japanese_restaurant" },
  sushi: { label: "Sushi", type: "sushi_restaurant" },
  thai: { label: "Thai", type: "thai_restaurant" },
  vietnamese: { label: "Vietnamese", type: "vietnamese_restaurant" },
  korean: { label: "Korean", type: "korean_restaurant" },
  mediterranean: { label: "Mediterranean", type: "mediterranean_restaurant" },
  burgers: { label: "Burger", type: "hamburger_restaurant" },
  bbq: { label: "BBQ", type: "barbecue_restaurant" },
  seafood: { label: "Seafood", type: "seafood_restaurant" },
  steak: { label: "Steakhouse", type: "steak_house" },
  vegetarian: { label: "Vegetarian", type: "vegetarian_restaurant" },
};

const FIELD_MASK = [
  "places.id", "places.displayName", "places.primaryTypeDisplayName", "places.rating",
  "places.userRatingCount", "places.priceLevel", "places.formattedAddress", "places.location",
  "places.photos", "places.googleMapsUri", "places.currentOpeningHours.openNow",
  "places.reviews", // up to 5 per place; moves the search to Google's "Enterprise + Atmosphere" tier (1,000 free/month)
].join(",");

const PRICE = {
  PRICE_LEVEL_INEXPENSIVE: 1, PRICE_LEVEL_MODERATE: 2,
  PRICE_LEVEL_EXPENSIVE: 3, PRICE_LEVEL_VERY_EXPENSIVE: 4,
};
const PRICE_ENUM = ["", "PRICE_LEVEL_INEXPENSIVE", "PRICE_LEVEL_MODERATE", "PRICE_LEVEL_EXPENSIVE", "PRICE_LEVEL_VERY_EXPENSIVE"];

function miles(a, b) {
  if (!a || !b) return null;
  const R = 3958.8, toR = (d) => (d * Math.PI) / 180;
  const dLat = toR(b.latitude - a.latitude), dLng = toR(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toR(a.latitude)) * Math.cos(toR(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)) * 10) / 10;
}

// ---------- drive-time estimate (no live traffic; tuned for Bay Area surface streets) ----------
// ~2 min to get going + ~2.8 min per straight-line mile (roads wind, lights, traffic)
const driveMins = (mi) => (mi == null ? null : Math.max(2, Math.round(2 + mi * 2.8)));
const DRIVE = { corner: 1.1, "10": 2.9, "15": 4.6, "20": 10 }; // max straight-line miles per bucket
const SORTS = ["rating", "distance", "buzzy"];

async function placesCall(body, mask) {
  const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Goog-Api-Key": GOOGLE_KEY, "X-Goog-FieldMask": mask },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || "Google Places error");
  return j.places || [];
}

// opts: {lat,lng,place,cuisine,drive,maxPrice,openNow,sort}
async function searchPlaces(opts) {
  const c = CUISINES[opts.cuisine] || CUISINES.anything;
  const maxMi = DRIVE[opts.drive] || DRIVE["15"];
  if (MOCK) return mockPlaces(opts, c, maxMi);

  let center = null;
  if (opts.lat != null && opts.lng != null) {
    center = { latitude: Number(opts.lat), longitude: Number(opts.lng) };
  } else {
    // turn a ZIP / city into a point so drive times work (1 small call)
    const hit = (await placesCall({ textQuery: clean(opts.place, 80), pageSize: 1 }, "places.location"))[0];
    center = hit?.location || null;
  }

  const what = `${c.label ? c.label + " " : ""}restaurants`;
  const body = { pageSize: 20, includedType: c.type, strictTypeFiltering: c.type !== "restaurant" };
  if (center) {
    body.textQuery = what;
    body.locationBias = { circle: { center, radius: Math.max(maxMi, 1.5) * 1609 } };
  } else {
    body.textQuery = `${what} near ${clean(opts.place, 80)}`;
  }
  if (opts.sort === "distance" || opts.drive === "corner") body.rankPreference = "DISTANCE";
  if (opts.openNow) body.openNow = true;
  const mp = Number(opts.maxPrice) || 4;
  if (mp < 4) body.priceLevels = PRICE_ENUM.slice(1, mp + 1);

  const raw = await placesCall(body, FIELD_MASK);
  if (!center && raw.length) {
    // last resort: middle of the results
    const n = raw.length;
    center = { latitude: raw.reduce((a, p) => a + p.location.latitude, 0) / n, longitude: raw.reduce((a, p) => a + p.location.longitude, 0) / n };
  }
  let places = raw.map((p) => {
    const d = miles(center, p.location);
    return {
      id: p.id,
      name: p.displayName?.text || "Unknown",
      type: p.primaryTypeDisplayName?.text || "Restaurant",
      rating: p.rating ?? null,
      reviews: p.userRatingCount ?? 0,
      price: PRICE[p.priceLevel] || null,
      address: p.formattedAddress || "",
      openNow: p.currentOpeningHours?.openNow ?? null,
      mapsUrl: p.googleMapsUri || "",
      photo: p.photos?.[0]?.name || null,
      distance: d,
      mins: driveMins(d),
      reviews5: slimReviews(p.reviews),
    };
  });
  places = places.filter((p) => p.distance == null || p.distance <= maxMi);
  return rank(places, opts.sort);
}

// Keep what the card needs. Google requires showing who wrote each review, with a link to them.
function slimReviews(list) {
  return (list || []).slice(0, 5).map((r) => ({
    author: r.authorAttribution?.displayName || "Google user",
    authorUrl: r.authorAttribution?.uri || "",
    rating: r.rating ?? null,
    when: r.relativePublishTimeDescription || "",
    text: String(r.text?.text || r.originalText?.text || "").slice(0, 900),
    url: r.googleMapsUri || "",
  })).filter((r) => r.text || r.rating);
}

function rank(places, sort) {
  // rating adjusted for how many people rated it (a 4.9 from 8 reviews shouldn't beat a 4.7 from 2,000)
  const adj = (p) => ((p.rating || 0) * p.reviews + 4.0 * 50) / (p.reviews + 50);
  if (sort === "distance") return places.sort((a, b) => (a.distance ?? 99) - (b.distance ?? 99));
  if (sort === "buzzy") {
    // Google has no "opened on" date. Proxy for new + buzzy: strong rating, few reviews so far.
    const buzz = (p) => (p.rating || 0) >= 4.3 && p.reviews >= 10 && p.reviews < 400;
    return places.sort((a, b) => buzz(b) - buzz(a) || (b.rating || 0) - (a.rating || 0));
  }
  return places.sort((a, b) => adj(b) - adj(a));
}

async function photoUrl(name) {
  if (!/^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/.test(name || "")) return null;
  if (MOCK) return null;
  const cacheKey = "ph:" + name;
  const cached = await redis(["GET", cacheKey]);
  if (cached) return cached;
  const r = await fetch(
    `https://places.googleapis.com/v1/${name}/media?maxWidthPx=800&skipHttpRedirect=true&key=${GOOGLE_KEY}`
  );
  const j = await r.json();
  if (!j.photoUri) return null;
  await redis(["SET", cacheKey, j.photoUri, "EX", String(60 * 60 * 6)]);
  return j.photoUri;
}

function mockPlaces(opts, c, maxMi) {
  const names = [
    ["Smoke & Salt BBQ", "Barbecue restaurant"], ["Pho Saigon Noodle House", "Vietnamese restaurant"],
    ["Tandoori Oven", "Indian restaurant"], ["La Victoria Taqueria", "Mexican restaurant"],
    ["Pizza My Heart", "Pizza restaurant"], ["Sushi Kaz", "Sushi restaurant"],
    ["Bun Bo Hue An Nam", "Vietnamese restaurant"], ["The Habit Burger", "Hamburger restaurant"],
    ["Thai Basil Kitchen", "Thai restaurant"], ["Pasta Pomodoro", "Italian restaurant"],
    ["Seoul Garden BBQ", "Korean restaurant"], ["Oren's Hummus", "Mediterranean restaurant"],
  ];
  const all = names.map(([name, type], i) => {
    const d = Math.round((0.3 + i * 0.4) * 10) / 10;
    return {
      id: "mock" + i, name, type,
      rating: Math.round((3.8 + ((i * 7) % 12) / 10) * 10) / 10,
      reviews: [42, 1250, 380, 2100, 870, 95, 160, 3400, 510, 640, 230, 1800][i],
      price: (i % 3) + 1, address: `${100 + i * 37} Santa Teresa Blvd, San Jose, CA`,
      openNow: i % 5 !== 0, mapsUrl: "https://maps.google.com/?q=" + encodeURIComponent(name),
      photo: null, distance: d, mins: driveMins(d),
      reviews5: i === 11 ? [] : [
        { author: "Sample Reviewer", authorUrl: "", rating: 5, when: "2 weeks ago", text: `Sample review for ${name}. Generous portions, friendly staff, and the wait was shorter than expected. Would come back with the family.`, url: "" },
        { author: "Another Sample", authorUrl: "", rating: 3, when: "a month ago", text: "Sample review. Food was solid but parking was tough on a Friday night.", url: "" },
      ],
    };
  });
  return rank(all.filter((p) => p.distance <= maxMi), opts.sort);
}

// ---------- session state ----------
async function loadState(code, withReviews) {
  const s = await kv.getJSON("s:" + code);
  if (!s) return null;
  // reviews live under their own key so the every-2.5s status check stays small
  const reviews = withReviews ? (await kv.getJSON(`s:${code}:rv`)) || {} : null;
  const members = await kv.hgetall(`s:${code}:m`); // id -> JSON {name}
  const swipes = {};
  for (const id of Object.keys(members)) swipes[id] = await kv.hgetall(`s:${code}:w:${id}`);
  return { s, members, swipes, reviews };
}

function summarize({ s, members, swipes, reviews }, me) {
  const total = s.places.length;
  const mem = Object.entries(members).map(([id, v]) => ({ id, ...JSON.parse(v) }));
  const stat = (id) => {
    const n = Object.keys(swipes[id] || {}).length;
    return { swiped: n, done: n >= total };
  };
  const people = [];
  const host = mem.find((m) => m.id === s.host);
  if (host) people.push({ id: host.id, name: host.name, joined: true, host: true, ...stat(host.id) });
  for (const sl of s.invited || []) {
    const m = mem.find((x) => x.slot === sl.id);
    if (m && m.id === s.host) continue;
    people.push(m ? { id: m.id, slot: sl.id, name: m.name, joined: true, ...stat(m.id) }
                  : { slot: sl.id, name: sl.name, joined: false, swiped: 0, done: false });
  }
  for (const m of mem) if (m.id !== s.host && !m.slot) people.push({ id: m.id, name: m.name, joined: true, ...stat(m.id) });

  const ids = mem.map((m) => m.id);
  const tally = s.places.map((p) => ({ id: p.id, likes: ids.filter((id) => swipes[id]?.[p.id] === "1").length }));
  const waitingOnInvites = people.some((p) => !p.joined);
  const matches = ids.length >= 2 && !waitingOnInvites ? s.places.filter((p) => ids.every((id) => swipes[id]?.[p.id] === "1")).map((p) => p.id) : [];
  return {
    code: s.code, host: s.host, filters: s.filters, mock: !!s.mock,
    places: reviews ? s.places.map((p) => ({ ...p, reviews5: reviews[p.id] || [] })) : s.places,
    people, matches, tally, mySwipes: swipes[me] || {}, total,
  };
}

const newSlot = () => Math.random().toString(36).slice(2, 10);

module.exports = {
  kv, send, readBody, query, clean, isId, isCode, newCode, searchPlaces, photoUrl,
  loadState, summarize, newSlot, APP_PASSCODE, MOCK, CUISINES, SORTS, DRIVE,
};
