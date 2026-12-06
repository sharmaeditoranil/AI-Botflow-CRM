import { getAdminSupabase } from "@/lib/auth/super-admin";

export interface GooglePlatformCredentials {
  clientId: string | null;
  clientSecret: string | null;
}

export type GbpErrorCode =
  | "TOKEN_EXPIRED"
  | "MISSING_SCOPE"
  | "QUOTA_ZERO"
  | "API_NOT_ENABLED"
  | "NOT_FOUND"
  | "UNKNOWN";

export interface GbpAccountsResult {
  ok: boolean;
  accounts: any[];
  status?: number;
  errorCode?: GbpErrorCode;
  errorMessage?: string;
}

export interface GbpReviewsResult {
  ok: boolean;
  reviews: any[];
  status?: number;
  errorCode?: GbpErrorCode;
  errorMessage?: string;
}

export interface GoogleTokenRefreshResult {
  ok: boolean;
  accessToken?: string;
  expiresIn?: number;
  isInvalidGrant?: boolean;
  error?: string;
}

export function classifyGbpHttpError(status: number, bodyText: string): {
  code: GbpErrorCode;
  message: string;
} {
  let parsedMessage = bodyText;
  let reason = "";
  try {
    const parsed = JSON.parse(bodyText);
    parsedMessage = parsed?.error?.message || bodyText;
    const details = Array.isArray(parsed?.error?.details) ? parsed.error.details : [];
    for (const d of details) {
      if (d?.reason) {
        reason = String(d.reason);
        break;
      }
    }
  } catch {
    // keep raw text
  }

  const lower = `${reason} ${parsedMessage}`.toLowerCase();

  if (status === 401 || lower.includes("unauthenticated") || lower.includes("invalid authentication credentials")) {
    return {
      code: "TOKEN_EXPIRED",
      message: "Google connection has expired. Please reconnect your Google account.",
    };
  }
  if (
    reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" ||
    lower.includes("insufficient authentication scopes") ||
    lower.includes("insufficient permission")
  ) {
    return {
      code: "MISSING_SCOPE",
      message:
        "Google Business Profile permission was not granted. Click Reconnect Google and make sure to tick the 'See, edit, create, and delete your Google business listings' checkbox.",
    };
  }
  if (reason === "SERVICE_DISABLED" || lower.includes("has not been used in project") || lower.includes("is disabled")) {
    return {
      code: "API_NOT_ENABLED",
      message: parsedMessage || "Google Business Profile API is not enabled on the Google Cloud project.",
    };
  }
  if (status === 429 || lower.includes("quota") || lower.includes("resource_exhausted")) {
    return {
      code: "QUOTA_ZERO",
      message: parsedMessage || "Google Business Profile API quota limit reached or access is pending approval.",
    };
  }
  if (status === 404) {
    return {
      code: "NOT_FOUND",
      message: parsedMessage || "Google Business resource not found.",
    };
  }
  return {
    code: "UNKNOWN",
    message: parsedMessage || `Google API returned HTTP ${status}`,
  };
}

/**
 * Fetch Google Cloud OAuth credentials from platform_settings table or env.
 */
export async function getGooglePlatformCredentials(): Promise<GooglePlatformCredentials> {
  const envClientId = process.env.GOOGLE_CLIENT_ID?.trim() || null;
  const envClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || null;

  try {
    const supabase = getAdminSupabase();
    const { data } = await supabase
      .from("platform_settings")
      .select("google_client_id, google_client_secret")
      .eq("id", "default")
      .single();

    const dbClientId = data?.google_client_id?.trim() || null;
    const dbClientSecret = data?.google_client_secret?.trim() || null;

    return {
      clientId: dbClientId || envClientId,
      clientSecret: dbClientSecret || envClientSecret,
    };
  } catch (err) {
    console.error("[GBP] Failed to fetch credentials from platform_settings:", err);
    return {
      clientId: envClientId,
      clientSecret: envClientSecret,
    };
  }
}

/**
 * Refresh expired Google access token using refresh_token, with detailed status.
 */
export async function refreshGoogleAccessTokenDetailed(
  refreshToken: string,
  credentials: GooglePlatformCredentials
): Promise<GoogleTokenRefreshResult> {
  if (!credentials.clientId || !credentials.clientSecret) {
    console.error("[GBP] Missing client credentials for token refresh");
    return { ok: false, error: "Missing Google OAuth client credentials" };
  }

  try {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error("[GBP] Token refresh failed:", errText);
      const isInvalidGrant =
        errText.includes("invalid_grant") || errText.includes("Token has been expired or revoked");
      return {
        ok: false,
        isInvalidGrant,
        error: isInvalidGrant
          ? "Google session expired or was revoked. Please click Reconnect Google."
          : errText,
      };
    }

    const data = await res.json();
    return {
      ok: true,
      accessToken: data.access_token,
      expiresIn: data.expires_in || 3600,
    };
  } catch (err: any) {
    console.error("[GBP] Error refreshing token:", err);
    return { ok: false, error: err?.message || "Network error refreshing Google token" };
  }
}

