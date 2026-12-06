// ============================================================
// Localo-style Google Maps Geo-Grid Position Checker Engine.
//
// Uses the official Google Places API (New) `places:searchText` with
// `locationBias` circles across a 3x3 (9-pin) or 5x5 (25-pin) grid
// centered on the business's GPS coordinates. Zero scraping, zero
// dummy data — every rank, competitor, rating, and visibility % comes
// directly from Google Maps results.
// ============================================================

export interface GeoPoint {
  index: number;
  row: number;
  col: number;
  lat: number;
  lng: number;
  isCenter: boolean;
}

export interface CompetitorResult {
  rank: number;
  placeId: string;
  name: string;
  address: string;
  category: string;
  rating: number | null;
  reviewCount: number;
  mapsUri: string | null;
  lat: number | null;
  lng: number | null;
  isOwnBusiness: boolean;
}

export interface GridPinResult extends GeoPoint {
  /** 1..20 if found in top 20 at this pin, or null (>20). */
  rank: number | null;
  /** Rank improvement vs previous scan (+2 means moved up 2 spots, -1 means dropped 1). */
  delta: number | null;
  competitors: CompetitorResult[];
}

export interface PositionScanSummary {
  keyword: string;
  gridSize: 3 | 5;
  radiusKm: number;
  centerLat: number;
  centerLng: number;
  scannedAt: string;
  averageRank: number | null;
  bestRank: number | null;
  visibilityPct: number;
  top3Count: number;
  top10Count: number;
  totalPins: number;
  areaDifficulty: "LOW" | "MEDIUM" | "HIGH";
  pins: GridPinResult[];
  /** Aggregated competitors across the grid sorted by average rank. */
  topCompetitors: Array<
    CompetitorResult & {
      avgRank: number;
      appearances: number;
    }
  >;
}

/**
 * Generate concentric circular radar points inside a round circle of `radiusKm`
 * centered on `(centerLat, centerLng)`:
 *   - gridSize 3 (9 pins):  1 center + 8 evenly spaced on ring (0.76 * radiusKm)
 *   - gridSize 5 (25 pins): 1 center + 8 inner ring (0.42 * radiusKm) + 16 outer ring (0.84 * radiusKm)
 *
 * Every pin sits cleanly inside the circular coverage boundary, matching
 * Localo's round Position Map layout.
 */
export function buildGeoGrid(
  centerLat: number,
  centerLng: number,
  gridSize: 3 | 5,
  radiusKm: number
): GeoPoint[] {
  const kmPerDegLat = 111.32;
  const kmPerDegLng = Math.max(111.32 * Math.cos((centerLat * Math.PI) / 180), 10);

  const points: GeoPoint[] = [];
  let index = 0;

  // Center pin
  points.push({
    index: index++,
    row: 0,
    col: 0,
    lat: Number(centerLat.toFixed(6)),
    lng: Number(centerLng.toFixed(6)),
    isCenter: true,
  });

  const rings =
    gridSize === 5
      ? [
          { ringIdx: 1, count: 8, distKm: radiusKm * 0.42, phaseDeg: 0 },
          { ringIdx: 2, count: 16, distKm: radiusKm * 0.84, phaseDeg: 11.25 },
        ]
      : [{ ringIdx: 1, count: 8, distKm: radiusKm * 0.76, phaseDeg: 0 }];

  for (const ring of rings) {
    for (let k = 0; k < ring.count; k++) {
      const angleRad = ((k * (360 / ring.count) + ring.phaseDeg) * Math.PI) / 180;
      // 0° = North, 90° = East
      const northKm = Math.cos(angleRad) * ring.distKm;
      const eastKm = Math.sin(angleRad) * ring.distKm;
      const lat = centerLat + northKm / kmPerDegLat;
      const lng = centerLng + eastKm / kmPerDegLng;
      points.push({
        index: index++,
        row: ring.ringIdx,
        col: k,
        lat: Number(lat.toFixed(6)),
        lng: Number(lng.toFixed(6)),
        isCenter: false,
      });
    }
  }

  return points;
}

