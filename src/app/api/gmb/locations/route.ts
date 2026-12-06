import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getAdminSupabase } from "@/lib/auth/super-admin";
import {
  getGooglePlatformCredentials,
  refreshGoogleAccessToken,
  fetchGoogleBusinessAccounts,
  fetchGoogleBusinessLocations,
} from "@/lib/google/gbp-api";

export async function GET(req: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("account_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (!profile?.account_id) {
      return NextResponse.json({ error: "No active account" }, { status: 400 });
    }

    const adminDb = getAdminSupabase();
    const shouldRefresh = req.nextUrl.searchParams.get("refresh") === "true";

    if (shouldRefresh) {
      // 1. Get Google account
      const { data: gAccount } = await adminDb
        .from("google_business_accounts")
        .select("*")
        .eq("account_id", profile.account_id)
        .maybeSingle();

      if (gAccount) {
        let accessToken = gAccount.access_token;
        const expiresAt = gAccount.token_expires_at
          ? new Date(gAccount.token_expires_at).getTime()
          : 0;
        const isExpired = Date.now() > expiresAt - 60000;

        if (isExpired && gAccount.refresh_token) {
          const credentials = await getGooglePlatformCredentials();
          const refreshed = await refreshGoogleAccessToken(gAccount.refresh_token, credentials);
          if (refreshed) {
            accessToken = refreshed.accessToken;
            await adminDb
              .from("google_business_accounts")
              .update({
                access_token: accessToken,
                token_expires_at: new Date(Date.now() + refreshed.expiresIn * 1000).toISOString(),
                updated_at: new Date().toISOString(),
              })
              .eq("id", gAccount.id);
          }
        }

        // Fetch fresh accounts & locations from Google
        if (accessToken) {
          try {
            const gAccounts = await fetchGoogleBusinessAccounts(accessToken);
            if (gAccounts && gAccounts.length > 0) {
              const { data: currentLocs } = await adminDb
                .from("google_business_locations")
                .select("location_id, metadata")
                .eq("account_id", profile.account_id);

              const activeLocId = currentLocs?.find(
                (l) => (l.metadata as any)?.is_active === true
              )?.location_id;

              for (const gAcc of gAccounts) {
                const locations = await fetchGoogleBusinessLocations(accessToken, gAcc.name);
                if (locations && locations.length > 0) {
                  for (const loc of locations) {
                    const locId = loc.name || `loc_${Date.now()}`;
                    const addrLines = loc.storefrontAddress?.addressLines || [];
                    const locality = loc.storefrontAddress?.locality || "";
                    const adminArea = loc.storefrontAddress?.administrativeArea || "";
                    const postalCode = loc.storefrontAddress?.postalCode || "";
                    const fullAddress = [
                      ...addrLines,
                      locality,
                      adminArea,
                      postalCode,
                    ]
                      .filter(Boolean)
                      .join(", ");

                    const prevMeta =
                      (currentLocs?.find((l) => l.location_id === locId)?.metadata as Record<string, unknown>) ||
                      {};
                    const wasActive = activeLocId ? activeLocId === locId : false;

                    await adminDb
                      .from("google_business_locations")
                      .upsert(
                        {
                          account_id: profile.account_id,
                          google_account_id: gAccount.id,
                          location_id: locId,
                          location_name: loc.title || "Business Location",
                          address:
                            fullAddress || loc.storefrontAddress?.addressLines?.join(", ") || "",
                          phone: loc.phoneNumbers?.primaryPhone || "",
                          website: loc.websiteUri || "",
                          primary_category: loc.categories?.primaryCategory?.displayName || "",
                          metadata: {
                            ...prevMeta,
                            ...(loc.metadata || {}),
                            google_account_name: gAcc.name,
                            storeCode: loc.storeCode || null,
                            locality,
                            adminArea,
                            is_active: wasActive,
                          },
                          status: "active",
                          is_verified: true,
                          updated_at: new Date().toISOString(),
                        },
                        { onConflict: "account_id,location_id" }
                      );
                  }
                }
              }
            }
          } catch (fetchErr) {
            console.warn("[GMB Locations] Error refreshing from Google:", fetchErr);
          }
        }
      }
    }

    const { data: locations, error: locError } = await adminDb
      .from("google_business_locations")
      .select("*")
      .eq("account_id", profile.account_id)
      .order("created_at", { ascending: false });

    if (locError) {
      return NextResponse.json({ error: locError.message }, { status: 500 });
    }

    return NextResponse.json({ locations: locations || [] });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("account_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (!profile?.account_id) {
      return NextResponse.json({ error: "No active account" }, { status: 400 });
    }

    const body = await req.json();
    const {
      id,
      location_name,
      address,
      phone,
      website,
      primary_category,
      is_active = true,
    } = body;

    if (!location_name?.trim()) {
      return NextResponse.json(
        { error: "Business/Location name is required" },
        { status: 400 }
      );
    }

    const adminDb = getAdminSupabase();

    // Get linked Google Account
    const { data: gAccount } = await adminDb
      .from("google_business_accounts")
      .select("id")
      .eq("account_id", profile.account_id)
      .maybeSingle();

    const locationId = id || `loc_${Date.now()}`;

    // If this profile should be active, set other profiles to inactive
    if (is_active) {
      const { data: existingLocs } = await adminDb
        .from("google_business_locations")
        .select("id, metadata")
        .eq("account_id", profile.account_id);

      if (existingLocs && existingLocs.length > 0) {
        for (const loc of existingLocs) {
          if (loc.id !== id) {
            await adminDb
              .from("google_business_locations")
              .update({
                metadata: { ...(loc.metadata || {}), is_active: false },
                updated_at: new Date().toISOString(),
              })
              .eq("id", loc.id);
          }
        }
      }
    }

    const payload = {
      account_id: profile.account_id,
      google_account_id: gAccount?.id || null,
      location_id: locationId,
      location_name: location_name.trim(),
      address: address?.trim() || null,
      phone: phone?.trim() || null,
      website: website?.trim() || null,
      primary_category: primary_category?.trim() || null,
      is_verified: true,
      status: "active",
      metadata: { is_active: !!is_active },
      updated_at: new Date().toISOString(),
    };

    let result;
    if (id) {
      result = await adminDb
        .from("google_business_locations")
        .update(payload)
        .eq("id", id)
        .select()
        .single();
    } else {
      result = await adminDb
        .from("google_business_locations")
        .insert(payload)
        .select()
        .single();
    }

    if (result.error) {
      return NextResponse.json({ error: result.error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, location: result.data });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("account_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (!profile?.account_id) {
      return NextResponse.json({ error: "No active account" }, { status: 400 });
    }

    const body = await req.json();
    const { locationId, profileProtectionEnabled } = body;
    if (!locationId || typeof profileProtectionEnabled !== "boolean") {
      return NextResponse.json({ error: "Missing locationId or profileProtectionEnabled" }, { status: 400 });
    }

    const adminDb = getAdminSupabase();
    const { data: existing } = await adminDb
      .from("google_business_locations")
      .select("id, metadata")
      .eq("account_id", profile.account_id)
      .eq("id", locationId)
      .maybeSingle();

    if (!existing) {
      return NextResponse.json({ error: "Location not found" }, { status: 404 });
    }

    const nextMeta = {
      ...((existing.metadata as Record<string, unknown>) || {}),
      profile_protection_enabled: profileProtectionEnabled,
      profile_protection_updated_at: new Date().toISOString(),
    };

    const { data: updated, error: updErr } = await adminDb
      .from("google_business_locations")
      .update({
        metadata: nextMeta,
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id)
      .select()
      .single();

    if (updErr) {
      return NextResponse.json({ error: updErr.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, location: updated });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
