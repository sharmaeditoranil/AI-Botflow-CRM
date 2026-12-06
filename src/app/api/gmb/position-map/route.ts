import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getAdminSupabase } from "@/lib/auth/super-admin";
import {
  getPlatformGooglePlacesApiKey,
  savePlatformGooglePlacesApiKey,
} from "@/lib/google/places-key";
import {
  geocodeAddress,
  geocodeByPlaceId,
  runGeoGridScan,
  searchGooglePlacesAtPoint,
  type PositionScanSummary,
} from "@/lib/google/position-map";

async function getTenantContext() {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("account_id, is_super_admin")
    .eq("user_id", user.id)
    .maybeSingle();

  if (!profile?.account_id) {
    return { error: NextResponse.json({ error: "No active account" }, { status: 400 }) };
  }

  const adminDb = getAdminSupabase();
  const [{ data: googleAccount }, { data: locations }] = await Promise.all([
    adminDb
      .from("google_business_accounts")
      .select("id, email, metadata")
      .eq("account_id", profile.account_id)
      .maybeSingle(),
    adminDb
      .from("google_business_locations")
      .select("*")
      .eq("account_id", profile.account_id)
      .order("created_at", { ascending: true }),
  ]);

  const activeLocation =
    locations?.find((l) => (l.metadata as any)?.is_active === true) ||
    locations?.[0] ||
    null;

  return {
    accountId: profile.account_id,
    isSuperAdmin: Boolean(profile.is_super_admin),
    adminDb,
    googleAccount,
    activeLocation,
  };
}

async function resolvePlacesApiKey(
  googleAccount: any,
  activeLocation: any
): Promise<string | null> {
  // 1. Platform-wide Super Admin Master Key (shared across ALL accounts)
  const platformKey = await getPlatformGooglePlacesApiKey();
  if (platformKey) return platformKey;

  // 2. Legacy per-account fallback (if ever saved previously)
  const accKey =
    typeof googleAccount?.metadata?.google_places_api_key === "string"
      ? googleAccount.metadata.google_places_api_key.trim()
      : "";
  if (accKey) return accKey;

  const locKey =
    typeof activeLocation?.metadata?.google_places_api_key === "string"
      ? activeLocation.metadata.google_places_api_key.trim()
      : "";
  if (locKey) return locKey;

  return null;
}

function buildStarterKeywords(loc: any): string[] {
  const suggestions: string[] = [];
  const cat = typeof loc?.primary_category === "string" ? loc.primary_category.trim() : "";
  const name = typeof loc?.location_name === "string" ? loc.location_name.trim() : "";
  const city =
    typeof loc?.metadata?.locality === "string" ? loc.metadata.locality.trim() : "";

  if (cat) {
    suggestions.push(cat);
    if (city) suggestions.push(`${cat} in ${city}`);
    suggestions.push(`${cat} near me`);
  }
  if (name) {
    suggestions.push(name);
  }
  const unique = [...new Set(suggestions.filter(Boolean))];
  return unique.length > 0 ? unique.slice(0, 6) : ["Local Business near me"];
}

