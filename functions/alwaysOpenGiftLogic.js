/**
 * Pure Always Open gift sync and Mighty ID affiliate lookup logic.
 *
 * Plan IDs:
 *   - Free: 1839487
 *   - Pro: 1927813
 *   - Platinum: 1927814
 *   - TNV Cousins / Non-TNV: 1927816 (treated as Free)
 *
 * Gate facts (GATE-FACTS-2027-01-02-AO-GIFT):
 *   - Claim allowed when resolved plan is PRO or PLATINUM, OR aoGift is true.
 *   - aoGift does NOT change plan (gift-only member stays plan FREE).
 *   - aoGift sets affiliates/{uid}.status = "active" so TNV sites personalize.
 *   - Suspended, banned, archived, or PAST_DUE members are never eligible, gift or not.
 */

const { isDeniedStatus } = require("./webhookPlanLogic");
const { verifyResolverSecret, normalizePlanTier } = require("./planOverrideResolver");

const MAX_SYNC_GIFTS = 500;
const MAX_LOOKUP_IDS = 200;
const ALLOWED_SYNC_MODES = new Set(["upsert", "remove", "full"]);

/**
 * Compute affiliates/{uid}.status from resolved plan, aoGift flag, and memberStatus.
 * Suspended, banned, archived, or PAST_DUE members are always inactive, gift or not.
 */
function computeAffiliateStatus(tier, aoGift = false, memberStatus = "") {
  if (isDeniedStatus(memberStatus)) return "inactive";
  const normalized = normalizePlanTier(tier);
  if (normalized === "PRO" || normalized === "PLATINUM" || aoGift === true) {
    return "active";
  }
  return "inactive";
}

/**
 * Map unified resolver output to lookupAffiliateByMightyId's planReason enum:
 * "paid" | "admin" | "exception" | "spouse" | "none".
 */
function mapPlanReasonForLookup(resolved) {
  if (!resolved || typeof resolved !== "object") return "none";
  const r = String(resolved.reason || "").toLowerCase();
  if (r === "admin" || r === "exception" || r === "spouse") return r;
  if (r === "member_denied") return "none";
  const plan = normalizePlanTier(resolved.plan);
  if (plan === "PRO" || plan === "PLATINUM") return "paid";
  return "none";
}

/**
 * Eligibility rule for lookupAffiliateByMightyId:
 *   found AND matchCount === 1 AND affiliateStatus === "active"
 *   AND (plan PRO or PLATINUM OR aoGift) AND member not suspended/banned/archived/PAST_DUE.
 */
function evaluateLookupEligibility({
  found = false,
  matchCount = 0,
  affiliateStatus = "inactive",
  plan = "FREE",
  aoGift = false,
  memberStatus = "",
} = {}) {
  if (!found || matchCount !== 1) return false;
  if (isDeniedStatus(memberStatus)) return false;
  if (String(affiliateStatus || "").toLowerCase() !== "active") return false;
  const normalizedPlan = normalizePlanTier(plan);
  return normalizedPlan === "PRO" || normalizedPlan === "PLATINUM" || aoGift === true;
}

/**
 * Format one sanitized lookup result row.
 * Never returns email, phone, photoUrl, or corporateUsername.
 */
function formatLookupResult({
  mightyId,
  matches = [],
  plan = "FREE",
  planReason = "none",
  aoGift = false,
  memberStatus = "",
}) {
  const idStr = String(mightyId || "").trim();
  const list = Array.isArray(matches) ? matches : [];
  const matchCount = list.length;
  const found = matchCount > 0;
  const single = matchCount === 1 ? list[0] : null;

  const affiliateId = single ? String(single.id || "") : null;
  const legalShieldUsername = single ? String(single.legalShieldUsername || "") : "";
  const affiliateStatus = single ? String(single.status || "inactive") : "inactive";
  const normalizedPlan = isDeniedStatus(memberStatus) ? "FREE" : normalizePlanTier(plan);
  const effectiveGift = isDeniedStatus(memberStatus) ? false : Boolean(aoGift);

  const eligible = evaluateLookupEligibility({
    found,
    matchCount,
    affiliateStatus,
    plan: normalizedPlan,
    aoGift: effectiveGift,
    memberStatus,
  });

  const out = {
    mightyId: idStr,
    found,
    affiliateId,
    legalShieldUsername,
    affiliateStatus,
    plan: normalizedPlan,
    planReason: isDeniedStatus(memberStatus) ? "none" : planReason,
    aoGift: effectiveGift,
    matchCount,
    eligible,
  };

  if (matchCount > 1) {
    out.affiliateIds = list.map((m) => String(m.id || "")).filter(Boolean);
  }

  return out;
}

/**
 * Pure HTTP handler for POST /syncAlwaysOpenGifts.
 */
