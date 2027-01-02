/**
 * Mighty Networks ↔ Firebase Auth Bridge (central shared auth service)
 *
 * Firebase project: activitytracker-e2b7a
 *
 * Apps start login at:
 *   https://mightylogin-vc2epchfzq-uc.a.run.app?redirect_uri=https://that-app.com/callback
 *
 * Bridge flow:
 *   1. mightyLogin    → Mighty OAuth authorize
 *   2. mightyCallback → token exchange → member profile → plan → Firebase custom token
 *   3. mightyWebhook  → keep plan claims in sync on upgrade/downgrade
 *
 * Consuming apps only call signInWithCustomToken(token) and read the `plan` custom claim.
 */

const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const axios = require("axios");
const crypto = require("crypto");
const {
  PLAN_IDS,
  isDeniedStatus,
  mapPlansToTier,
  planRank,
  normalizeOverrideReason,
  isRemovalEvent,
  isMemberGoneEvent,
  extractPayloadPlan,
  resolveWebhookPlan,
  shouldFlagSpouseOverride,
} = require("./webhookPlanLogic");
const {
  PAID_PLAN_CONFIG,
  resolvePlanWithLookup,
  handleResolvePlanOverrideRequest,
} = require("./planOverrideResolver");
const {
  computeAffiliateStatus,
  mapPlanReasonForLookup,
  formatLookupResult,
  handleSyncAlwaysOpenGiftsRequest,
  handleLookupAffiliateByMightyIdRequest,
} = require("./alwaysOpenGiftLogic");

admin.initializeApp();
const db = admin.firestore();

// ─── Secrets ───────────────────────────────────────────────────────────────
const MIGHTY_CLIENT_ID = defineSecret("MIGHTY_CLIENT_ID");
const MIGHTY_CLIENT_SECRET = defineSecret("MIGHTY_CLIENT_SECRET");
const MIGHTY_SUBDOMAIN = defineSecret("MIGHTY_SUBDOMAIN");
const MIGHTY_NETWORK_ID = defineSecret("MIGHTY_NETWORK_ID");
const MIGHTY_ADMIN_API_KEY = defineSecret("MIGHTY_ADMIN_API_KEY");
const MIGHTY_WEBHOOK_SECRET = defineSecret("MIGHTY_WEBHOOK_SECRET");
const PLAN_RESOLVER_SECRET = defineSecret("PLAN_RESOLVER_SECRET");
const TNV_AO_GIFT_SYNC_SECRET = defineSecret("TNV_AO_GIFT_SYNC_SECRET");
const TNV_AFFILIATE_LOOKUP_SECRET = defineSecret("TNV_AFFILIATE_LOOKUP_SECRET");

// ─── Constants ─────────────────────────────────────────────────────────────
const BRIDGE_CALLBACK_URL = "https://mightycallback-vc2epchfzq-uc.a.run.app";
// Token may only return to these origins (exact match). Live lock on mightyLogin /
// mightyCallback. Funnels, Connect Hub, Netlify previews, Firebase .web.app, www,
// and http are off the list. A miss returns 400 "Invalid redirect".
const ALLOWED_APP_ORIGINS = new Set([
  "https://apps.wearetnv.com",
  "https://gameplan.wearetnv.com",
  "https://activity.wearetnv.com",
  "https://text.wearetnv.com",
  "https://links.wearetnv.com",
  "https://zoom.wearetnv.com",
  "https://groups.wearetnv.com",
  "https://pctracker.wearetnv.com",
  "https://retention.wearetnv.com",
  "https://social.wearetnv.com",
  "https://openstrong.wearetnv.com",
]);
const DEFAULT_APP_REDIRECT = "https://activity.wearetnv.com";
const USER_AGENT = "MightyAuthBridge/1.0 (+https://activitytracker-e2b7a.web.app)";

/**
 * Exact-origin allowlist. Path/query on an allowed origin is kept.
 * Missing/empty raw → default (https://activity.wearetnv.com).
 * Returns the URL string, or null (caller sends 400 Invalid redirect).
 */