export async function GET() {
  try {
    const ctx = await getTenantContext();
    if ("error" in ctx) return ctx.error;

    const { googleAccount, activeLocation, isSuperAdmin } = ctx;
    const apiKey = await resolvePlacesApiKey(googleAccount, activeLocation);
    const locMeta = (activeLocation?.metadata as Record<string, any>) || {};

    const savedKeywords: string[] =
      Array.isArray(locMeta.tracked_keywords) && locMeta.tracked_keywords.length > 0
        ? locMeta.tracked_keywords
        : buildStarterKeywords(activeLocation);

    const scansByKeyword: Record<string, PositionScanSummary> =
      locMeta.position_scans && typeof locMeta.position_scans === "object"
        ? locMeta.position_scans
        : {};

    return NextResponse.json({
      placesApiConfigured: !!apiKey,
      isSuperAdmin,
      location: activeLocation
        ? {
            id: activeLocation.id,
            location_name: activeLocation.location_name,
            address: activeLocation.address,
            primary_category: activeLocation.primary_category,
            website: activeLocation.website,
            placeId: locMeta.placeId || null,
            mapsUri: locMeta.mapsUri || null,
            lat: typeof locMeta.geo_lat === "number" ? locMeta.geo_lat : null,
            lng: typeof locMeta.geo_lng === "number" ? locMeta.geo_lng : null,
          }
        : null,
      keywords: savedKeywords,
      scansByKeyword,
    });
  } catch (err: any) {
    console.error("[GMB Position Map GET] error:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getTenantContext();
    if ("error" in ctx) return ctx.error;

    const { adminDb, googleAccount, activeLocation, isSuperAdmin } = ctx;
    const body = await req.json();
    const action = String(body.action || "scan");

    // 1. Save & live-verify Master Google Places API (New) Key (Super Admin ONLY — applies to all users!)
    if (action === "save_key") {
      if (!isSuperAdmin) {
        return NextResponse.json(
          { error: "Only platform Super Admins can configure the master Google Places API key." },
          { status: 403 }
        );
      }

      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      if (!apiKey || apiKey.length < 20) {
        return NextResponse.json(
          { error: "Please enter a valid Google Places API Key." },
          { status: 400 }
        );
      }

      // Live verify that Places API (New) is enabled on this key
      const testRes = await searchGooglePlacesAtPoint({
        keyword: activeLocation?.location_name || "cafe",
        lat: 28.6139,
        lng: 77.209,
        biasRadiusMeters: 5000,
        apiKey,
      });

      if (!testRes.ok) {
        return NextResponse.json(
          {
            error: `Google Places API key test failed: ${testRes.error}`,
          },
          { status: 400 }
        );
      }

      const saveRes = await savePlatformGooglePlacesApiKey(apiKey);
      if (!saveRes.ok) {
        return NextResponse.json(
          { error: saveRes.error || "Failed to save Master Google Places API key." },
          { status: 500 }
        );
      }

      // Auto-geocode Super Admin's own active location if present
      if (activeLocation?.id) {
        const locMeta = (activeLocation.metadata as Record<string, any>) || {};
        let geoLat = typeof locMeta.geo_lat === "number" ? locMeta.geo_lat : null;
        let geoLng = typeof locMeta.geo_lng === "number" ? locMeta.geo_lng : null;

        if (geoLat === null || geoLng === null) {
          const fromPlace = locMeta.placeId
            ? await geocodeByPlaceId(locMeta.placeId, apiKey)
            : null;
          const fromAddr =
            fromPlace ||
            (await geocodeAddress(
              `${activeLocation.location_name || ""} ${activeLocation.address || ""}`,
              apiKey
            ));
          if (fromAddr) {
            geoLat = fromAddr.lat;
            geoLng = fromAddr.lng;
          }
        }

        if (geoLat !== null && geoLng !== null) {
          await adminDb
            .from("google_business_locations")
            .update({
              metadata: {
                ...locMeta,
                geo_lat: geoLat,
                geo_lng: geoLng,
              },
              updated_at: new Date().toISOString(),
            })
            .eq("id", activeLocation.id);
        }
      }

      return NextResponse.json({
        success: true,
        message:
          "Master Google Places API Key verified & activated for ALL accounts on the platform!",
      });
    }

    if (!activeLocation) {
      return NextResponse.json(
        { error: "Please connect and select a Google Business Profile first (Step 1)." },
        { status: 400 }
      );
    }

    // 2. Save tracked keyword chips
    if (action === "save_keywords") {
      const rawKeywords = Array.isArray(body.keywords) ? body.keywords : [];
      const cleaned = [
        ...new Set(
          rawKeywords
            .map((k: unknown) => (typeof k === "string" ? k.trim() : ""))
            .filter(Boolean)
        ),
      ].slice(0, 12);

      const locMeta = (activeLocation.metadata as Record<string, any>) || {};
      await adminDb
        .from("google_business_locations")
        .update({
          metadata: {
            ...locMeta,
            tracked_keywords: cleaned,
          },
          updated_at: new Date().toISOString(),
        })
        .eq("id", activeLocation.id);

      return NextResponse.json({ success: true, keywords: cleaned });
    }

    // 3. Run live Geo-Grid Position Map Scan
    if (action === "scan") {
      const apiKey = await resolvePlacesApiKey(googleAccount, activeLocation);
      if (!apiKey) {
        return NextResponse.json(
          {
            needsPlacesApiKey: true,
            error: isSuperAdmin
              ? "Master Google Places API Key is not set yet. Paste it once in Super Admin Settings (or above) to activate Position Map for all accounts."
              : "Live Position Map is being activated by the platform administrator. Please check back shortly.",
          },
          { status: 400 }
        );
      }

      const keyword = typeof body.keyword === "string" ? body.keyword.trim() : "";
      if (!keyword) {
        return NextResponse.json({ error: "Please enter a keyword to check." }, { status: 400 });
      }

      const gridSize: 3 | 5 = body.gridSize === 5 ? 5 : 3;
      const radiusKm = Math.max(1, Math.min(100, Number(body.radiusKm) || 5));

      const locMeta = (activeLocation.metadata as Record<string, any>) || {};
      let centerLat: number | null =
        typeof body.lat === "number" && Number.isFinite(body.lat)
          ? body.lat
          : typeof locMeta.geo_lat === "number"
            ? locMeta.geo_lat
            : null;
      let centerLng: number | null =
        typeof body.lng === "number" && Number.isFinite(body.lng)
          ? body.lng
          : typeof locMeta.geo_lng === "number"
            ? locMeta.geo_lng
            : null;
      let resolvedPlaceId: string | null = locMeta.placeId || null;

      // Auto-geocode business center on first scan
      if (centerLat === null || centerLng === null) {
        const byPlaceId = resolvedPlaceId
          ? await geocodeByPlaceId(resolvedPlaceId, apiKey)
          : null;
        if (byPlaceId) {
          centerLat = byPlaceId.lat;
          centerLng = byPlaceId.lng;
        } else {
          const query = [activeLocation.location_name, activeLocation.address]
            .filter(Boolean)
            .join(", ");
          const geocoded = await geocodeAddress(query, apiKey);
          if (geocoded) {
            centerLat = geocoded.lat;
            centerLng = geocoded.lng;
            if (!resolvedPlaceId && geocoded.placeId) {
              resolvedPlaceId = geocoded.placeId;
            }
          }
        }
      }

      if (centerLat === null || centerLng === null) {
        return NextResponse.json(
          {
            error:
              "Could not determine your business GPS location. Please save a complete address in Step 1 (Connect Profile) first.",
          },
          { status: 400 }
        );
      }

      const existingScans: Record<string, PositionScanSummary> =
        locMeta.position_scans && typeof locMeta.position_scans === "object"
          ? locMeta.position_scans
          : {};
      const scanKey = keyword.toLowerCase();
      const previousScan = existingScans[scanKey] || null;

      const scanRes = await runGeoGridScan({
        keyword,
        gridSize,
        radiusKm,
        centerLat,
        centerLng,
        apiKey,
        targetPlaceId: resolvedPlaceId,
        targetBusinessName: activeLocation.location_name,
        previousScan,
      });

      if (!scanRes.ok) {
        return NextResponse.json({ error: scanRes.error }, { status: 400 });
      }

      // Persist updated scan + coordinates + ensure keyword is in tracked_keywords
      const trackedKeywords: string[] = Array.isArray(locMeta.tracked_keywords)
        ? locMeta.tracked_keywords
        : buildStarterKeywords(activeLocation);
      const nextKeywords = trackedKeywords.some((k) => k.toLowerCase() === scanKey)
        ? trackedKeywords
        : [keyword, ...trackedKeywords].slice(0, 12);

      // Keep up to 8 most recent keyword scans in metadata to keep row compact
      const updatedScans: Record<string, PositionScanSummary> = {
        ...existingScans,
        [scanKey]: scanRes.summary,
      };
      const scanEntries = Object.entries(updatedScans).sort((a, b) =>
        (b[1]?.scannedAt || "").localeCompare(a[1]?.scannedAt || "")
      );
      const trimmedScans = Object.fromEntries(scanEntries.slice(0, 8));

      await adminDb
        .from("google_business_locations")
        .update({
          metadata: {
            ...locMeta,
            ...(resolvedPlaceId ? { placeId: resolvedPlaceId } : {}),
            geo_lat: centerLat,
            geo_lng: centerLng,
            tracked_keywords: nextKeywords,
            position_scans: trimmedScans,
          },
          updated_at: new Date().toISOString(),
        })
        .eq("id", activeLocation.id);

      return NextResponse.json({
        success: true,
        scan: scanRes.summary,
        keywords: nextKeywords,
      });
    }

    return NextResponse.json({ error: `Unknown action "${action}"` }, { status: 400 });
  } catch (err: any) {
    console.error("[GMB Position Map POST] error:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