/**
 * Backwards-compatible wrapper around refreshGoogleAccessTokenDetailed.
 */
export async function refreshGoogleAccessToken(
  refreshToken: string,
  credentials: GooglePlatformCredentials
): Promise<{ accessToken: string; expiresIn: number } | null> {
  const result = await refreshGoogleAccessTokenDetailed(refreshToken, credentials);
  if (!result.ok || !result.accessToken) return null;
  return {
    accessToken: result.accessToken,
    expiresIn: result.expiresIn || 3600,
  };
}

/**
 * Fetch list of Google Business Profile accounts with structured error classification.
 */
export async function fetchGoogleBusinessAccountsWithStatus(
  accessToken: string
): Promise<GbpAccountsResult> {
  try {
    const res = await fetch("https://mybusinessaccountmanagement.googleapis.com/v1/accounts", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!res.ok) {
      const errText = await res.text();
      console.warn("[GBP] fetch accounts warning:", errText);
      const classified = classifyGbpHttpError(res.status, errText);
      return {
        ok: false,
        accounts: [],
        status: res.status,
        errorCode: classified.code,
        errorMessage: classified.message,
      };
    }

    const data = await res.json();
    return {
      ok: true,
      accounts: data.accounts || [],
    };
  } catch (err: any) {
    console.error("[GBP] Error fetching accounts:", err);
    return {
      ok: false,
      accounts: [],
      errorCode: "UNKNOWN",
      errorMessage: err?.message || "Failed to contact Google Business Profile API",
    };
  }
}

/**
 * Fetch list of Google Business Profile accounts linked to the authenticated user.
 */
export async function fetchGoogleBusinessAccounts(accessToken: string): Promise<any[]> {
  const res = await fetchGoogleBusinessAccountsWithStatus(accessToken);
  return res.accounts;
}

/**
 * Fetch verified locations/storefronts for a given Google Business account.
 */
export async function fetchGoogleBusinessLocations(
  accessToken: string,
  accountName: string
): Promise<any[]> {
  try {
    const url = `https://mybusinessbusinessinformation.googleapis.com/v1/${accountName}/locations?pageSize=100&readMask=name,title,storefrontAddress,phoneNumbers,websiteUri,categories,regularHours,storeCode,metadata,profile,serviceItems`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!res.ok) {
      console.warn("[GBP] fetch locations warning:", await res.text());
      return [];
    }

    const data = await res.json();
    return data.locations || [];
  } catch (err) {
    console.error("[GBP] Error fetching locations:", err);
    return [];
  }
}

/**
 * Resolve the canonical Google v4 resource path `accounts/{accId}/locations/{locId}`
 * from a stored `google_business_locations` row.
 *
 * Legacy rows stored `location_id = "locations/123..."` without the `accounts/...`
 * prefix in `metadata.google_account_name`. When missing, we look up the user's
 * Google Business accounts and match the location, caching `google_account_name`
 * back to `metadata` so future replies are instant.
 */
export async function resolveGoogleParentLocationName(
  accessToken: string,
  dbLocation: { id: string; location_id: string; metadata?: Record<string, any> | null } | null,
  adminDb?: ReturnType<typeof getAdminSupabase>
): Promise<{ parentName: string | null; errorCode?: GbpErrorCode; errorMessage?: string }> {
  if (!dbLocation?.location_id) {
    return { parentName: null, errorCode: "NOT_FOUND", errorMessage: "No Google Business location linked to this review." };
  }

  const rawLocId = dbLocation.location_id.replace(/^\/+/, "");
  // Manual / non-Google locations cannot be replied to via Google API
  if (!rawLocId.includes("locations/")) {
    return {
      parentName: null,
      errorCode: "NOT_FOUND",
      errorMessage: "This profile is a manually added location (not synced from Google).",
    };
  }

  // Already canonical: "accounts/123/locations/456"
  if (rawLocId.startsWith("accounts/")) {
    return { parentName: rawLocId };
  }

  // Check cached google_account_name in metadata
  const cachedAccName =
    typeof dbLocation.metadata?.google_account_name === "string"
      ? dbLocation.metadata.google_account_name.replace(/^\/+/, "")
      : null;
  if (cachedAccName && cachedAccName.startsWith("accounts/")) {
    return { parentName: `${cachedAccName}/${rawLocId}` };
  }

  // Fallback: fetch accounts from Google and locate which account owns `rawLocId`
  const accRes = await fetchGoogleBusinessAccountsWithStatus(accessToken);
  if (!accRes.ok) {
    return {
      parentName: null,
      errorCode: accRes.errorCode,
      errorMessage: accRes.errorMessage,
    };
  }

  if (accRes.accounts.length === 0) {
    return {
      parentName: null,
      errorCode: "NOT_FOUND",
      errorMessage: "No Google Business Profile accounts found for this Google login.",
    };
  }

  let matchedAccountName: string | null = null;
  if (accRes.accounts.length === 1) {
    matchedAccountName = accRes.accounts[0].name;
  } else {
    for (const acc of accRes.accounts) {
      const locs = await fetchGoogleBusinessLocations(accessToken, acc.name);
      if (locs.some((l: any) => l?.name === rawLocId)) {
        matchedAccountName = acc.name;
        break;
      }
    }
    if (!matchedAccountName) {
      matchedAccountName = accRes.accounts[0].name;
    }
  }

  if (matchedAccountName && adminDb) {
    try {
      await adminDb
        .from("google_business_locations")
        .update({
          metadata: {
            ...(dbLocation.metadata || {}),
            google_account_name: matchedAccountName,
          },
          updated_at: new Date().toISOString(),
        })
        .eq("id", dbLocation.id);
    } catch {
      // non-fatal cache write
    }
  }

  return {
    parentName: matchedAccountName ? `${matchedAccountName}/${rawLocId}` : null,
  };
}