function allowedAppRedirect(raw) {
  const value =
    raw == null || String(raw).trim() === ""
      ? DEFAULT_APP_REDIRECT
      : String(raw).trim();
  try {
    const u = new URL(value);
    if (u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    if (!ALLOWED_APP_ORIGINS.has(u.origin)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Plan IDs (PRO=1927813, PLATINUM=1927814, NON_TNV_COUSINS=1927816) imported from ./webhookPlanLogic. */

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Normalize network id from secrets.
 * Accepts bare subdomain ("team-nuvision"), full host ("team-nuvision.mn.co"),
 * or numeric id. Admin API rejects dotted hosts.
 */
function normalizeNetworkId(raw) {
  const value = String(raw || "").trim();
  if (!value) return value;
  if (/^\d+$/.test(value)) return value;
  return value.replace(/\.mn\.co$/i, "").replace(/^https?:\/\//i, "").split("/")[0];
}

function adminHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
}

function oauthHeaders() {
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
}

/** Official Headless GraphQL headers (Mighty docs require non-empty User-Agent). */
function graphqlHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
}

/**
 * Log GraphQL responses safely (status + body preview).
 * Detects Cloudflare / HTML challenge pages.
 */
function logGraphqlResponse(label, status, data, contentType) {
  let bodyPreview;
  if (typeof data === "string") {
    bodyPreview = data.slice(0, 300);
  } else {
    try {
      bodyPreview = JSON.stringify(data).slice(0, 300);
    } catch {
      bodyPreview = String(data).slice(0, 300);
    }
  }
  const looksLikeHtml =
    /<!DOCTYPE html|<html[\s>]/i.test(bodyPreview) ||
    String(contentType || "").includes("text/html");
  console.log(
    `[GraphQL] ${label} status=${status} contentType=${contentType || "n/a"} ` +
      `htmlChallenge=${looksLikeHtml} body[0:300]=${bodyPreview}`
  );
  return looksLikeHtml;
}

/** Decode JWT payload without verifying (token already issued by Mighty). */
function decodeJwtPayload(token) {
  try {
    const parts = String(token).split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Normalize GraphQL Node id → Admin API numeric member id when possible.
 * Relay global IDs may be base64 ("User-1814491") or plain digits.
 */
function toMightyMemberId(rawId) {
  const s = String(rawId || "").trim();
  if (!s) return s;
  if (/^\d+$/.test(s)) return s;
  try {
    const decoded = Buffer.from(s, "base64").toString("utf8");
    const m = decoded.match(/(\d{3,})/);
    if (m) return m[1];
  } catch {
    /* ignore */
  }
  const m2 = s.match(/(\d{3,})/);
  return m2 ? m2[1] : s;
}

/** In-memory cache: subdomain → numeric network id (warm instances). */
let cachedNumericNetworkId = null;

/**
 * Headless GraphQL on api.mn.co rejects some subdomain path forms with a
 * Cloudflare HTML 403. Numeric network id works reliably (schema + POST).
 * Resolve once via Admin API when MIGHTY_NETWORK_ID is a subdomain.
 */
async function resolveNumericNetworkId(networkId, adminApiKey) {
  const normalized = normalizeNetworkId(networkId);
  if (/^\d+$/.test(String(normalized))) {
    cachedNumericNetworkId = String(normalized);
    return cachedNumericNetworkId;
  }
  if (cachedNumericNetworkId) return cachedNumericNetworkId;

  try {
    const res = await axios.get(
      `https://api.mn.co/admin/v1/networks/${encodeURIComponent(normalized)}/`,
      {
        headers: adminHeaders(adminApiKey),
        timeout: 10000,
        validateStatus: () => true,
      }
    );
    const id = res.data?.id || res.data?.network?.id;
    if (res.status === 200 && id) {
      cachedNumericNetworkId = String(id);
      console.log(
        `[GraphQL] Resolved network "${normalized}" → numeric id ${cachedNumericNetworkId}`
      );
      return cachedNumericNetworkId;
    }
    console.log(
      `[GraphQL] Could not resolve numeric network id from Admin API: status=${res.status}`
    );
  } catch (err) {
    console.log("[GraphQL] Numeric network resolve error:", err.message);
  }
  return null;
}

// Plan mapping, removal/member-gone checks, and payload extraction live in ./webhookPlanLogic.js
function webhookEventType(body, payload) {
  return String(
    body.event_type ||
      body.event ||
      body.type ||
      payload.event_type ||
      payload.event ||
      payload.type ||
      ""
  );
}

/** Extract items from paginated or raw Admin API responses. */
function extractItems(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.data)) return data.data;
  if (Array.isArray(data.plans)) return data.plans;
  return [];
}

/**
 * Preferred profile path: Headless GraphQL `me`.
 *
 * Official endpoint:
 *   POST https://api.mn.co/networks/:network_id_or_subdomain/graphql
 *
 * Critical finding for team-nuvision:
 *   - Path with subdomain "team-nuvision" → Cloudflare HTML 403
 *   - Path with numeric id "1057380" → real GraphQL (401 without token / 200 with token)
 * Always prefer the numeric network id.
 *
 * Required headers: Authorization Bearer (OAuth access token), Content-Type, User-Agent.
 * PKCE is for OAuth authorize/token only — not required on GraphQL requests.
 */
async function fetchMemberViaGraphql({ accessToken, networkId, subdomain, adminApiKey }) {
  const ME_QUERY = `
    query BridgeMe {
      me {
        id
        email
        firstName
        lastName
        name
      }
    }
  `.trim();

  const numericId = await resolveNumericNetworkId(networkId, adminApiKey);

  // Prefer numeric id first (avoids Cloudflare HTML 403 on subdomain path).
  // Keep subdomain as secondary only for multi-network resilience.
  const pathKeys = [];
  if (numericId) pathKeys.push(String(numericId));
  const bareSub = normalizeNetworkId(subdomain || networkId);
  if (bareSub && !pathKeys.includes(bareSub)) pathKeys.push(bareSub);
  // Last resort: secret as-is if different
  const rawNet = normalizeNetworkId(networkId);
  if (rawNet && !pathKeys.includes(rawNet)) pathKeys.push(rawNet);

  for (const key of pathKeys) {
    const url = `https://api.mn.co/networks/${encodeURIComponent(key)}/graphql`;
    console.log(`[GraphQL] Trying me query url=${url}`);

    try {
      const gqlRes = await axios.post(
        url,
        { query: ME_QUERY, operationName: "BridgeMe" },
        {
          headers: graphqlHeaders(accessToken),
          timeout: 15000,
          validateStatus: () => true,
          // Don't let axios throw on non-2xx; we log full diagnostics
          responseType: "json",
          transformResponse: [
            (raw, headers) => {
              // Preserve raw string when body is HTML so we can log it
              if (typeof raw === "string" && /^\s*</.test(raw)) {
                return raw;
              }
              try {
                return JSON.parse(raw);
              } catch {
                return raw;
              }
            },
          ],
        }
      );

      const contentType = gqlRes.headers?.["content-type"] || "";
      const isHtml = logGraphqlResponse(
        `me key=${key}`,
        gqlRes.status,
        gqlRes.data,
        contentType
      );

      if (isHtml || gqlRes.status === 403) {
        console.log(
          `[GraphQL] Cloudflare/HTML or 403 for key=${key} — trying next candidate if any`
        );
        continue;
      }

      if (gqlRes.status === 401) {
        console.log("[GraphQL] UNAUTHENTICATED — access token rejected for this network key");
        continue;
      }

      // Application-level GraphQL errors still use HTTP 200
      if (gqlRes.data?.errors?.length) {
        console.log(
          "[GraphQL] errors:",
          JSON.stringify(gqlRes.data.errors).slice(0, 400)
        );
      }

      const me = gqlRes.data?.data?.me;
      if (me && (me.email || me.id)) {
        const nameParts = String(me.name || "").trim().split(/\s+/).filter(Boolean);
        const member = {
          id: toMightyMemberId(me.id),
          email: me.email || null,
          firstName: me.firstName || nameParts[0] || "",
          lastName: me.lastName || nameParts.slice(1).join(" ") || "",
          source: "graphql",
          graphqlNetworkKey: key,
        };
        if (!member.email) {
          console.log(
            "[GraphQL] me returned without email (scope/privacy?) — will use Admin fallback if possible. id=",
            member.id
          );
          // Still useful for id-based Admin lookup
          return member;
        }
        console.log(
          `[GraphQL] SUCCESS source=graphql id=${member.id} email=${member.email} key=${key}`
        );
        return member;
      }

      console.log(`[GraphQL] No me payload for key=${key}`);
    } catch (err) {
      console.log(`[GraphQL] Request error key=${key}:`, err.message);
    }
  }

  return null;
}

/**
 * Fetch member profile after OAuth.
 * 1) Headless GraphQL `me` (preferred)
 * 2) JWT claims from access token
 * 3) Admin API member lookup by email / id
 */
async function resolveMember({ accessToken, subdomain, networkId, adminApiKey }) {
  // 1) GraphQL me (preferred)
  try {
    const fromGql = await fetchMemberViaGraphql({
      accessToken,
      networkId,
      subdomain,
      adminApiKey,
    });
    if (fromGql?.email) {
      return fromGql;
    }
    // GraphQL gave id but no email — fall through to Admin with id
    if (fromGql?.id && /^\d+$/.test(String(fromGql.id))) {
      try {
        const byId = await axios.get(
          `https://api.mn.co/admin/v1/networks/${encodeURIComponent(networkId)}/members/${fromGql.id}/`,
          {
            headers: adminHeaders(adminApiKey),
            timeout: 12000,
            validateStatus: () => true,
          }
        );
        if (byId.status === 200 && byId.data?.email) {
          return {
            id: byId.data.id,
            email: byId.data.email,
            firstName: byId.data.first_name || fromGql.firstName || "",
            lastName: byId.data.last_name || fromGql.lastName || "",
            source: "graphql+admin-by-id",
          };
        }
      } catch (err) {
        console.log("Admin hydrate after GraphQL failed:", err.message);
      }
    }
  } catch (err) {
    console.log("GraphQL me error:", err.message);
  }

  // 2) JWT payload (if Mighty embeds email / sub)
  const claims = decodeJwtPayload(accessToken) || {};
  const jwtEmail = claims.email || claims.preferred_username || claims.user_email || null;
  const jwtId = claims.sub || claims.user_id || claims.uid || claims.member_id || null;
  console.log(
    "[Profile] GraphQL missed; JWT claim keys=",
    Object.keys(claims).join(",") || "(none)",
    "hasEmail=",
    Boolean(jwtEmail)
  );

  // 3) Admin API by email or id
  if (jwtEmail) {
    try {
      const byEmail = await axios.get(
        `https://api.mn.co/admin/v1/networks/${encodeURIComponent(networkId)}/members/by_email`,
        {
          params: { email: jwtEmail },
          headers: adminHeaders(adminApiKey),
          timeout: 12000,
        }
      );
      if (byEmail.data?.email) {
        return {
          id: byEmail.data.id,
          email: byEmail.data.email,
          firstName: byEmail.data.first_name || "",
          lastName: byEmail.data.last_name || "",
          source: "admin-by-email",
        };
      }
    } catch (err) {
      console.log("Admin by_email failed:", err.response?.status || err.message);
    }
  }

  if (jwtId && /^\d+$/.test(String(jwtId))) {
    try {
      const byId = await axios.get(
        `https://api.mn.co/admin/v1/networks/${encodeURIComponent(networkId)}/members/${jwtId}/`,
        {
          headers: adminHeaders(adminApiKey),
          timeout: 12000,
        }
      );
      if (byId.data?.email) {
        return {
          id: byId.data.id,
          email: byId.data.email,
          firstName: byId.data.first_name || "",
          lastName: byId.data.last_name || "",
          source: "admin-by-id",
        };
      }
    } catch (err) {
      console.log("Admin by id failed:", err.response?.status || err.message);
    }
  }

  // Last resort: if JWT only has email and Admin API failed, still create Firebase user
  if (jwtEmail) {
    return {
      id: jwtId || jwtEmail,
      email: jwtEmail,
      firstName: claims.given_name || claims.first_name || "",
      lastName: claims.family_name || claims.last_name || "",
      source: "jwt-only",
    };
  }

  throw new Error(
    "Could not resolve member profile. GraphQL blocked and access token has no email claim. " +
      "Ensure Headless API is enabled or contact Mighty support."
  );
}

/**
 * Load all plans the member has access to (paginated Admin API).
 */
async function fetchMemberPlans(networkId, memberId, adminApiKey) {
  const plans = [];
  let page = 1;
  let hasMore = true;

  while (hasMore && page <= 10) {
    const res = await axios.get(
      `https://api.mn.co/admin/v1/networks/${encodeURIComponent(networkId)}/members/${memberId}/plans`,
      {
        params: { page, per_page: 100 },
        headers: adminHeaders(adminApiKey),
        timeout: 12000,
        validateStatus: () => true,
      }
    );

    if (res.status === 404) {
      console.log("Member plans 404 for", memberId);
      break;
    }
    if (res.status !== 200) {
      throw new Error(`Plan lookup HTTP ${res.status}: ${JSON.stringify(res.data).slice(0, 200)}`);
    }

    const items = extractItems(res.data);
    plans.push(...items);
    hasMore = Boolean(res.data?.links?.next) && items.length > 0;
    page += 1;
  }

  return plans;
}

async function lookupOverrideDoc(key) {
  const k = String(key || "").trim();
  if (!k) return null;
  const snap = await db.collection("planOverrides").doc(k).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() };
}

async function lookupMemberRecordById(mightyId) {
  const idStr = String(mightyId || "").trim();
  if (!idStr) return null;
  const snap = await db.collection("mightyMembers").doc(idStr).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() };
}

async function lookupMemberRecordByEmail(email) {
  const emailLc = String(email || "").trim().toLowerCase();
  if (!emailLc) return null;
  const snap = await db
    .collection("mightyMembers")
    .where("email", "==", emailLc)
    .limit(1)
    .get();
  if (snap.empty) return null;
  const docSnap = snap.docs[0];
  return { id: docSnap.id, ...docSnap.data() };
}

/**
 * Look up a sponsor's LIVE paid plan by email (or mightyId) without any Mighty network scan.
 * Reads mightyMembers (O(1) Firestore query) to find the sponsor's numeric mightyId,
 * then queries Mighty Admin API /members/{id}/plans directly (single O(1) call) when credentials
 * are available, falling back to the stored mightyMembers.plan if Admin API is unavailable.
 */
async function lookupSponsorLivePlan({ email, mightyId, networkId, adminApiKey }) {
  let rec = null;
  if (mightyId) rec = await lookupMemberRecordById(mightyId);
  if (!rec && email) rec = await lookupMemberRecordByEmail(email);
  if (!rec) return { found: false };

  const sponsorMightyId = String(rec.id || "").trim();
  let tier = String(rec.plan || "FREE").toUpperCase();
  let planName = rec.planName || "Free";
  const status = rec.status || "ACTIVE";

  if (sponsorMightyId && /^\d+$/.test(sponsorMightyId) && networkId && adminApiKey) {
    try {
      const plans = await fetchMemberPlans(networkId, sponsorMightyId, adminApiKey);
      const mapped = mapPlansToTier(plans);
      tier = mapped.tier;
      planName = mapped.planName;
    } catch (err) {
      console.log("Sponsor live plan API lookup fell back to mightyMembers:", err.message);
    }
  }

  return {
    found: true,
    email: String(rec.email || email || "").toLowerCase(),
    mightyId: sponsorMightyId,
    tier,
    status,
    planName,
  };
}

/**
 * Resolve final plan using the unified planOverrideResolver:
 * Mighty Admin API -> planOverrides (email first, then mightyId; spouse follows sponsor's live plan).
 */
async function resolveUserPlan(networkId, member, adminApiKey) {
  let ownTier = "FREE";
  let ownPlanName = "Free";
  let ownSource = "default";

  try {
    if (member.id && /^\d+$/.test(String(member.id))) {
      const plans = await fetchMemberPlans(networkId, member.id, adminApiKey);
      const mapped = mapPlansToTier(plans);
      ownTier = mapped.tier;
      ownPlanName = mapped.planName;
      ownSource = "admin-api";
      console.log(
        "Plans for member",
        member.id,
        ":",
        plans.map((p) => p.name).join(", ") || "(none)",
        "->",
        ownTier
      );
    }
  } catch (err) {
    console.error("Plan lookup failed:", err.message);
    ownSource = "default-after-error";
  }

  try {
    const resolved = await resolvePlanWithLookup({
      email: member.email || "",
      mightyId: member.id ? String(member.id) : "",
      memberStatus: member.status || "",
      ownPlan: { tier: ownTier, planName: ownPlanName, planSource: ownSource },
      lookupOverride: lookupOverrideDoc,
      lookupMemberById: lookupMemberRecordById,
      lookupSponsor: ({ email, mightyId }) =>
        lookupSponsorLivePlan({ email, mightyId, networkId, adminApiKey }),
      config: PAID_PLAN_CONFIG,
    });
    return {
      tier: resolved.plan,
      planName: resolved.planName,
      planSource: resolved.planSource,
      reason: resolved.reason,
    };
  } catch (err) {
    console.log("Override resolver skipped:", err.message);
    return { tier: ownTier, planName: ownPlanName, planSource: ownSource, reason: "none" };
  }
}

/**
 * Read alwaysOpenGifts/{mightyId} (server-only).
 * Fail-safe: if the read fails, return false so sign-in never breaks.
 */
async function readAlwaysOpenGift(mightyId) {
  const idStr = String(mightyId || "").trim();
  if (!idStr) return false;
  try {
    const snap = await db.collection("alwaysOpenGifts").doc(idStr).get();
    return Boolean(snap.exists && snap.data()?.gift === true);
  } catch (err) {
    console.log("[alwaysOpenGifts] read failed, defaulting aoGift=false:", err.message);
    return false;
  }
}

/**
 * Keep affiliates/{uid}.status in sync with plan and Always Open gift flag.
 * PRO / PLATINUM / aoGift -> "active" (unless member is suspended/banned/archived/PAST_DUE).
 * Gift-only members keep plan = "FREE".
 * Associates never toggle status manually.
 */
async function syncAffiliateStatusForUid(firebaseUid, tier, planName, { aoGift = false, memberStatus = "" } = {}) {
  if (!firebaseUid) return;
  const ref = db.collection("affiliates").doc(firebaseUid);
  const snap = await ref.get();
  if (!snap.exists) return;

  const status = computeAffiliateStatus(tier, aoGift, memberStatus);
  const plan =
    tier === "PLATINUM" || tier === "PRO" || tier === "FREE" ? tier : "FREE";
  await ref.set(
    {
      status,
      plan,
      planSnapshot: planName || tier || "Free",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: "system:plan-sync",
    },
    { merge: true }
  );
  console.log(`[affiliates] status sync uid=${firebaseUid} -> ${status} (plan=${plan}, aoGift=${Boolean(aoGift)})`);
}

async function upsertFirebaseUser(member, tier, planName, { aoGift = false, memberStatus = "" } = {}) {
  let firebaseUser;
  try {
    firebaseUser = await admin.auth().getUserByEmail(member.email);
  } catch {
    firebaseUser = await admin.auth().createUser({
      email: member.email,
      displayName: `${member.firstName || ""} ${member.lastName || ""}`.trim() || undefined,
      emailVerified: true,
    });
  }

  const effectiveGift = isDeniedStatus(memberStatus) ? false : Boolean(aoGift);
  const claims = {
    plan: tier,
    planName,
    mightyId: String(member.id),
    aoGift: effectiveGift,
  };

  await admin.auth().setCustomUserClaims(firebaseUser.uid, claims);

  await db.collection("users").doc(firebaseUser.uid).set(
    {
      email: member.email,
      plan: tier,
      planName,
      mightyId: String(member.id),
      firstName: member.firstName || "",
      lastName: member.lastName || "",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  await db.collection("mightyMembers").doc(String(member.id)).set(
    {
      email: member.email,
      firebaseUid: firebaseUser.uid,
      plan: tier,
      planName,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  // Affiliate personalization status follows plan and Always Open gift automatically
  try {
    await syncAffiliateStatusForUid(firebaseUser.uid, tier, planName, {
      aoGift: effectiveGift,
      memberStatus,
    });
  } catch (err) {
    console.log("[affiliates] status sync skipped:", err.message);
  }

  return firebaseUser;
}

// ─── 1. LOGIN ──────────────────────────────────────────────────────────────
exports.mightyLogin = onRequest(
  { secrets: [MIGHTY_CLIENT_ID, MIGHTY_SUBDOMAIN], cors: true },
  (req, res) => {
    const subdomain = MIGHTY_SUBDOMAIN.value();
    const clientId = MIGHTY_CLIENT_ID.value();
    const redirectUri = allowedAppRedirect(req.query.redirect_uri);
    if (!redirectUri) {
      return res.status(400).send("Invalid redirect");
    }

    const stateString = Buffer.from(
      JSON.stringify({ redirectUri, nonce: Date.now() })
    ).toString("base64url");

    const authUrl =
      `https://${subdomain}.mn.co/oauth/authorize` +
      `?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(BRIDGE_CALLBACK_URL)}` +
      `&response_type=code` +
      `&scope=${encodeURIComponent("read:userinfo")}` +
      `&state=${stateString}`;

    res.redirect(authUrl);
  }
);

// ─── 2. CALLBACK ───────────────────────────────────────────────────────────
exports.mightyCallback = onRequest(
  {
    secrets: [
      MIGHTY_CLIENT_ID,
      MIGHTY_CLIENT_SECRET,
      MIGHTY_SUBDOMAIN,
      MIGHTY_NETWORK_ID,
      MIGHTY_ADMIN_API_KEY,
    ],
    cors: true,
  },
  async (req, res) => {
    try {
      const code = req.query.code;
      const state = req.query.state;
      const oauthError = req.query.error;

      if (oauthError) {
        return res.status(400).send(`OAuth error: ${oauthError}`);
      }
      if (!code) {
        return res.status(400).send("Missing authorization code");
      }

      let appRedirectUri = DEFAULT_APP_REDIRECT;
      if (state) {
        try {
          const raw = String(state).replace(/-/g, "+").replace(/_/g, "/");
          const padded = raw + "=".repeat((4 - (raw.length % 4)) % 4);
          const decoded = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
          if (decoded.redirectUri) appRedirectUri = decoded.redirectUri;
        } catch (e) {
          console.log("State decode warning:", e.message);
        }
      }

      const safeRedirect = allowedAppRedirect(appRedirectUri);
      if (!safeRedirect) {
        return res.status(400).send("Invalid redirect");
      }
      appRedirectUri = safeRedirect;

      const subdomain = MIGHTY_SUBDOMAIN.value();
      const networkId = normalizeNetworkId(MIGHTY_NETWORK_ID.value()) || subdomain;
      const adminApiKey = MIGHTY_ADMIN_API_KEY.value();

      // Token exchange
      const tokenRes = await axios.post(
        `https://${subdomain}.mn.co/oauth/token`,
        new URLSearchParams({
          grant_type: "authorization_code",
          client_id: MIGHTY_CLIENT_ID.value(),
          client_secret: MIGHTY_CLIENT_SECRET.value(),
          redirect_uri: BRIDGE_CALLBACK_URL,
          code: String(code),
        }),
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": USER_AGENT,
            Accept: "application/json",
          },
          validateStatus: () => true,
          timeout: 15000,
        }
      );

      if (tokenRes.status !== 200 || !tokenRes.data?.access_token) {
        console.error("Token exchange failed:", tokenRes.status, tokenRes.data);
        throw new Error("Token exchange failed");
      }

      const accessToken = tokenRes.data.access_token;

      // Real member profile (no hardcoding)
      const member = await resolveMember({
        accessToken,
        subdomain,
        networkId,
        adminApiKey,
      });

      if (!member.email) {
        throw new Error("Member profile missing email");
      }

      console.log("Resolved member:", member.email, "id:", member.id, "via", member.source);

      const { tier, planName, planSource } = await resolveUserPlan(
        networkId,
        member,
        adminApiKey
      );
      console.log("Plan:", tier, planName, "source:", planSource);

      const rawGift = await readAlwaysOpenGift(member.id);
      const aoGift = isDeniedStatus(member.status) ? false : rawGift;

      const firebaseUser = await upsertFirebaseUser(member, tier, planName, {
        aoGift,
        memberStatus: member.status || "",
      });

      const customToken = await admin.auth().createCustomToken(firebaseUser.uid, {
        plan: tier,
        planName,
        mightyId: String(member.id),
        aoGift,
      });

      // Preserve existing query string on app redirect if present
      const sep = appRedirectUri.includes("?") ? "&" : "?";
      const finalRedirect = `${appRedirectUri}${sep}token=${encodeURIComponent(customToken)}`;
      return res.redirect(finalRedirect);
    } catch (error) {
      console.error("Callback Error:", error.message);
      res.status(500).send("Authentication failed. Please contact support.");
    }
  }
);

async function loadOverrideDocs(keys) {
  const found = [];
  const seen = new Set();
  for (const key of keys.filter(Boolean)) {
    if (seen.has(key)) continue;
    seen.add(key);
    const snap = await db.collection("planOverrides").doc(key).get();
    if (snap.exists) found.push({ id: snap.id, ...snap.data() });
  }
  return found;
}

/**
 * Tiny collection — scan locally so we never add a Mighty API call
 * or extra composite index just to find spouse dependents.
 */
async function findOverridesForSponsor({ email, mightyId }) {
  const emailLc = String(email || "").toLowerCase();
  const idStr = String(mightyId || "");
  if (!emailLc && !idStr) return [];

  const snap = await db.collection("planOverrides").get();
  const matches = [];
  for (const docSnap of snap.docs) {
    const data = docSnap.data() || {};
    if (data.active === false) continue;
    const sponsor = String(data.sponsorEmail || "").toLowerCase();
    const sponsorId = String(data.sponsorMightyId || "");
    if ((emailLc && sponsor === emailLc) || (idStr && sponsorId && sponsorId === idStr)) {
      matches.push({ id: docSnap.id, ...data });
    }
  }
  return matches;
}

async function flagOverrideForReview(override, fields) {
  await db.collection("planOverrides").doc(override.id).set(
    {
      reviewStatus: "needs_review",
      reviewReason: fields.reviewReason || "",
      reviewEventType: fields.eventType || "",
      sponsorPlanBefore: fields.planBefore || "",
      sponsorPlanAfter: fields.planAfter || "",
      reviewFlaggedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

async function writePlanChangeEvent(entry) {
  await db.collection("planChangeEvents").add({
    ...entry,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function notifyHosts(entry) {
  await db.collection("hostNotifications").add({
    ...entry,
    read: false,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

// ─── 3. WEBHOOK ────────────────────────────────────────────────────────────
exports.mightyWebhook = onRequest(
  {
    secrets: [MIGHTY_WEBHOOK_SECRET, MIGHTY_ADMIN_API_KEY, MIGHTY_NETWORK_ID, MIGHTY_SUBDOMAIN],
    cors: true,
  },
  async (req, res) => {
    const provided =
      req.headers.authorization ||
      req.headers["x-webhook-secret"] ||
      req.query.secret ||
      "";

    const expected = MIGHTY_WEBHOOK_SECRET.value();
    if (!expected || !String(provided).includes(expected)) {
      return res.status(403).send("Unauthorized");
    }

    try {
      const body = req.body || {};
      const payload = body.payload || body.data || body;
      const eventType = webhookEventType(body, payload);

      // Mighty webhook shapes vary by event; try common id fields
      const mightyMemberId = String(
        payload.member_id ||
          payload.user_id ||
          payload.member?.id ||
          payload.user?.id ||
          payload.id ||
          ""
      );

      const emailHint = String(
        payload.email || payload.member?.email || payload.user?.email || ""
      ).toLowerCase();

      if (!mightyMemberId || mightyMemberId === "undefined") {
        console.log("Webhook missing member id:", JSON.stringify(body).slice(0, 500));
        return res.status(200).send("OK – no member id");
      }

      const memberDoc = await db.collection("mightyMembers").doc(mightyMemberId).get();
      const memberData = memberDoc.exists ? memberDoc.data() || {} : {};
      const firebaseUid = memberData.firebaseUid || null;
      const email = String(memberData.email || emailHint || "").toLowerCase();
      const previousTier = String(memberData.plan || "FREE").toUpperCase();

      const networkId =
        normalizeNetworkId(MIGHTY_NETWORK_ID.value()) || MIGHTY_SUBDOMAIN.value();
      const adminApiKey = MIGHTY_ADMIN_API_KEY.value();

      const { tier, planName, planSource } = await resolveWebhookPlan({
        eventType,
        payload,
        fetchPlans: () => fetchMemberPlans(networkId, mightyMemberId, adminApiKey),
        onError: (e) => console.error("Webhook plan lookup failed:", e.message),
      });

      const memberStatusFromPayload = isMemberGoneEvent(eventType)
        ? "BANNED"
        : String(payload.member?.status || payload.user?.status || payload.membership_status || "");

      const sponsorLive = {
        found: true,
        email,
        mightyId: mightyMemberId,
        tier,
        status: memberStatusFromPayload || "ACTIVE",
        planName,
      };

      // Recompute any linked spouse overrides using the unified resolver so spouses
      // follow sponsor upgrades/downgrades immediately without signing in.
      // Never write to planOverrides from code.
      const linked = await findOverridesForSponsor({
        email,
        mightyId: mightyMemberId,
      });

      let spousesUpdated = 0;
      for (const override of linked) {
        if (normalizeOverrideReason(override.reason) !== "spouse") continue;
        const spouseEmail = String(override.email || override.id || "").trim().toLowerCase();
        const spouseMember = await lookupMemberRecordByEmail(spouseEmail);
        const spouseMightyId = spouseMember ? String(spouseMember.id) : "";
        const spouseUid = spouseMember ? spouseMember.firebaseUid || null : null;

        let spouseOwnTier = "FREE";
        let spouseOwnPlanName = "Free";
        if (spouseMightyId && /^\d+$/.test(spouseMightyId)) {
          try {
            const spousePlans = await fetchMemberPlans(networkId, spouseMightyId, adminApiKey);
            const mappedSpouse = mapPlansToTier(spousePlans);
            spouseOwnTier = mappedSpouse.tier;
            spouseOwnPlanName = mappedSpouse.planName;
          } catch (err) {
            console.log("Spouse own-plan lookup failed:", err.message);
          }
        }

        const resolvedSpouse = await resolvePlanWithLookup({
          email: spouseEmail,
          mightyId: spouseMightyId,
          memberStatus: spouseMember?.status || "",
          ownPlan: { tier: spouseOwnTier, planName: spouseOwnPlanName, planSource: "admin-api" },
          lookupOverride: async (k) => (k === override.id ? override : lookupOverrideDoc(k)),
          lookupMemberById: lookupMemberRecordById,
          lookupSponsor: async () => sponsorLive,
          config: PAID_PLAN_CONFIG,
        });

        if (spouseUid) {
          const spouseGiftRaw = await readAlwaysOpenGift(spouseMightyId);
          const spouseGift = isDeniedStatus(spouseMember?.status) ? false : spouseGiftRaw;
          await admin.auth().setCustomUserClaims(spouseUid, {
            plan: resolvedSpouse.plan,
            planName: resolvedSpouse.planName,
            mightyId: spouseMightyId,
            aoGift: spouseGift,
          });
          await db.collection("users").doc(spouseUid).set(
            {
              plan: resolvedSpouse.plan,
              planName: resolvedSpouse.planName,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          try {
            await syncAffiliateStatusForUid(spouseUid, resolvedSpouse.plan, resolvedSpouse.planName, {
              aoGift: spouseGift,
              memberStatus: spouseMember?.status || "",
            });
          } catch (err) {
            console.log("[affiliates] spouse webhook plan sync skipped:", err.message);
          }
        }

        if (spouseMightyId) {
          await db.collection("mightyMembers").doc(spouseMightyId).set(
            {
              plan: resolvedSpouse.plan,
              planName: resolvedSpouse.planName,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        spousesUpdated += 1;
        console.log(
          `Webhook recomputed spouse ${spouseEmail} (sponsor ${email || mightyMemberId} -> ${tier}) -> ${resolvedSpouse.plan} (${resolvedSpouse.reason})`
        );
      }

      // Resolve the webhook subject's own effective plan via the unified resolver
      // (admin/exception stays permanent unless banned/suspended/archived; spouse follows sponsor).
      const resolvedSubject = await resolvePlanWithLookup({
        email,
        mightyId: mightyMemberId,
        memberStatus: memberStatusFromPayload,
        ownPlan: { tier, planName, planSource },
        lookupOverride: lookupOverrideDoc,
        lookupMemberById: lookupMemberRecordById,
        lookupSponsor: ({ email: spEmail, mightyId: spId }) =>
          lookupSponsorLivePlan({ email: spEmail, mightyId: spId, networkId, adminApiKey }),
        config: PAID_PLAN_CONFIG,
      });

      const effectiveTier = resolvedSubject.plan;
      const effectivePlanName = resolvedSubject.planName;

      await writePlanChangeEvent({
        eventType: eventType || "unknown",
        mightyMemberId,
        email: email || "",
        planBefore: previousTier,
        planAfter: effectiveTier,
        planName: effectivePlanName,
        planSource: resolvedSubject.planSource,
        spousesUpdated,
        knownMember: memberDoc.exists,
      });

      if (!memberDoc.exists) {
        console.log(`No Firebase record for Mighty member ${mightyMemberId}`);
        return res.status(200).send("OK - unknown member");
      }

      const subjectGiftRaw = await readAlwaysOpenGift(mightyMemberId);
      const subjectGift = isDeniedStatus(memberStatusFromPayload) ? false : subjectGiftRaw;

      if (firebaseUid) {
        await admin.auth().setCustomUserClaims(firebaseUid, {
          plan: effectiveTier,
          planName: effectivePlanName,
          mightyId: mightyMemberId,
          aoGift: subjectGift,
        });
      }

      await db.collection("mightyMembers").doc(mightyMemberId).set(
        {
          plan: effectiveTier,
          planName: effectivePlanName,
          ...(memberStatusFromPayload ? { status: memberStatusFromPayload } : {}),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      if (firebaseUid) {
        await db.collection("users").doc(firebaseUid).set(
          {
            plan: effectiveTier,
            planName: effectivePlanName,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        try {
          await syncAffiliateStatusForUid(firebaseUid, effectiveTier, effectivePlanName, {
            aoGift: subjectGift,
            memberStatus: memberStatusFromPayload,
          });
        } catch (err) {
          console.log("[affiliates] webhook plan sync skipped:", err.message);
        }
      }

      console.log(
        `Webhook updated ${mightyMemberId} (${email || "?"}) -> ${effectiveTier} (spousesUpdated=${spousesUpdated})`
      );
      res.status(200).send("OK");
    } catch (error) {
      console.error("Webhook error:", error);
      res.status(500).send("Error");
    }
  }
);

// ─── 3b. SERVER-TO-SERVER READ-ONLY PLAN OVERRIDE RESOLVER ──────────────────
/**
 * POST /resolvePlanOverride
 * Authenticated with Authorization: Bearer <PLAN_RESOLVER_SECRET>.
 * Never called from a browser (cors: false). Read-only.
 * Request JSON:  { email?: string, mightyId?: string, memberStatus?: string }
 * Response JSON: { plan: "FREE"|"PRO"|"PLATINUM", reason: "admin"|"exception"|"spouse"|"none"|"member_denied" }
 */
exports.resolvePlanOverride = onRequest(
  {
    secrets: [PLAN_RESOLVER_SECRET, MIGHTY_ADMIN_API_KEY, MIGHTY_NETWORK_ID, MIGHTY_SUBDOMAIN],
    cors: false,
  },
  async (req, res) => {
    try {
      const networkId =
        normalizeNetworkId(MIGHTY_NETWORK_ID.value()) || MIGHTY_SUBDOMAIN.value();
      const adminApiKey = MIGHTY_ADMIN_API_KEY.value();

      const out = await handleResolvePlanOverrideRequest({
        method: req.method,
        headers: req.headers || {},
        body: req.body || {},
        expectedSecret: PLAN_RESOLVER_SECRET.value(),
        resolve: ({ email, mightyId, memberStatus }) =>
          resolvePlanWithLookup({
            email,
            mightyId,
            memberStatus,
            ownPlan: { tier: "FREE", planName: "Free", planSource: "resolver-endpoint" },
            lookupOverride: lookupOverrideDoc,
            lookupMemberById: lookupMemberRecordById,
            lookupSponsor: ({ email: spEmail, mightyId: spId }) =>
              lookupSponsorLivePlan({ email: spEmail, mightyId: spId, networkId, adminApiKey }),
            config: PAID_PLAN_CONFIG,
          }),
      });

      res.set("Cache-Control", "no-store");
      return res.status(out.status).json(out.body);
    } catch (error) {
      console.error("resolvePlanOverride error:", error.message);
      return res.status(500).json({ error: "internal_error" });
    }
  }
);

// ─── 3c. ALWAYS OPEN GIFT SYNC (SERVER-TO-SERVER) ──────────────────────────
/**
 * POST /syncAlwaysOpenGifts
 * Auth: Authorization: Bearer <TNV_AO_GIFT_SYNC_SECRET> (cors: false)
 * Request: { mode: "upsert"|"remove"|"full", gifts: [{ mightyId, email? }] } (max 500)
 * Response: { ok: true, upserted, removed, affiliatesUpdated, unmatchedMightyIds }
 */
exports.syncAlwaysOpenGifts = onRequest(
  {
    secrets: [TNV_AO_GIFT_SYNC_SECRET, MIGHTY_ADMIN_API_KEY, MIGHTY_NETWORK_ID, MIGHTY_SUBDOMAIN],
    cors: false,
  },
  async (req, res) => {
    try {
      const networkId =
        normalizeNetworkId(MIGHTY_NETWORK_ID.value()) || MIGHTY_SUBDOMAIN.value();
      const adminApiKey = MIGHTY_ADMIN_API_KEY.value();

      const syncAffiliateForMightyId = async (mightyId, isGiftNow) => {
        const affSnap = await db.collection("affiliates").where("mightyId", "==", mightyId).get();
        if (affSnap.empty) return { matched: false, updated: 0 };

        const memberRec = await lookupMemberRecordById(mightyId);
        const memberStatus = String(memberRec?.status || "");
        const memberEmail = String(memberRec?.email || "").trim().toLowerCase();
        const firebaseUid = memberRec?.firebaseUid || null;

        let resolvedPlan = String(memberRec?.plan || "FREE").toUpperCase();
        let resolvedPlanName = memberRec?.planName || "Free";

        if (!isGiftNow) {
          let ownTier = resolvedPlan;
          let ownPlanName = resolvedPlanName;
          if (/^\d+$/.test(mightyId) && networkId && adminApiKey) {
            try {
              const plans = await fetchMemberPlans(networkId, mightyId, adminApiKey);
              const mapped = mapPlansToTier(plans);
              ownTier = mapped.tier;
              ownPlanName = mapped.planName;
            } catch (err) {
              console.log("[syncAlwaysOpenGifts] Admin API plan recheck fell back to mightyMembers:", err.message);
            }
          }
          const resolved = await resolvePlanWithLookup({
            email: memberEmail,
            mightyId,
            memberStatus,
            ownPlan: { tier: ownTier, planName: ownPlanName, planSource: "sync-always-open-gifts" },
            lookupOverride: lookupOverrideDoc,
            lookupMemberById: lookupMemberRecordById,
            lookupSponsor: ({ email: spEmail, mightyId: spId }) =>
              lookupSponsorLivePlan({ email: spEmail, mightyId: spId, networkId, adminApiKey }),
            config: PAID_PLAN_CONFIG,
          });
          resolvedPlan = resolved.plan;
          resolvedPlanName = resolved.planName;
        }

        const effectiveGift = isDeniedStatus(memberStatus) ? false : Boolean(isGiftNow);
        const nextStatus = computeAffiliateStatus(resolvedPlan, effectiveGift, memberStatus);

        let updated = 0;
        for (const docSnap of affSnap.docs) {
          await docSnap.ref.set(
            {
              status: nextStatus,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedBy: "system:ao-gift-sync",
            },
            { merge: true }
          );
          updated += 1;
        }

        if (firebaseUid) {
          try {
            await admin.auth().setCustomUserClaims(firebaseUid, {
              plan: resolvedPlan,
              planName: resolvedPlanName,
              mightyId,
              aoGift: effectiveGift,
            });
          } catch (err) {
            console.log("[syncAlwaysOpenGifts] claims refresh skipped:", err.message);
          }
        }

        return { matched: true, updated };
      };

      const out = await handleSyncAlwaysOpenGiftsRequest({
        method: req.method,
        headers: req.headers || {},
        body: req.body || {},
        expectedSecret: TNV_AO_GIFT_SYNC_SECRET.value(),
        applySync: async ({ mode, gifts }) => {
          let upserted = 0;
          let removed = 0;
          let affiliatesUpdated = 0;
          const unmatchedSet = new Set();

          if (mode === "upsert") {
            for (const g of gifts) {
              await db.collection("alwaysOpenGifts").doc(g.mightyId).set(
                {
                  gift: true,
                  source: "always-open",
                  ...(g.email ? { email: g.email } : {}),
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
              upserted += 1;
              const r = await syncAffiliateForMightyId(g.mightyId, true);
              affiliatesUpdated += r.updated;
              if (!r.matched) unmatchedSet.add(g.mightyId);
            }
          } else if (mode === "remove") {
            for (const g of gifts) {
              await db.collection("alwaysOpenGifts").doc(g.mightyId).delete();
              removed += 1;
              const r = await syncAffiliateForMightyId(g.mightyId, false);
              affiliatesUpdated += r.updated;
              if (!r.matched) unmatchedSet.add(g.mightyId);
            }
          } else if (mode === "full") {
            const existingSnap = await db.collection("alwaysOpenGifts").get();
            const keep = new Set(gifts.map((g) => g.mightyId));

            for (const g of gifts) {
              await db.collection("alwaysOpenGifts").doc(g.mightyId).set(
                {
                  gift: true,
                  source: "always-open",
                  ...(g.email ? { email: g.email } : {}),
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
              upserted += 1;
              const r = await syncAffiliateForMightyId(g.mightyId, true);
              affiliatesUpdated += r.updated;
              if (!r.matched) unmatchedSet.add(g.mightyId);
            }

            for (const docSnap of existingSnap.docs) {
              if (keep.has(docSnap.id)) continue;
              await docSnap.ref.delete();
              removed += 1;
              const r = await syncAffiliateForMightyId(docSnap.id, false);
              affiliatesUpdated += r.updated;
              if (!r.matched) unmatchedSet.add(docSnap.id);
            }
          }

          return {
            upserted,
            removed,
            affiliatesUpdated,
            unmatchedMightyIds: [...unmatchedSet],
          };
        },
      });

      res.set("Cache-Control", "no-store");
      return res.status(out.status).json(out.body);
    } catch (error) {
      console.error("syncAlwaysOpenGifts error:", error.message);
      return res.status(500).json({ error: "internal_error" });
    }
  }
);

// ─── 3d. AFFILIATE LOOKUP BY MIGHTY ID (SERVER-TO-SERVER) ──────────────────
/**
 * POST /lookupAffiliateByMightyId
 * Auth: Authorization: Bearer <TNV_AFFILIATE_LOOKUP_SECRET> (cors: false)
 * Request: { mightyIds: ["123", ...] } (max 200) OR { affiliateId: "<uid>", mightyId: "123" }
 * Response: { results: [{ mightyId, found, affiliateId, legalShieldUsername, affiliateStatus, plan, planReason, aoGift, matchCount, eligible, affiliateIds? }] }
 * Never returns email, phone, photoUrl, or corporateUsername.
 */
exports.lookupAffiliateByMightyId = onRequest(
  {
    secrets: [TNV_AFFILIATE_LOOKUP_SECRET, MIGHTY_ADMIN_API_KEY, MIGHTY_NETWORK_ID, MIGHTY_SUBDOMAIN],
    cors: false,
  },
  async (req, res) => {
    try {
      const networkId =
        normalizeNetworkId(MIGHTY_NETWORK_ID.value()) || MIGHTY_SUBDOMAIN.value();
      const adminApiKey = MIGHTY_ADMIN_API_KEY.value();

      const buildRowForMatches = async (mightyId, matches) => {
        const [memberRec, aoGift] = await Promise.all([
          lookupMemberRecordById(mightyId),
          readAlwaysOpenGift(mightyId),
        ]);
        const memberStatus = String(memberRec?.status || "");
        const memberEmail = String(memberRec?.email || "").trim().toLowerCase();
        const ownTier = String(memberRec?.plan || "FREE").toUpperCase();
        const ownPlanName = memberRec?.planName || "Free";

        const resolved = await resolvePlanWithLookup({
          email: memberEmail,
          mightyId,
          memberStatus,
          ownPlan: { tier: ownTier, planName: ownPlanName, planSource: "mightyMembers" },
          lookupOverride: lookupOverrideDoc,
          lookupMemberById: lookupMemberRecordById,
          lookupSponsor: ({ email: spEmail, mightyId: spId }) =>
            lookupSponsorLivePlan({ email: spEmail, mightyId: spId, networkId, adminApiKey }),
          config: PAID_PLAN_CONFIG,
        });

        return formatLookupResult({
          mightyId,
          matches,
          plan: resolved.plan,
          planReason: mapPlanReasonForLookup(resolved),
          aoGift,
          memberStatus,
        });
      };

      const out = await handleLookupAffiliateByMightyIdRequest({
        method: req.method,
        headers: req.headers || {},
        body: req.body || {},
        expectedSecret: TNV_AFFILIATE_LOOKUP_SECRET.value(),
        lookupMany: async (mightyIds) => {
          const results = [];
          for (const id of mightyIds) {
            const snap = await db.collection("affiliates").where("mightyId", "==", id).get();
            const matches = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
            results.push(await buildRowForMatches(id, matches));
          }
          return results;
        },
        lookupPinned: async ({ affiliateId, mightyId }) => {
          const snap = await db.collection("affiliates").doc(affiliateId).get();
          const data = snap.exists ? snap.data() || {} : null;
          const matches =
            data && String(data.mightyId || "").trim() === mightyId
              ? [{ id: snap.id, ...data }]
              : [];
          return buildRowForMatches(mightyId, matches);
        },
      });

      res.set("Cache-Control", "no-store");
      return res.status(out.status).json(out.body);
    } catch (error) {
      console.error("lookupAffiliateByMightyId error:", error.message);
      return res.status(500).json({ error: "internal_error" });
    }
  }
);

// ─── 4. PUBLIC AFFILIATE LOOKUP (replaces Google Apps Script) ──────────────
/**
 * GET /getAffiliate?username=LEGALSHIELDUSERNAME
 *    also accepts ?link= / ?ref= / ?affiliate= for landing-page parity
 *
 * Returns public-safe fields only for active profiles:
 *   { found: true, fullName, phone, email, corporateUsername, status,
 *     plan: "free"|"pro"|"platinum", photoUrl?, hubLinks? }
 * photoUrl and hubLinks are included when plan is "pro" or "platinum" and URLs are https.
 * Callers that ignore new fields keep working.
 * or { found: false }
 *
 * Public clients must never read the affiliates collection directly.
 */

function publicPlanFromAffiliate(data) {
  const explicit = String(data.plan || "").trim().toUpperCase();
  if (explicit === "PLATINUM" || explicit === "PRO" || explicit === "FREE") {
    return explicit.toLowerCase();
  }
  const snap = String(data.planSnapshot || "").toLowerCase();
  if (snap.includes("platinum")) return "platinum";
  if (snap.includes("pro access") || /\bpro\b/.test(snap)) return "pro";
  // Paid but unproven Platinum — never grant hub/photo during migration.
  if (data.status === "active") return "pro";
  return "free";
}

function publicPhotoUrl(data, plan) {
  if (plan !== "pro" && plan !== "platinum") return null;
  const url = String(data.photoUrl || "").trim();
  if (!/^https:\/\//i.test(url) || url.length > 2048) return null;
  return url;
}

const HUB_LINK_KINDS = new Set([
  "instagram",
  "facebook",
  "linkedin",
  "youtube",
  "tiktok",
  "x",
  "website",
  "other",
]);

function publicHubLinks(data, plan) {
  if ((plan !== "pro" && plan !== "platinum") || !Array.isArray(data.hubLinks)) return null;
  const out = [];
  const seen = new Set();
  for (const item of data.hubLinks) {
    if (!item || typeof item !== "object") continue;
    const url = String(item.url || "").trim();
    if (!/^https:\/\//i.test(url) || url.length > 2048) continue;
    try {
      const host = new URL(url).hostname;
      if (!host || host === "localhost") continue;
    } catch {
      continue;
    }
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const kind = HUB_LINK_KINDS.has(item.kind) ? item.kind : "website";
    const label = String(item.label || "Link")
      .replace(/[<>]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 40) || "Link";
    out.push({ kind, label, url });
    if (out.length >= 8) break;
  }
  return out.length ? out : null;
}

exports.getAffiliate = onRequest(
  {
    cors: true,
    // Public HTTPS endpoint (landing pages call this unauthenticated).
    // After deploy, if 403: grant allUsers Cloud Run Invoker on this function.
  },
  async (req, res) => {
    // Only GET (and HEAD for health probes)
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return res.status(405).json({ found: false, error: "Method not allowed" });
    }

    try {
      const raw =
        req.query.username ||
        req.query.link ||
        req.query.ref ||
        req.query.affiliate ||
        "";

      const username = String(raw).trim();
      if (!username) {
        return res.status(200).json({ found: false });
      }

      const affiliate = await findActiveAffiliateByUsername(username);
      if (!affiliate) {
        return res.status(200).json({ found: false });
      }

      const data = affiliate;
      const plan = publicPlanFromAffiliate(data);
      const payload = {
        found: true,
        fullName: data.fullName || "",
        phone: data.phone || "",
        email: data.email || "",
        corporateUsername: data.corporateUsername || null,
        status: data.status || "active",
        plan,
      };
      const photoUrl = publicPhotoUrl(data, plan);
      if (photoUrl) payload.photoUrl = photoUrl;
      const hubLinks = publicHubLinks(data, plan);
      if (hubLinks) payload.hubLinks = hubLinks;
      return res.status(200).json(payload);
    } catch (error) {
      console.error("[getAffiliate] error:", error);
      // Fail closed for public personalization (landing stays generic)
      return res.status(200).json({ found: false });
    }
  }
);

// ─── 5. AFTER-THE-MEETING TAKE (feedback.wearetnv.com) ──────────────────────
// Public POST. Looks up the associate by Username, then Admin-SDK writes:
//   users/{uid}/meetingTakes/{takeId}
//   users/{uid}/notifications/{feedback_takeId}
// Hub inbox (not built yet) will read notifications. Prospect never reads affiliates.

const TAKE_ANSWER_KEYS = [
  "clarity",
  "want",
  "stoodOut",
  "lawyer",
  "identity",
  "will",
  "business",
  "opportunity",
];
const TAKE_ANSWER_VALUES = {
  clarity: ["clear", "mixed", "lost"],
  want: ["legal", "id", "will", "business", "opportunity", "both", "feedback"],
  stoodOut: ["legal", "id", "will", "income", "team", "other"],
  lawyer: ["yes", "not_really", "handle_myself"],
  identity: ["protected", "havent_thought", "worried"],
  will: ["yes", "in_progress", "no"],
  business: ["yes", "no"],
  opportunity: ["yes", "curious", "product_only"],
};
const TAKE_MEETS = ["virtual", "room", "replay"];
const TAKE_HOTTEST = ["legal", "id", "will", "business", "opportunity", "both", "feedback"];
const VALUE_PLANS = ["family", "id", "business", "income", "unsure"];

function clipStr(raw, max) {
  return String(raw || "").trim().slice(0, max);
}

function sanitizeTakeId(raw) {
  const id = String(raw || "").trim();
  if (/^[A-Za-z0-9_-]{8,80}$/.test(id)) return id;
  return null;
}

function pickAnswers(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const key of TAKE_ANSWER_KEYS) {
    const allowed = TAKE_ANSWER_VALUES[key];
    const value = String(src[key] || "");
    if (allowed.includes(value)) out[key] = value;
  }
  out.likedBest = clipStr(src.likedBest, 1000);
  out.clarityNote = clipStr(src.clarityNote, 1000);
  const wantList = Array.isArray(src.wants) ? src.wants : src.want ? [src.want] : [];
  out.wants = wantList
    .map((id) => String(id || ""))
    .filter((id) => TAKE_HOTTEST.includes(id))
    .slice(0, 8);
  out.valuePlans = (Array.isArray(src.valuePlans) ? src.valuePlans : [])
    .map((id) => String(id || ""))
    .filter((id) => VALUE_PLANS.includes(id))
    .slice(0, 8);
  return out;
}

function pickScoreMap(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const key of TAKE_HOTTEST) {
    const n = Number(src[key]);
    if (Number.isFinite(n) && n >= 0 && n <= 4) out[key] = n;
  }
  return out;
}

function pickIdList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((id) => String(id || ""))
    .filter((id) => TAKE_HOTTEST.includes(id))
    .slice(0, 8);
}

function interestLabel(id) {
  return (
    {
      legal: "legal coverage",
      id: "ID theft protection",
      will: "getting a will done",
      business: "small business coverage",
      opportunity: "the opportunity",
      both: "coverage and becoming an associate",
      feedback: "just sharing their take",
    }[id] || id
  );
}

function notificationCopy({ vName, hottest, also, comment, likedBest }) {
  const who = clipStr(vName, 80) || "Someone";
  const title = `${who} finished their take`;
  const bits = [];
  if (hottest === "feedback") bits.push("Just sharing feedback — not ready to start.");
  else if (hottest) bits.push(`They want: ${interestLabel(hottest)}.`);
  if (Array.isArray(also) && also.length) {
    bits.push(`Also: ${also.map(interestLabel).join(", ")}.`);
  }
  const liked = clipStr(likedBest, 1000);
  if (liked) bits.push(`Liked best: “${liked}”`);
  const asked = clipStr(comment, 1000);
  if (asked) bits.push(`They asked: “${asked}”`);
  if (!bits.length) bits.push("Finished their take.");
  return { title, body: bits.join(" ") };
}

function usernameLookupKeys(raw) {
  const username = String(raw || "").trim().replace(/\s+/g, "");
  if (!username) return [];
  const lower = username.toLowerCase();
  const stripped = lower.replace(/[^a-z0-9_-]/g, "");
  const keys = [lower];
  if (stripped && stripped !== lower) keys.push(stripped);
  return keys;
}

async function findActiveAffiliateByUsername(raw) {
  const username = String(raw || "").trim();
  if (!username) return null;
  const keys = usernameLookupKeys(username);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    let snap = await db
      .collection("affiliates")
      .where("legalShieldUsernameLower", "==", key)
      .where("status", "==", "active")
      .limit(1)
      .get();
    if (snap.empty && i === 0) {
      snap = await db
        .collection("affiliates")
        .where("legalShieldUsername", "==", username)
        .where("status", "==", "active")
        .limit(1)
        .get();
    }
    if (!snap.empty) {
      const doc = snap.docs[0];
      return { id: doc.id, ...doc.data() };
    }
  }
  return null;
}

/**
 * POST /submitMeetingTake
 * Body: { takeId, username, vName, meet, answers, scores, tags, hottest, also, comment, ctaClicked }
 */
exports.submitMeetingTake = onRequest(
  {
    cors: true,
  },
  async (req, res) => {
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") {
      return res.status(405).json({ ok: false, error: "method_not_allowed" });
    }

    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const username = clipStr(body.username, 64);
      if (username.length < 2) {
        return res.status(200).json({ ok: false, error: "missing_username" });
      }

      const affiliate = await findActiveAffiliateByUsername(username);
      if (!affiliate?.id) {
        return res.status(200).json({ ok: false, error: "affiliate_not_found" });
      }

      const takeId = sanitizeTakeId(body.takeId) || db.collection("_").doc().id;
      const hottest = TAKE_HOTTEST.includes(String(body.hottest || ""))
        ? String(body.hottest)
        : "legal";
      const also = pickIdList(body.also);
      const comment = clipStr(body.comment, 1000);
      const vName = clipStr(body.vName, 80);
      const meet = TAKE_MEETS.includes(String(body.meet || "")) ? String(body.meet) : "";
      const ctaClicked = clipStr(body.ctaClicked, 32);
      const likedBest = clipStr(
        body.likedBest || (body.answers && body.answers.likedBest),
        1000
      );
      const copy = notificationCopy({ vName, hottest, also, comment, likedBest });

      const takeRef = db
        .collection("users")
        .doc(affiliate.id)
        .collection("meetingTakes")
        .doc(takeId);
      const noteRef = db
        .collection("users")
        .doc(affiliate.id)
        .collection("notifications")
        .doc(`feedback_${takeId}`);

      const now = admin.firestore.FieldValue.serverTimestamp();
      const existing = await takeRef.get();

      const takeDoc = {
        schemaVersion: 1,
        source: "feedback",
        username,
        vName,
        meet,
        answers: pickAnswers(body.answers),
        scores: pickScoreMap(body.scores),
        tags: pickIdList(body.tags),
        hottest,
        also,
        comment,
        ctaClicked,
        updatedAt: now,
      };

      if (!existing.exists) {
        takeDoc.createdAt = now;
      }

      const noteDoc = {
        schemaVersion: 1,
        source: "feedback",
        type: "feedback.take_completed",
        title: copy.title,
        body: copy.body,
        href: null,
        updatedAt: now,
        payload: {
          takeId,
          hottest,
          tags: pickIdList(body.tags),
          also,
          comment,
          vName,
          meet,
          ctaClicked,
        },
      };

      if (!existing.exists) {
        noteDoc.createdAt = now;
        noteDoc.read = false;
        noteDoc.readAt = null;
      }

      const batch = db.batch();
      batch.set(takeRef, takeDoc, { merge: true });
      batch.set(noteRef, noteDoc, { merge: true });
      await batch.commit();

      return res.status(200).json({ ok: true, takeId, updated: existing.exists });
    } catch (error) {
      console.error("[submitMeetingTake] error:", error);
      return res.status(200).json({ ok: false, error: "write_failed" });
    }
  }
);

// ─── 6. POWER UP SETUP COMPLETE (powerup.wearetnv.com) ───────────────────────
// Public POST. Looks up the associate by Username, then Admin-SDK writes:
//   users/{uid}/powerUpCompletes/{completeId}
//   users/{uid}/notifications/{powerup_completeId}
// Member tap is the consent. Guest / unknown Username does not write.

const POWERUP_COVERAGES = ["legal", "id", "both"];
const POWERUP_CHANNELS = ["direct", "employer"];
const POWERUP_CHECK_IDS = [
  "ls-app",
  "ls-activate",
  "ls-home",
  "ls-consult",
  "ls-will",
  "ls-coverage",
  "ls-family",
  "ls-notify",
  "id-login",
  "id-verify",
  "id-360",
  "id-privacy",
  "id-trend",
  "id-notify",
  "quiz",
];

function powerUpCompleteId(username, firstName, coverage) {
  const raw = `${String(username).trim().toLowerCase()}|${String(firstName).trim().toLowerCase()}|${String(coverage)}`;
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 24);
  return `powerup_${hash}`;
}

function coverageLabel(coverage) {
  if (coverage === "both") return "LegalShield + IDShield";
  if (coverage === "id") return "IDShield";
  return "LegalShield";
}

function powerUpNotificationCopy({ firstName, coverage, channel }) {
  const who = clipStr(firstName, 80) || "Someone";
  const title = `${who} finished Power Up`;
  const bits = [`${coverageLabel(coverage)} setup marked done.`];
  if (channel === "employer") bits.push("Employer / benefits.");
  return { title, body: bits.join(" ") };
}

function pickPowerUpChecks(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const id of list) {
    const key = String(id || "");
    if (!POWERUP_CHECK_IDS.includes(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out.slice(0, 20);
}

/**
 * POST /submitPowerUpComplete
 * Body: { username, firstName, coverage, channel, family, completedIds }
 */
exports.submitPowerUpComplete = onRequest(
  {
    cors: true,
  },
  async (req, res) => {
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") {
      return res.status(405).json({ ok: false, error: "method_not_allowed" });
    }

    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const username = clipStr(body.username, 64);
      if (username.length < 2) {
        return res.status(200).json({ ok: false, error: "missing_username" });
      }

      const affiliate = await findActiveAffiliateByUsername(username);
      if (!affiliate?.id) {
        return res.status(200).json({ ok: false, error: "affiliate_not_found" });
      }

      const firstName = clipStr(body.firstName || body.vName, 80);
      const coverage = POWERUP_COVERAGES.includes(String(body.coverage || ""))
        ? String(body.coverage)
        : "both";
      const channel = POWERUP_CHANNELS.includes(String(body.channel || ""))
        ? String(body.channel)
        : "direct";
      const family = String(body.family || "") === "yes" ? "yes" : "no";
      const completedIds = pickPowerUpChecks(body.completedIds);
      const completeId = powerUpCompleteId(username, firstName, coverage);
      const copy = powerUpNotificationCopy({ firstName, coverage, channel });

      const completeRef = db
        .collection("users")
        .doc(affiliate.id)
        .collection("powerUpCompletes")
        .doc(completeId);
      const noteRef = db
        .collection("users")
        .doc(affiliate.id)
        .collection("notifications")
        .doc(completeId);

      const now = admin.firestore.FieldValue.serverTimestamp();
      const existing = await completeRef.get();

      const completeDoc = {
        schemaVersion: 1,
        source: "power-up",
        username,
        firstName,
        coverage,
        channel,
        family,
        completedIds,
        updatedAt: now,
      };
      if (!existing.exists) completeDoc.createdAt = now;

      const noteDoc = {
        schemaVersion: 1,
        source: "power-up",
        type: "power-up.setup_complete",
        title: copy.title,
        body: copy.body,
        href: "https://powerup.wearetnv.com/associates.html",
        updatedAt: now,
        payload: {
          completeId,
          firstName,
          vName: firstName,
          coverage,
          channel,
          family,
          completedIds,
        },
      };
      if (!existing.exists) {
        noteDoc.createdAt = now;
        noteDoc.read = false;
        noteDoc.readAt = null;
      }

      const batch = db.batch();
      batch.set(completeRef, completeDoc, { merge: true });
      batch.set(noteRef, noteDoc, { merge: true });
      await batch.commit();

      return res.status(200).json({ ok: true, completeId, updated: existing.exists });
    } catch (error) {
      console.error("[submitPowerUpComplete] error:", error);
      return res.status(200).json({ ok: false, error: "write_failed" });
    }
  }
);


// ─── 6. B2B PROSPECT SHORT LINKS (Licensed Agent portal + future sites) ─────
// APPEND ONLY — do not alter mighty* / getAffiliate above.
// Collection: prospectLinks/{code}
// Public site map by siteId (expand as new B2B funnels launch)

const PROSPECT_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PROSPECT_CODE_LEN = 6;

/** Public origin for short URLs by siteId */
const PROSPECT_SITE_BASES = {
  "licensed-agent-portal": "https://ls.wearetnv.com",
  "employer-benefits-portal": "https://eb.wearetnv.com",
  "real-estate": "https://realestate.wearetnv.com",
  "financial-professional": "https://financial.wearetnv.com",
};
const DEFAULT_PROSPECT_SITE_BASE = "https://ls.wearetnv.com";

function prospectSiteBase(siteId) {
  return PROSPECT_SITE_BASES[siteId] || DEFAULT_PROSPECT_SITE_BASE;
}

function generateProspectCode(length = PROSPECT_CODE_LEN) {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += PROSPECT_CODE_CHARS[bytes[i] % PROSPECT_CODE_CHARS.length];
  }
  return out;
}

function isPaidPlanClaim(plan) {
  const p = String(plan || "").toUpperCase();
  return p === "PRO" || p === "PLATINUM";
}

function requirePaidAuth(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in required.");
  }
  if (!isPaidPlanClaim(request.auth.token.plan)) {
    throw new HttpsError(
      "permission-denied",
      "Pro or Platinum membership is required."
    );
  }
  return request.auth.uid;
}

function serializeProspectLink(code, data) {
  const siteId = data.siteId || "licensed-agent-portal";
  const status = data.status || "active";
  const createdAt = data.createdAt?.toDate
    ? data.createdAt.toDate().toISOString()
    : data.createdAt || null;
  const lastOpenedAt = data.lastOpenedAt?.toDate
    ? data.lastOpenedAt.toDate().toISOString()
    : data.lastOpenedAt || null;
  return {
    code,
    shortUrl: `${prospectSiteBase(siteId)}/${code}`,
    siteId,
    status,
    prospectName: data.prospectName || "",
    agencyName: data.agencyName || "",
    prospectTitle: data.prospectTitle || "",
    prospectCity: data.prospectCity || "",
    customNote: data.customNote || "",
    affiliateUsername: data.affiliateUsername || "",
    openCount: Number(data.openCount) || 0,
    createdAt,
    lastOpenedAt,
  };
}

/**
 * Callable: createProspectLink
 * Auth required. PRO / PLATINUM only.
 * Data: {
 *   prospectName?, agencyName?, prospectTitle?, prospectCity?, customNote?, siteId?
 * }
 * Returns: { shortUrl, code, ... }
 */
exports.createProspectLink = onCall(
  {
    cors: true,
  },
  async (request) => {
    const uid = requirePaidAuth(request);

    const affiliateSnap = await db.collection("affiliates").doc(uid).get();
    if (!affiliateSnap.exists) {
      throw new HttpsError(
        "failed-precondition",
        "Claim your affiliate Username on the Links dashboard before creating prospect links."
      );
    }

    const affiliate = affiliateSnap.data() || {};
    if (String(affiliate.status || "").toLowerCase() !== "active") {
      throw new HttpsError(
        "failed-precondition",
        "Your affiliate profile is inactive. Upgrade or re-sign in after plan change."
      );
    }

    const affiliateUsername = String(
      affiliate.legalShieldUsername || ""
    ).trim();
    if (!affiliateUsername) {
      throw new HttpsError(
        "failed-precondition",
        "Missing affiliate Username on your profile."
      );
    }

    const prospectName = String(request.data?.prospectName || "")
      .trim()
      .slice(0, 120);
    const agencyName = String(request.data?.agencyName || "")
      .trim()
      .slice(0, 120);
    const prospectTitle = String(request.data?.prospectTitle || "")
      .trim()
      .slice(0, 120);
    const prospectCity = String(request.data?.prospectCity || "")
      .trim()
      .slice(0, 120);
    const customNote = String(request.data?.customNote || "")
      .trim()
      .slice(0, 280);
    const siteId = String(request.data?.siteId || "licensed-agent-portal")
      .trim()
      .slice(0, 64);
    if (!PROSPECT_SITE_BASES[siteId]) {
      throw new HttpsError(
        "invalid-argument",
        "Unknown prospect site. Custom short links are only available for B2B portals."
      );
    }

    let code = null;
    let saved = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateProspectCode();
      const ref = db.collection("prospectLinks").doc(candidate);
      const existing = await ref.get();
      if (existing.exists) continue;
      saved = {
        code: candidate,
        creatorUid: uid,
        affiliateUsername,
        prospectName,
        agencyName,
        prospectTitle,
        prospectCity,
        customNote,
        siteId,
        status: "active",
        openCount: 0,
        lastOpenedAt: null,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      await ref.set(saved);
      code = candidate;
      break;
    }

    if (!code) {
      throw new HttpsError("internal", "Could not allocate a short code. Try again.");
    }

    return {
      code,
      shortUrl: `${prospectSiteBase(siteId)}/${code}`,
      siteId,
      status: "active",
      openCount: 0,
    };
  }
);

/**
 * Callable: listMyProspectLinks
 * Returns the caller's short links (excludes soft-deleted). Optional siteId filter.
 * Data: { siteId?, limit? }
 */
exports.listMyProspectLinks = onCall(
  {
    cors: true,
  },
  async (request) => {
    const uid = requirePaidAuth(request);
    const siteId = String(request.data?.siteId || "").trim();
    const limit = Math.min(
      Math.max(Number(request.data?.limit) || 50, 1),
      100
    );

    let query = db
      .collection("prospectLinks")
      .where("creatorUid", "==", uid)
      .orderBy("createdAt", "desc")
      .limit(limit);

    // Optional site filter (may need composite index with createdAt)
    if (siteId) {
      query = db
        .collection("prospectLinks")
        .where("creatorUid", "==", uid)
        .where("siteId", "==", siteId)
        .orderBy("createdAt", "desc")
        .limit(limit);
    }

    const snap = await query.get();
    const links = [];
    snap.forEach((doc) => {
      const data = doc.data() || {};
      const status = data.status || "active";
      if (status === "deleted") return;
      links.push(serializeProspectLink(doc.id, data));
    });

    return { links };
  }
);

/**
 * Callable: deleteProspectLink
 * Soft-delete own short link (status → deleted). Resolve will return not found.
 * Data: { code }
 */
exports.deleteProspectLink = onCall(
  {
    cors: true,
  },
  async (request) => {
    const uid = requirePaidAuth(request);
    const code = String(request.data?.code || "")
      .trim()
      .toUpperCase();
    if (!code || !/^[A-Z0-9]{6}$/.test(code)) {
      throw new HttpsError("invalid-argument", "Invalid short code.");
    }

    const ref = db.collection("prospectLinks").doc(code);
    const snap = await ref.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "Short link not found.");
    }
    const data = snap.data() || {};
    if (data.creatorUid !== uid) {
      throw new HttpsError(
        "permission-denied",
        "You can only delete your own short links."
      );
    }
    if (data.status === "deleted") {
      return { ok: true, code, status: "deleted" };
    }

    await ref.update({
      status: "deleted",
      deletedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return { ok: true, code, status: "deleted" };
  }
);

/**
 * Public GET resolveProspectLink?code=A7X9Q2
 * Active links only. Increments openCount + lastOpenedAt (cheap counter analytics).
 */
exports.resolveProspectLink = onRequest(
  {
    cors: true,
  },
  async (req, res) => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return res.status(405).json({ found: false, error: "Method not allowed" });
    }

    try {
      let code = String(req.query.code || req.query.c || "").trim().toUpperCase();
      if (!code && req.path) {
        const parts = String(req.path).split("/").filter(Boolean);
        const last = parts[parts.length - 1] || "";
        if (
          /^[A-Z0-9]{6}$/i.test(last) &&
          last.toLowerCase() !== "resolveprospectlink"
        ) {
          code = last.toUpperCase();
        }
      }

      if (!code || !/^[A-Z0-9]{6}$/.test(code)) {
        return res.status(200).json({ found: false });
      }

      const ref = db.collection("prospectLinks").doc(code);
      const snap = await ref.get();
      if (!snap.exists) {
        return res.status(200).json({ found: false });
      }

      const data = snap.data() || {};
      const status = data.status || "active";
      if (status !== "active") {
        return res.status(200).json({ found: false });
      }

      // Counter analytics (1 write per open — avoid event docs). Skip HEAD probes.
      if (req.method === "GET") {
        try {
          await ref.update({
            openCount: admin.firestore.FieldValue.increment(1),
            lastOpenedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        } catch (incErr) {
          console.warn(
            "[resolveProspectLink] openCount increment failed:",
            incErr.message
          );
        }
      }

      return res.status(200).json({
        found: true,
        code,
        prospectName: data.prospectName || "",
        agencyName: data.agencyName || "",
        prospectTitle: data.prospectTitle || "",
        prospectCity: data.prospectCity || "",
        customNote: data.customNote || "",
        affiliateUsername: data.affiliateUsername || "",
        siteId: data.siteId || "licensed-agent-portal",
      });
    } catch (error) {
      console.error("[resolveProspectLink] error:", error);
      return res.status(200).json({ found: false });
    }
  }
);

// ─── 7. IDSHIELD BREACH CHECK — LeakCheck Public email proxy ────────────────
// GET /leakcheckPublicEmail?email=&username=
// Public API only (no key): https://leakcheck.io/api/public?check={email}
// Never call Pro / v2. Never store emails. Never return leaked values.
// Live checks only when ?username= is an active Pro/Platinum affiliate.

const LEAKCHECK_PUBLIC_URL = "https://leakcheck.io/api/public";
const LEAKCHECK_UA = "TNV-IDShield/1.0 (+https://ids.wearetnv.com)";
const LEAKCHECK_CACHE_TTL_MS = 10 * 60 * 1000;
const LEAKCHECK_CACHE_MAX = 200;
const LEAKCHECK_GAP_MS = 1100;
const leakCheckCache = new Map();
let leakCheckNextAt = 0;
let leakCheckInFlight = 0;

function isPublicEmail(raw) {
  const email = String(raw || "").trim().toLowerCase();
  if (!email || email.length > 254) return "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "";
  return email;
}

function leakCheckCacheGet(email) {
  const key = crypto.createHash("sha256").update(email).digest("hex");
  const hit = leakCheckCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > LEAKCHECK_CACHE_TTL_MS) {
    leakCheckCache.delete(key);
    return null;
  }
  return hit.payload;
}

function leakCheckCacheSet(email, payload) {
  const key = crypto.createHash("sha256").update(email).digest("hex");
  if (leakCheckCache.size >= LEAKCHECK_CACHE_MAX) {
    const first = leakCheckCache.keys().next().value;
    if (first) leakCheckCache.delete(first);
  }
  leakCheckCache.set(key, { at: Date.now(), payload });
}

function sanitizeLeakCheckPublic(body) {
  if (!body || typeof body !== "object") return null;
  if (body.success === false) return null;
  const found = Math.max(0, parseInt(body.found, 10) || 0);
  const sources = [];
  if (Array.isArray(body.sources)) {
    for (const src of body.sources) {
      if (!src || typeof src !== "object") continue;
      const name = String(src.name || "")
        .replace(/[<>]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      if (!name) continue;
      const dateRaw = String(src.date || "").trim();
      const date = /^\d{4}-\d{2}$/.test(dateRaw) ? dateRaw : "";
      sources.push({ name, date });
      if (sources.length >= 50) break;
    }
  }
  const fields = [];
  const seen = new Set();
  if (Array.isArray(body.fields)) {
    for (const raw of body.fields) {
      const field = String(raw || "")
        .toLowerCase()
        .trim();
      if (!/^[a-z0-9_]{1,40}$/.test(field)) continue;
      if (seen.has(field)) continue;
      seen.add(field);
      fields.push(field);
      if (fields.length >= 20) break;
    }
  }
  return { ok: true, found, sources, fields };
}

exports.leakcheckPublicEmail = onRequest(
  {
    cors: true,
    invoker: "public",
    region: "us-central1",
    timeoutSeconds: 15,
  },
  async (req, res) => {
    if (req.method === "OPTIONS") {
      return res.status(204).send("");
    }
    if (req.method === "HEAD") {
      return res.status(204).send("");
    }
    if (req.method !== "GET") {
      return res.status(405).json({ ok: false, error: "method_not_allowed" });
    }

    const username = String(req.query.username || "").trim();
    const email = isPublicEmail(req.query.email);
    if (!email) {
      return res.status(400).json({ ok: false, error: "invalid_email" });
    }

    try {
      const affiliate = username
        ? await findActiveAffiliateByUsername(username)
        : null;
      if (!affiliate) {
        return res.status(403).json({ ok: false, error: "referral_required" });
      }
      const plan = publicPlanFromAffiliate(affiliate);
      if (plan !== "pro" && plan !== "platinum") {
        return res.status(403).json({ ok: false, error: "referral_required" });
      }

      const cached = leakCheckCacheGet(email);
      if (cached) {
        return res.status(200).json(cached);
      }

      if (leakCheckInFlight >= 4) {
        return res.status(429).json({ ok: false, error: "busy" });
      }

      leakCheckInFlight += 1;
      try {
        const wait = leakCheckNextAt - Date.now();
        if (wait > 2500) {
          return res.status(429).json({ ok: false, error: "busy" });
        }
        if (wait > 0) {
          await new Promise((r) => setTimeout(r, wait));
        }
        leakCheckNextAt = Date.now() + LEAKCHECK_GAP_MS;

        const upstream = await axios.get(LEAKCHECK_PUBLIC_URL, {
          params: { check: email },
          timeout: 8000,
          headers: {
            "User-Agent": LEAKCHECK_UA,
            Accept: "application/json",
          },
          validateStatus: () => true,
        });

        if (upstream.status === 429) {
          return res.status(429).json({ ok: false, error: "busy" });
        }
        if (upstream.status < 200 || upstream.status >= 300) {
          console.warn("[leakcheckPublicEmail] upstream status", upstream.status);
          return res.status(502).json({ ok: false, error: "lookup_failed" });
        }

        const payload = sanitizeLeakCheckPublic(upstream.data);
        if (!payload) {
          return res.status(502).json({ ok: false, error: "lookup_failed" });
        }

        leakCheckCacheSet(email, payload);
        return res.status(200).json(payload);
      } finally {
        leakCheckInFlight = Math.max(0, leakCheckInFlight - 1);
      }
    } catch (error) {
      const code = error && error.code;
      if (code === "ECONNABORTED" || code === "ETIMEDOUT") {
        return res.status(504).json({ ok: false, error: "lookup_failed" });
      }
      console.error("[leakcheckPublicEmail] error:", error && error.message);
      return res.status(502).json({ ok: false, error: "lookup_failed" });
    }
  }
);
