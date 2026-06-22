#!/usr/bin/env node
// Pexels model scraper — manifest only (no image downloads).
//
// Goal:
//   Produce 100 DISTINCT users (photographers/accounts), each contributing
//   2-3 photos (one primary + 1-2 related). Related photos are always by the
//   SAME account as their primary — the best available proxy for "same model"
//   (Pexels does not expose person identity).
//
// Usage:
//   PEXELS_API_KEY=your_key node scrape.mjs
//
// Strategy (API-frugal):
//   The single "model" search caps at ~477 results, which only yields ~57
//   accounts with 2+ photos. To reach 100 distinct multi-photo users we pool
//   several related queries, dedupe by photo id, group by photographer, keep
//   accounts with >=2 photos, cap each at MAX_PHOTOS, and take the first 100
//   distinct accounts. Total calls stay well under the 200 req/hour free limit.
//
// Notes:
//   - Uses ONLY the official Pexels API (ToS-compliant, reliable).

import { writeFile } from "node:fs/promises";

const API_KEY = process.env.PEXELS_API_KEY;
if (!API_KEY) {
  console.error(
    "ERROR: Set PEXELS_API_KEY first.\n" +
      "  Get a free key at https://www.pexels.com/api/\n" +
      "  Then run:  PEXELS_API_KEY=your_key node scrape.mjs",
  );
  process.exit(1);
}

// Multiple queries broaden the photographer pool past the single-query ceiling.
const SEARCH_QUERIES = [
  "model",
  "fashion model",
  "female model",
  "male model",
  "portrait model",
  "model photoshoot",
  "hot girls",
  "beautiful girls",
  "beautiful woman",
  "pretty girl",
  "fashion portrait",
  "glamour model",
  "studio portrait",
  "woman portrait",
  "girl posing",
  "fashion photography",
  "elegant woman",
  "instagram model",
  "lifestyle model",
  "young woman",
  "attractive woman",
  "model agency",
  "runway model",
  "swimwear model",
  "makeup model",
  "headshot",
  "fashion shoot",
  "beauty portrait",
  "stylish woman",
  "girl smiling",
];
const TARGET_USERS = 1000; // distinct accounts to collect
const MIN_PHOTOS = 2; // a user must have at least this many photos
const MAX_PHOTOS = 3; // cap per user (1 primary + up to 2 related)
const POOL_PAGES = 13; // search pages to pull per query (~1040 results max)
const PER_PAGE = 80; // Pexels max page size
const THROTTLE_MS = 600; // ~100 req/min, well under the 200/hr limit
const OUT_FILE = new URL("./manifest.json", import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path) {
  await sleep(THROTTLE_MS);
  const url = `https://api.pexels.com/v1/${path}`;
  const res = await fetch(url, { headers: { Authorization: API_KEY } });
  if (res.status === 429) {
    console.warn("Rate limited (429). Waiting 60s and retrying once...");
    await sleep(60_000);
    return api(path);
  }
  if (!res.ok) {
    throw new Error(`Pexels API ${res.status} ${res.statusText} for ${path}`);
  }
  return res.json();
}

// Trim a Pexels photo object down to the fields we care about.
function slimPhoto(p) {
  return {
    id: p.id,
    url: p.url, // pexels page
    src_original: p.src?.original,
    src_large: p.src?.large2x,
    width: p.width,
    height: p.height,
    alt: p.alt,
    avg_color: p.avg_color,
    photographer: p.photographer,
    photographer_id: p.photographer_id,
    photographer_url: p.photographer_url,
  };
}

// Count how many distinct accounts currently have MIN_PHOTOS+ photos.
function eligibleAccountCount(byId) {
  const counts = new Map();
  for (const p of byId.values())
    counts.set(p.photographer_id, (counts.get(p.photographer_id) || 0) + 1);
  let n = 0;
  for (const c of counts.values()) if (c >= MIN_PHOTOS) n++;
  return n;
}

// Pull a big pool across all queries, deduped by photo id. Stops early once we
// have enough eligible accounts (with a margin) so we don't burn extra calls.
async function buildPool() {
  const byId = new Map();
  const STOP_AT = Math.ceil(TARGET_USERS * 1.15); // margin for safety
  for (const query of SEARCH_QUERIES) {
    for (let page = 1; page <= POOL_PAGES; page++) {
      const data = await api(
        `search?query=${encodeURIComponent(query)}&per_page=${PER_PAGE}&page=${page}`,
      );
      if (!data.photos?.length) break;
      for (const p of data.photos)
        if (!byId.has(p.id)) byId.set(p.id, slimPhoto(p));
      if (!data.next_page) break;
    }
    const elig = eligibleAccountCount(byId);
    console.log(
      `After "${query}": ${byId.size} photos pooled, ${elig} eligible accounts (need ${TARGET_USERS}).`,
    );
    if (elig >= STOP_AT) {
      console.log(`Reached ${elig} eligible accounts — stopping pool early.`);
      break;
    }
  }
  return [...byId.values()];
}

async function main() {
  const startedAt = new Date().toISOString();

  console.log("Building candidate pool across queries...");
  const pool = await buildPool();
  console.log(`Pool size: ${pool.length} unique photos.`);

  // Group photos by photographer (account), preserving insertion order so the
  // first accounts we encountered (from the "model" query) come first.
  const byAccount = new Map();
  for (const p of pool) {
    if (!byAccount.has(p.photographer_id)) byAccount.set(p.photographer_id, []);
    byAccount.get(p.photographer_id).push(p);
  }

  // Keep only accounts with enough photos, cap each at MAX_PHOTOS.
  const eligible = [];
  for (const photos of byAccount.values()) {
    if (photos.length < MIN_PHOTOS) continue;
    eligible.push(photos.slice(0, MAX_PHOTOS));
  }

  if (eligible.length < TARGET_USERS) {
    console.warn(
      `WARNING: only ${eligible.length} accounts have ${MIN_PHOTOS}+ photos; ` +
        `cannot reach ${TARGET_USERS}. Writing all eligible accounts.`,
    );
  }

  // Take the first TARGET_USERS distinct accounts.
  const chosen = eligible.slice(0, TARGET_USERS);

  const entries = chosen.map((photos) => {
    const [primary, ...related] = photos;
    return {
      photo: primary,
      account: {
        id: primary.photographer_id,
        name: primary.photographer,
        url: primary.photographer_url,
      },
      related, // 1-2 more photos by the same account
    };
  });

  const manifest = {
    source: "https://www.pexels.com/search/model/",
    method: "Pexels official API",
    queries: SEARCH_QUERIES,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    distinct_users: entries.length,
    total_photos: entries.reduce((n, e) => n + 1 + e.related.length, 0),
    photos_per_user: `${MIN_PHOTOS}-${MAX_PHOTOS}`,
    note: "Each entry is one distinct photographer/account. related = more photos by the SAME account (best available proxy for same model; Pexels does not expose identity).",
    entries,
  };

  await writeFile(OUT_FILE, JSON.stringify(manifest, null, 2));
  console.log(
    `\nDone. ${manifest.distinct_users} distinct users, ` +
      `${manifest.total_photos} total photos.\n` +
      `Manifest written to manifest.json`,
  );
}

main().catch((err) => {
  console.error("\nScraper failed:", err.message);
  process.exit(1);
});