/**
 * Post a review reply to Google Business Profile API.
 */
export async function postReviewReplyToGoogle(
  accessToken: string,
  parentLocationName: string, // e.g. "accounts/123/locations/456"
  reviewId: string,
  replyComment: string
): Promise<{ success: boolean; errorCode?: GbpErrorCode; error?: string }> {
  try {
    const cleanParent = parentLocationName.replace(/^\/+/, "");
    // Extract bare reviewId in case a full resource name `accounts/.../reviews/<id>` was stored
    const cleanReviewId = reviewId.includes("/reviews/")
      ? reviewId.split("/reviews/").pop() || reviewId
      : reviewId;
    const url = `https://mybusiness.googleapis.com/v4/${cleanParent}/reviews/${encodeURIComponent(cleanReviewId)}/reply`;
    const res = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ comment: replyComment }),
    });

    if (!res.ok) {
      const errText = await res.text();
      const classified = classifyGbpHttpError(res.status, errText);
      return { success: false, errorCode: classified.code, error: classified.message };
    }

    return { success: true };
  } catch (err: any) {
    return { success: false, errorCode: "UNKNOWN", error: err?.message || "Failed to post reply to Google" };
  }
}

/**
 * Fetch customer reviews for a given Google Business Profile location (with pagination & error details).
 */
export async function fetchGoogleBusinessReviewsWithStatus(
  accessToken: string,
  parentLocationName: string, // e.g. "accounts/123/locations/456"
  accountName?: string
): Promise<GbpReviewsResult> {
  try {
    let cleanParent = parentLocationName.replace(/^\/+/, "");
    if (!cleanParent.startsWith("accounts/") && accountName) {
      const cleanAcc = accountName.replace(/^\/+/, "");
      cleanParent = `${cleanAcc}/${cleanParent}`;
    }

    const allReviews: any[] = [];
    let pageToken: string | undefined;
    let pages = 0;

    while (pages < 4) {
      pages++;
      const url = new URL(`https://mybusiness.googleapis.com/v4/${cleanParent}/reviews`);
      url.searchParams.set("pageSize", "50");
      if (pageToken) {
        url.searchParams.set("pageToken", pageToken);
      }

      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!res.ok) {
        const errText = await res.text();
        console.warn("[GBP] fetch reviews warning for", cleanParent, ":", errText);
        if (allReviews.length > 0) {
          return { ok: true, reviews: allReviews };
        }
        const classified = classifyGbpHttpError(res.status, errText);
        return {
          ok: false,
          reviews: [],
          status: res.status,
          errorCode: classified.code,
          errorMessage: classified.message,
        };
      }

      const data = await res.json();
      if (Array.isArray(data.reviews)) {
        allReviews.push(...data.reviews);
      }
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }

    return { ok: true, reviews: allReviews };
  } catch (err: any) {
    console.error("[GBP] Error fetching reviews:", err);
    return {
      ok: false,
      reviews: [],
      errorCode: "UNKNOWN",
      errorMessage: err?.message || "Failed to fetch reviews from Google",
    };
  }
}

/**
 * Backwards-compatible wrapper around fetchGoogleBusinessReviewsWithStatus.
 */
export async function fetchGoogleBusinessReviews(
  accessToken: string,
  parentLocationName: string,
  accountName?: string
): Promise<any[]> {
  const res = await fetchGoogleBusinessReviewsWithStatus(accessToken, parentLocationName, accountName);
  return res.reviews;
}
