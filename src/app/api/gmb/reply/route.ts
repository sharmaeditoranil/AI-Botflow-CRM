import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getAdminSupabase } from "@/lib/auth/super-admin";
import {
  getGooglePlatformCredentials,
  refreshGoogleAccessTokenDetailed,
  resolveGoogleParentLocationName,
  postReviewReplyToGoogle,
} from "@/lib/google/gbp-api";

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
    const { reviewId, replyText, locationId, googleReviewId } = body;

    if (!reviewId || !replyText?.trim()) {
      return NextResponse.json({ error: "Missing reviewId or replyText" }, { status: 400 });
    }

    const adminDb = getAdminSupabase();

    // 1. Find the target review row (support either UUID or google_review_id)
    let existingReview: any = null;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reviewId);

    if (isUuid) {
      const { data } = await adminDb
        .from("google_business_reviews")
        .select("*")
        .eq("account_id", profile.account_id)
        .eq("id", reviewId)
        .maybeSingle();
      existingReview = data;
    }

    if (!existingReview) {
      const targetGid = googleReviewId || reviewId;
      const { data } = await adminDb
        .from("google_business_reviews")
        .select("*")
        .eq("account_id", profile.account_id)
        .eq("google_review_id", targetGid)
        .maybeSingle();
      existingReview = data;
    }

    // 2. Check if we have active Google Business Account tokens
    const { data: googleAccount } = await adminDb
      .from("google_business_accounts")
      .select("*")
      .eq("account_id", profile.account_id)
      .maybeSingle();

    let postedToGoogle = false;
    let googleError: string | null = null;
    let needsReconnect = false;
    const resolvedLocRef = locationId || existingReview?.location_id || null;
    const resolvedReviewId = existingReview?.google_review_id || googleReviewId || reviewId;
    const isManualReview =
      !resolvedReviewId ||
      resolvedReviewId.startsWith("manual_") ||
      resolvedReviewId.startsWith("gmb_rev_");

    if (!isManualReview) {
      if (!googleAccount?.access_token) {
        needsReconnect = true;
        googleError = "No Google account connected. Connect Google to publish replies live on Google Maps.";
      } else {
        let accessToken: string | null = googleAccount.access_token;
        const expiresAt = googleAccount.token_expires_at
          ? new Date(googleAccount.token_expires_at).getTime()
          : 0;
        const isExpired = !expiresAt || Date.now() > expiresAt - 60000;

        if (isExpired) {
          if (!googleAccount.refresh_token) {
            accessToken = null;
            needsReconnect = true;
            googleError = "Google connection expired. Click Reconnect Google to publish replies live.";
          } else {
            const credentials = await getGooglePlatformCredentials();
            const refreshed = await refreshGoogleAccessTokenDetailed(
              googleAccount.refresh_token,
              credentials
            );
            if (refreshed.ok && refreshed.accessToken) {
              accessToken = refreshed.accessToken;
              const newExpiresAt = new Date(
                Date.now() + (refreshed.expiresIn || 3600) * 1000
              ).toISOString();
              await adminDb
                .from("google_business_accounts")
                .update({
                  access_token: accessToken,
                  token_expires_at: newExpiresAt,
                  updated_at: new Date().toISOString(),
                })
                .eq("id", googleAccount.id);
            } else {
              accessToken = null;
              needsReconnect = true;
              googleError =
                refreshed.error ||
                "Google connection expired. Click Reconnect Google to publish replies live.";
            }
          }
        }

        if (accessToken) {
          // Resolve the Supabase location row (review.location_id is a Supabase UUID,
          // NOT the Google `accounts/{acc}/locations/{loc}` resource name!).
          let dbLocation: { id: string; location_id: string; metadata?: Record<string, any> | null } | null = null;
          if (resolvedLocRef) {
            const isLocUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              resolvedLocRef
            );
            const { data: locRow } = await adminDb
              .from("google_business_locations")
              .select("id, location_id, metadata")
              .eq("account_id", profile.account_id)
              .eq(isLocUuid ? "id" : "location_id", resolvedLocRef)
              .maybeSingle();
            dbLocation = locRow;
          }

          // Fallback to active Google-synced location for this account
          if (!dbLocation) {
            const { data: allLocs } = await adminDb
              .from("google_business_locations")
              .select("id, location_id, metadata")
              .eq("account_id", profile.account_id);
            dbLocation =
              allLocs?.find((l) => (l.metadata as any)?.is_active && l.location_id?.includes("locations/")) ||
              allLocs?.find((l) => l.location_id?.includes("locations/")) ||
              null;
          }

          const parentRes = await resolveGoogleParentLocationName(accessToken, dbLocation, adminDb);
          if (!parentRes.parentName) {
            googleError = parentRes.errorMessage || "Could not resolve Google Business location path.";
            if (parentRes.errorCode === "TOKEN_EXPIRED" || parentRes.errorCode === "MISSING_SCOPE") {
              needsReconnect = true;
            }
          } else {
            const gRes = await postReviewReplyToGoogle(
              accessToken,
              parentRes.parentName,
              resolvedReviewId,
              replyText.trim()
            );
            if (gRes.success) {
              postedToGoogle = true;
            } else {
              googleError = gRes.error || "Google GBP API write error";
              if (gRes.errorCode === "TOKEN_EXPIRED" || gRes.errorCode === "MISSING_SCOPE") {
                needsReconnect = true;
              }
              console.warn("[GMB Reply API] Google API response notice:", gRes.error);
            }
          }
        }
      }
    }

    // 3. Save reply to database
    const now = new Date().toISOString();
    let updateQuery = adminDb
      .from("google_business_reviews")
      .update({
        reply_text: replyText.trim(),
        reply_timestamp: now,
        is_replied: true,
        updated_at: now,
      })
      .eq("account_id", profile.account_id);

    if (existingReview?.id) {
      updateQuery = updateQuery.eq("id", existingReview.id);
    } else if (isUuid) {
      updateQuery = updateQuery.eq("id", reviewId);
    } else {
      updateQuery = updateQuery.eq("google_review_id", reviewId);
    }

    const { data: updatedData, error: saveErr } = await updateQuery.select().maybeSingle();

    if (saveErr) {
      console.error("[GMB Reply API] Database save error:", saveErr);
      return NextResponse.json(
        { error: "Failed to save reply in database: " + saveErr.message },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      postedToGoogle,
      isManualReview,
      needsReconnect,
      googleError,
      review: updatedData || existingReview,
      replyText: replyText.trim(),
      replyTimestamp: now,
    });
  } catch (err: any) {
    console.error("[GMB Reply API] error:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
