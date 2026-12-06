import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getAdminSupabase } from "@/lib/auth/super-admin";
import {
  getGooglePlatformCredentials,
  refreshGoogleAccessTokenDetailed,
  fetchGoogleBusinessAccountsWithStatus,
  fetchGoogleBusinessLocations,
  fetchGoogleBusinessReviewsWithStatus,
} from "@/lib/google/gbp-api";

export async function POST() {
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

    // 1. Get Google account linked to this tenant
    const { data: gAccount, error: accErr } = await adminDb
      .from("google_business_accounts")
      .select("*")
      .eq("account_id", profile.account_id)
      .maybeSingle();

    if (accErr || !gAccount) {
      return NextResponse.json(
        {
          success: false,
          needsReconnect: true,
          errorReason: "NOT_CONNECTED",
          error: "No Google account connected. Please connect with Google first.",
        },
        { status: 400 }
      );
    }

    // 2. Check if access token needs refreshing
    let accessToken = gAccount.access_token;
    const expiresAt = gAccount.token_expires_at ? new Date(gAccount.token_expires_at).getTime() : 0;
    const isExpired = !expiresAt || Date.now() > expiresAt - 60000; // 1 min buffer

    if (isExpired) {
      if (!gAccount.refresh_token) {
        return NextResponse.json({
          success: false,
          needsReconnect: true,
          errorReason: "TOKEN_EXPIRED",
          error:
            "Your Google Business connection has expired. Please click 'Reconnect Google' to refresh access.",
        });
      }

      const credentials = await getGooglePlatformCredentials();
      const refreshed = await refreshGoogleAccessTokenDetailed(
        gAccount.refresh_token,
        credentials
      );

      if (refreshed.ok && refreshed.accessToken) {
        accessToken = refreshed.accessToken;
        const newExpiry = new Date(
          Date.now() + (refreshed.expiresIn || 3600) * 1000
        ).toISOString();
        await adminDb
          .from("google_business_accounts")
          .update({
            access_token: accessToken,
            token_expires_at: newExpiry,
            updated_at: new Date().toISOString(),
          })
          .eq("id", gAccount.id);
      } else {
        return NextResponse.json({
          success: false,
          needsReconnect: true,
          errorReason: "TOKEN_EXPIRED",
          error:
            refreshed.error ||
            "Your Google Business connection expired or was revoked. Please click 'Reconnect Google' to re-authorize.",
        });
      }
    }

    if (!accessToken) {
      return NextResponse.json(
        {
          success: false,
          needsReconnect: true,
          errorReason: "TOKEN_EXPIRED",
          error: "Access token unavailable. Please reconnect your Google account.",
        },
        { status: 400 }
      );
    }

    // 3. Query Google Business Account Management API with accurate error diagnostics
    const accountsResult = await fetchGoogleBusinessAccountsWithStatus(accessToken);

    if (!accountsResult.ok) {
      if (accountsResult.errorCode === "TOKEN_EXPIRED") {
        return NextResponse.json({
          success: false,
          needsReconnect: true,
          errorReason: "TOKEN_EXPIRED",
          error: accountsResult.errorMessage,
        });
      }

      if (accountsResult.errorCode === "MISSING_SCOPE") {
        return NextResponse.json({
          success: false,
          needsReconnect: true,
          errorReason: "MISSING_SCOPE",
          error: accountsResult.errorMessage,
        });
      }

      if (
        accountsResult.errorCode === "QUOTA_ZERO" ||
        accountsResult.errorCode === "API_NOT_ENABLED"
      ) {
        return NextResponse.json({
          success: false,
          pendingApproval: true,
          errorReason: accountsResult.errorCode,
          message:
            accountsResult.errorMessage ||
            "Google Business Profile API access is currently limited or pending approval in Google Cloud.",
        });
      }

      return NextResponse.json({
        success: false,
        errorReason: accountsResult.errorCode || "UNKNOWN",
        error:
          accountsResult.errorMessage ||
          "Could not fetch Google Business accounts from Google API.",
      });
    }

    const gAccounts = accountsResult.accounts;
    if (!gAccounts || gAccounts.length === 0) {
      return NextResponse.json({
        success: false,
        errorReason: "NO_PROFILES",
        error:
          `No Google Business Profiles were found under ${gAccount.email || "this Google account"}. Make sure you connected the Gmail account that owns or manages your Google Business Profile.`,
      });
    }

    let syncedLocationsCount = 0;
    let syncedReviewsCount = 0;
    let reviewsWarning: string | null = null;

    for (const gAcc of gAccounts) {
      const locations = await fetchGoogleBusinessLocations(accessToken, gAcc.name);
      if (locations && locations.length > 0) {
        for (const loc of locations) {
          // Keep our own flags (is_active…) and add what the profile says the
          // business offers — Magic QR review drafts use these as keywords.
          const { data: prevLoc } = await adminDb
            .from("google_business_locations")
            .select("metadata")
            .eq("account_id", profile.account_id)
            .eq("location_id", loc.name || "")
            .maybeSingle();

          const services = (loc.serviceItems || [])
            .map(
              (it: any) =>
                it?.freeFormServiceItem?.label?.displayName ||
                it?.structuredServiceItem?.description ||
                ""
            )
            .filter(Boolean);
          const additionalCategories = (loc.categories?.additionalCategories || [])
            .map((c: any) => c?.displayName)
            .filter(Boolean);

          const addrLines = loc.storefrontAddress?.addressLines || [];
          const locality = loc.storefrontAddress?.locality || "";
          const adminArea = loc.storefrontAddress?.administrativeArea || "";
          const postalCode = loc.storefrontAddress?.postalCode || "";
          const fullAddress = [...addrLines, locality, adminArea, postalCode]
            .filter(Boolean)
            .join(", ");

          const locPayload = {
            account_id: profile.account_id,
            google_account_id: gAccount.id,
            location_id: loc.name || `loc_${Date.now()}`,
            location_name: loc.title || "Business Location",
            address: fullAddress || addrLines.join(", ") || "",
            phone: loc.phoneNumbers?.primaryPhone || "",
            website: loc.websiteUri || "",
            primary_category: loc.categories?.primaryCategory?.displayName || "",
            metadata: {
              ...((prevLoc?.metadata as Record<string, unknown>) || {}),
              ...(loc.metadata || {}),
              google_account_name: gAcc.name,
              ...(services.length ? { services } : {}),
              ...(additionalCategories.length
                ? { additional_categories: additionalCategories }
                : {}),
              ...(loc.profile?.description
                ? { description: String(loc.profile.description).slice(0, 750) }
                : {}),
            },
            status: "active",
            is_verified: true,
            updated_at: new Date().toISOString(),
          };

          const { data: savedLoc } = await adminDb
            .from("google_business_locations")
            .upsert(locPayload, { onConflict: "account_id,location_id" })
            .select()
            .single();

          syncedLocationsCount++;

          // Fetch paginated reviews for this location
          if (loc.name) {
            const parentName = loc.name.startsWith("accounts/")
              ? loc.name
              : `${gAcc.name}/${loc.name}`;
            const reviewsRes = await fetchGoogleBusinessReviewsWithStatus(
              accessToken,
              parentName,
              gAcc.name
            );
            if (!reviewsRes.ok && !reviewsWarning && reviewsRes.errorMessage) {
              reviewsWarning = reviewsRes.errorMessage;
            }
            if (reviewsRes.reviews.length > 0) {
              for (const rev of reviewsRes.reviews) {
                const starMap: Record<string, number> = {
                  FIVE: 5,
                  FOUR: 4,
                  THREE: 3,
                  TWO: 2,
                  ONE: 1,
                };
                const ratingNum = starMap[rev.starRating] || 5;
                const cleanReviewId =
                  rev.reviewId ||
                  (typeof rev.name === "string" && rev.name.includes("/reviews/")
                    ? rev.name.split("/reviews/").pop()
                    : null) ||
                  `rev_${Date.now()}`;

                await adminDb
                  .from("google_business_reviews")
                  .upsert(
                    {
                      account_id: profile.account_id,
                      location_id: savedLoc?.id || null,
                      google_review_id: cleanReviewId,
                      reviewer_name: rev.reviewer?.displayName || "Google User",
                      reviewer_photo_url: rev.reviewer?.profilePhotoUrl || null,
                      star_rating: ratingNum,
                      comment: rev.comment || "",
                      reply_text: rev.reviewReply?.comment || null,
                      reply_timestamp: rev.reviewReply?.updateTime || null,
                      is_replied: !!rev.reviewReply?.comment,
                      sentiment:
                        ratingNum >= 4 ? "positive" : ratingNum === 3 ? "neutral" : "negative",
                      review_timestamp: rev.createTime || new Date().toISOString(),
                      updated_at: new Date().toISOString(),
                    },
                    { onConflict: "account_id,google_review_id" }
                  );
                syncedReviewsCount++;
              }
            }
          }
        }
      }
    }

    return NextResponse.json({
      success: true,
      pendingApproval: false,
      locationsSynced: syncedLocationsCount,
      reviewsSynced: syncedReviewsCount,
      reviewsWarning,
      message: reviewsWarning
        ? `Synced ${syncedLocationsCount} profile(s), but reviews returned a warning: ${reviewsWarning}`
        : `Successfully synced ${syncedLocationsCount} profile(s) and ${syncedReviewsCount} review(s) from Google!`,
    });
  } catch (err: any) {
    console.error("[GMB Sync API] error:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