function normalizeName(s: string | null | undefined): string {
  return (s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function matchesOwnBusiness(
  candidate: { placeId?: string | null; name?: string | null },
  target: { placeId?: string | null; businessName?: string | null }
): boolean {
  if (target.placeId && candidate.placeId) {
    const a = target.placeId.replace(/^places\//, "").trim();
    const b = candidate.placeId.replace(/^places\//, "").trim();
    if (a && b && a === b) return true;
  }

  const targetNorm = normalizeName(target.businessName);
  const candNorm = normalizeName(candidate.name);
  if (!targetNorm || !candNorm) return false;
  if (targetNorm === candNorm) return true;
  if (targetNorm.length >= 6 && (candNorm.includes(targetNorm) || targetNorm.includes(candNorm))) {
    return true;
  }
  return false;
}

/**
 * Look up GPS coordinates for a Google Place ID using Google Places API (New).
 */
export async function geocodeByPlaceId(
  placeId: string,
  apiKey: string
): Promise<{ lat: number; lng: number } | null> {
  try {
    const cleanId = placeId.replace(/^places\//, "").trim();
    const res = await fetch(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(cleanId)}`,
      {
        headers: {
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "id,location,displayName",
        },
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const lat = data?.location?.latitude;
    const lng = data?.location?.longitude;
    if (typeof lat === "number" && typeof lng === "number") {
      return { lat, lng };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Geocode a business name/address using Google Places Text Search (New) or free Nominatim.
 */
export async function geocodeAddress(
  query: string,
  apiKey?: string | null
): Promise<{ lat: number; lng: number; placeId?: string } | null> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return null;

  if (apiKey) {
    try {
      const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "places.id,places.location,places.displayName",
        },
        body: JSON.stringify({
          textQuery: cleanQuery,
          maxResultCount: 1,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const first = data?.places?.[0];
        if (
          typeof first?.location?.latitude === "number" &&
          typeof first?.location?.longitude === "number"
        ) {
          return {
            lat: first.location.latitude,
            lng: first.location.longitude,
            placeId: first.id,
          };
        }
      }
    } catch {
      // fall through to Nominatim
    }
  }

  try {
    const nomRes = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(
        cleanQuery
      )}`,
      {
        headers: {
          "User-Agent": "Aibotflow-CRM/1.1 (https://dash.aibotflow.in)",
        },
      }
    );
    if (nomRes.ok) {
      const rows = await nomRes.json();
      if (Array.isArray(rows) && rows[0]) {
        const lat = Number(rows[0].lat);
        const lng = Number(rows[0].lon);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          return { lat, lng };
        }
      }
    }
  } catch {
    // ignore
  }

  return null;
}

/**
 * Query Google Places API (New) `places:searchText` at a specific GPS pin.
 */
export async function searchGooglePlacesAtPoint(params: {
  keyword: string;
  lat: number;
  lng: number;
  biasRadiusMeters: number;
  apiKey: string;
  targetPlaceId?: string | null;
  targetBusinessName?: string | null;
}): Promise<{ ok: true; competitors: CompetitorResult[]; ownRank: number | null } | { ok: false; error: string }> {
  try {
    const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": params.apiKey,
        "X-Goog-FieldMask":
          "places.id,places.displayName,places.formattedAddress,places.primaryTypeDisplayName,places.rating,places.userRatingCount,places.googleMapsUri,places.location",
      },
      body: JSON.stringify({
        textQuery: params.keyword,
        maxResultCount: 20,
        rankPreference: "RELEVANCE",
        locationBias: {
          circle: {
            center: {
              latitude: params.lat,
              longitude: params.lng,
            },
            radius: Math.max(500, Math.min(50000, params.biasRadiusMeters)),
          },
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      let msg = errText;
      try {
        const j = JSON.parse(errText);
        msg = j?.error?.message || errText;
      } catch {
        // keep raw text
      }
      return { ok: false, error: msg || `Google Places API HTTP ${res.status}` };
    }

    const data = await res.json();
    const places: any[] = Array.isArray(data?.places) ? data.places : [];
    let ownRank: number | null = null;

    const competitors: CompetitorResult[] = places.map((p, idx) => {
      const rank = idx + 1;
      const placeId = String(p.id || "");
      const name = String(p.displayName?.text || "Unknown Business");
      const isOwn = matchesOwnBusiness(
        { placeId, name },
        { placeId: params.targetPlaceId, businessName: params.targetBusinessName }
      );
      if (isOwn && ownRank === null) {
        ownRank = rank;
      }
      return {
        rank,
        placeId,
        name,
        address: String(p.formattedAddress || ""),
        category: String(p.primaryTypeDisplayName?.text || "Local Business"),
        rating: typeof p.rating === "number" ? p.rating : null,
        reviewCount: typeof p.userRatingCount === "number" ? p.userRatingCount : 0,
        mapsUri: typeof p.googleMapsUri === "string" ? p.googleMapsUri : null,
        lat: typeof p.location?.latitude === "number" ? p.location.latitude : null,
        lng: typeof p.location?.longitude === "number" ? p.location.longitude : null,
        isOwnBusiness: isOwn,
      };
    });

    return { ok: true, competitors, ownRank };
  } catch (err: any) {
    return { ok: false, error: err?.message || "Network error calling Google Places API" };
  }
}

/**
 * Run a full Localo-style Geo-Grid scan across 9 (3x3) or 25 (5x5) pins.
 */
export async function runGeoGridScan(params: {
  keyword: string;
  gridSize: 3 | 5;
  radiusKm: number;
  centerLat: number;
  centerLng: number;
  apiKey: string;
  targetPlaceId?: string | null;
  targetBusinessName?: string | null;
  previousScan?: PositionScanSummary | null;
}): Promise<{ ok: true; summary: PositionScanSummary } | { ok: false; error: string }> {
  const points = buildGeoGrid(
    params.centerLat,
    params.centerLng,
    params.gridSize,
    params.radiusKm
  );

  // Use a tight locationBias circle per grid pin so each pin reflects hyper-local search results.
  const stepKm = params.radiusKm / Math.max(1, Math.floor(params.gridSize / 2));
  const biasRadiusMeters = Math.round(Math.max(1000, stepKm * 1000 * 0.9));

  const prevPinRankByIndex = new Map<number, number | null>();
  if (
    params.previousScan &&
    params.previousScan.gridSize === params.gridSize &&
    Array.isArray(params.previousScan.pins)
  ) {
    for (const p of params.previousScan.pins) {
      prevPinRankByIndex.set(p.index, p.rank);
    }
  }

  // Run grid lookups in small parallel batches (5 concurrent) so a 9-pin scan finishes in ~1.2s
  const pinResults: GridPinResult[] = new Array(points.length);
  let fatalError: string | null = null;
  let cursor = 0;
  const CONCURRENCY = 5;

  const worker = async () => {
    while (true) {
      if (fatalError) break;
      const i = cursor++;
      if (i >= points.length) break;
      const pt = points[i];

      const res = await searchGooglePlacesAtPoint({
        keyword: params.keyword,
        lat: pt.lat,
        lng: pt.lng,
        biasRadiusMeters,
        apiKey: params.apiKey,
        targetPlaceId: params.targetPlaceId,
        targetBusinessName: params.targetBusinessName,
      });

      if (!res.ok) {
        fatalError = res.error;
        break;
      }

      let delta: number | null = null;
      if (prevPinRankByIndex.has(pt.index)) {
        const prevRank = prevPinRankByIndex.get(pt.index) ?? 21;
        const currRank = res.ownRank ?? 21;
        const diff = prevRank - currRank; // positive = improved
        if (diff !== 0) delta = diff;
      }

      pinResults[i] = {
        ...pt,
        rank: res.ownRank,
        delta,
        competitors: res.competitors,
      };
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, points.length) }, () => worker()));

  if (fatalError) {
    return { ok: false, error: fatalError };
  }

  // Aggregate metrics (Visibility %, Average Rank, Area Difficulty, Top Competitors)
  let rankSum = 0;
  let rankedCount = 0;
  let bestRank: number | null = null;
  let top3Count = 0;
  let top10Count = 0;
  let visibilityScoreSum = 0;

  const competitorMap = new Map<
    string,
    {
      sample: CompetitorResult;
      rankSum: number;
      appearances: number;
    }
  >();

  let competitorReviewsTotal = 0;
  let competitorReviewsCount = 0;

  for (const pin of pinResults) {
    if (pin.rank !== null) {
      rankSum += pin.rank;
      rankedCount++;
      if (bestRank === null || pin.rank < bestRank) bestRank = pin.rank;
      if (pin.rank <= 3) top3Count++;
      if (pin.rank <= 10) top10Count++;
      // Weighted visibility: #1 = 100%, #2 = 90%, #3 = 82%, tapering down to #20 = 5%
      const pinScore =
        pin.rank === 1
          ? 1
          : pin.rank === 2
            ? 0.9
            : pin.rank === 3
              ? 0.82
              : Math.max(0.05, (21 - pin.rank) / 22);
      visibilityScoreSum += pinScore;
    }

    for (const c of pin.competitors) {
      const key = c.placeId || normalizeName(c.name);
      const entry = competitorMap.get(key);
      if (entry) {
        entry.rankSum += c.rank;
        entry.appearances += 1;
      } else {
        competitorMap.set(key, {
          sample: c,
          rankSum: c.rank,
          appearances: 1,
        });
      }
      if (!c.isOwnBusiness && c.rank <= 5) {
        competitorReviewsTotal += c.reviewCount;
        competitorReviewsCount++;
      }
    }
  }

  const totalPins = pinResults.length;
  const averageRank =
    rankedCount > 0 ? Number((rankSum / rankedCount).toFixed(1)) : null;
  const visibilityPct = Math.round((visibilityScoreSum / Math.max(1, totalPins)) * 100);

  const avgTop5Reviews =
    competitorReviewsCount > 0 ? competitorReviewsTotal / competitorReviewsCount : 0;
  const areaDifficulty: "LOW" | "MEDIUM" | "HIGH" =
    avgTop5Reviews >= 150 ? "HIGH" : avgTop5Reviews >= 40 ? "MEDIUM" : "LOW";

  const topCompetitors = [...competitorMap.values()]
    .map((entry) => ({
      ...entry.sample,
      avgRank: Number((entry.rankSum / entry.appearances).toFixed(1)),
      appearances: entry.appearances,
    }))
    .sort((a, b) => {
      // Favor businesses appearing across more pins with better avg rank
      const scoreA = a.avgRank - (a.appearances / totalPins) * 3;
      const scoreB = b.avgRank - (b.appearances / totalPins) * 3;
      return scoreA - scoreB;
    })
    .slice(0, 20)
    .map((c, idx) => ({
      ...c,
      rank: idx + 1,
    }));

  return {
    ok: true,
    summary: {
      keyword: params.keyword,
      gridSize: params.gridSize,
      radiusKm: params.radiusKm,
      centerLat: params.centerLat,
      centerLng: params.centerLng,
      scannedAt: new Date().toISOString(),
      averageRank,
      bestRank,
      visibilityPct,
      top3Count,
      top10Count,
      totalPins,
      areaDifficulty,
      pins: pinResults,
      topCompetitors,
    },
  };
}