async function handleSyncAlwaysOpenGiftsRequest({
  method,
  headers = {},
  body = {},
  expectedSecret = "",
  applySync,
}) {
  if (String(method || "").toUpperCase() !== "POST") {
    return { status: 405, body: { error: "method_not_allowed" } };
  }
  if (!String(expectedSecret || "").trim()) {
    return { status: 503, body: { error: "sync_not_configured" } };
  }
  const authHeader = headers.authorization || headers.Authorization || "";
  if (!verifyResolverSecret(authHeader, expectedSecret)) {
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { error: "invalid_body" } };
  }

  const mode = String(body.mode || "").trim().toLowerCase();
  if (!ALLOWED_SYNC_MODES.has(mode)) {
    return { status: 400, body: { error: "invalid_mode" } };
  }

  if (!Array.isArray(body.gifts)) {
    return { status: 400, body: { error: "invalid_gifts" } };
  }
  if (body.gifts.length > MAX_SYNC_GIFTS) {
    return { status: 400, body: { error: "too_many_gifts", max: MAX_SYNC_GIFTS } };
  }

  const seen = new Set();
  const normalizedGifts = [];
  for (const item of body.gifts) {
    if (!item || typeof item !== "object") {
      return { status: 400, body: { error: "invalid_gift_entry" } };
    }
    const mightyId =
      item.mightyId != null && (typeof item.mightyId === "string" || typeof item.mightyId === "number")
        ? String(item.mightyId).trim()
        : "";
    if (!mightyId || mightyId.includes("/")) {
      return { status: 400, body: { error: "invalid_mighty_id" } };
    }
    if (seen.has(mightyId)) continue;
    seen.add(mightyId);
    const email = typeof item.email === "string" ? item.email.trim().toLowerCase() : "";
    normalizedGifts.push(email ? { mightyId, email } : { mightyId });
  }

  const summary = await applySync({ mode, gifts: normalizedGifts });
  return {
    status: 200,
    body: {
      ok: true,
      upserted: Number(summary.upserted || 0),
      removed: Number(summary.removed || 0),
      affiliatesUpdated: Number(summary.affiliatesUpdated || 0),
      unmatchedMightyIds: Array.isArray(summary.unmatchedMightyIds) ? summary.unmatchedMightyIds : [],
    },
  };
}

/**
 * Pure HTTP handler for POST /lookupAffiliateByMightyId.
 */
async function handleLookupAffiliateByMightyIdRequest({
  method,
  headers = {},
  body = {},
  expectedSecret = "",
  lookupMany,
  lookupPinned,
}) {
  if (String(method || "").toUpperCase() !== "POST") {
    return { status: 405, body: { error: "method_not_allowed" } };
  }
  if (!String(expectedSecret || "").trim()) {
    return { status: 503, body: { error: "lookup_not_configured" } };
  }
  const authHeader = headers.authorization || headers.Authorization || "";
  if (!verifyResolverSecret(authHeader, expectedSecret)) {
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { error: "invalid_body" } };
  }

  // Pinned profile mode: { affiliateId: "<uid>", mightyId: "123" }
  if (body.affiliateId != null) {
    const affiliateId = typeof body.affiliateId === "string" ? body.affiliateId.trim() : "";
    const mightyId =
      body.mightyId != null && (typeof body.mightyId === "string" || typeof body.mightyId === "number")
        ? String(body.mightyId).trim()
        : "";
    if (!affiliateId || !mightyId || affiliateId.includes("/") || mightyId.includes("/")) {
      return { status: 400, body: { error: "invalid_pinned_lookup" } };
    }
    const row = await lookupPinned({ affiliateId, mightyId });
    return { status: 200, body: { results: [row] } };
  }

  // Batch mode: { mightyIds: ["123", "456"] }
  if (!Array.isArray(body.mightyIds) || body.mightyIds.length === 0) {
    return { status: 400, body: { error: "missing_mighty_ids" } };
  }
  if (body.mightyIds.length > MAX_LOOKUP_IDS) {
    return { status: 400, body: { error: "too_many_mighty_ids", max: MAX_LOOKUP_IDS } };
  }

  const seen = new Set();
  const ids = [];
  for (const raw of body.mightyIds) {
    const id =
      raw != null && (typeof raw === "string" || typeof raw === "number")
        ? String(raw).trim()
        : "";
    if (!id || id.includes("/")) {
      return { status: 400, body: { error: "invalid_mighty_id" } };
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  const results = await lookupMany(ids);
  return { status: 200, body: { results } };
}

module.exports = {
  MAX_SYNC_GIFTS,
  MAX_LOOKUP_IDS,
  computeAffiliateStatus,
  mapPlanReasonForLookup,
  evaluateLookupEligibility,
  formatLookupResult,
  handleSyncAlwaysOpenGiftsRequest,
  handleLookupAffiliateByMightyIdRequest,
};
