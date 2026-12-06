// ============================================================
// Platform-wide Google Places API (New) key store.
//
// Configured ONCE by the Super Admin in `/super-admin/settings` and
// shared automatically across all tenant accounts for the GMB
// Position Map rank tracker — end users never have to create or
// paste any Google Cloud API key.
//
// Works immediately with zero manual SQL migration:
//   - Prefers `platform_settings.google_places_api_key` on row `default`
//     when migration 062 has been applied.
//   - Falls back cleanly to a dedicated `platform_settings` row
//     (`id = 'google_places_api'`) so saving works even before migration.
// ============================================================

import { getAdminSupabase } from "@/lib/auth/super-admin";

const FALLBACK_ROW_ID = "google_places_api";

export async function getPlatformGooglePlacesApiKey(): Promise<string | null> {
  const envKey =
    process.env.GOOGLE_PLACES_API_KEY?.trim() ||
    process.env.GOOGLE_MAPS_API_KEY?.trim() ||
    null;

  try {
    const supabase = getAdminSupabase();
    const { data: rows } = await supabase
      .from("platform_settings")
      .select("*")
      .in("id", ["default", FALLBACK_ROW_ID]);

    const defaultRow = rows?.find((r: any) => r.id === "default") as any;
    const fallbackRow = rows?.find((r: any) => r.id === FALLBACK_ROW_ID) as any;

    const dbKey =
      (typeof defaultRow?.google_places_api_key === "string" &&
        defaultRow.google_places_api_key.trim()) ||
      (typeof fallbackRow?.google_client_secret === "string" &&
        fallbackRow.google_client_secret.trim()) ||
      null;

    return dbKey || envKey;
  } catch (err) {
    console.warn("[PlacesKey] Failed to read platform key:", err);
    return envKey;
  }
}

export async function savePlatformGooglePlacesApiKey(
  rawKey: string | null
): Promise<{ ok: boolean; error?: string }> {
  const cleanKey = rawKey?.trim() || null;
  const supabase = getAdminSupabase();
  const now = new Date().toISOString();

  // 1. Try storing on the primary `default` row if migration 062 exists.
  const { error: directErr } = await supabase
    .from("platform_settings")
    .update({
      google_places_api_key: cleanKey,
      updated_at: now,
    } as any)
    .eq("id", "default");

  if (!directErr) {
    // Also clean up fallback row if present so there is a single source of truth
    await supabase
      .from("platform_settings")
      .upsert(
        {
          id: FALLBACK_ROW_ID,
          google_client_secret: cleanKey,
          updated_at: now,
        },
        { onConflict: "id" }
      );
    return { ok: true };
  }

  // 2. Column not migrated yet — store in the dedicated admin-only fallback row.
  const { error: fallbackErr } = await supabase
    .from("platform_settings")
    .upsert(
      {
        id: FALLBACK_ROW_ID,
        google_client_secret: cleanKey,
        updated_at: now,
      },
      { onConflict: "id" }
    );

  if (fallbackErr) {
    console.error("[PlacesKey] Failed to save fallback key:", fallbackErr);
    return { ok: false, error: fallbackErr.message };
  }

  return { ok: true };
}
