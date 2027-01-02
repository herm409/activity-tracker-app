/**
 * Unified Team NuVision plan override resolver.
 *
 * Single source of truth for:
 *   - mightyCallback (claims.plan on Team NuVision sign-in)
 *   - mightyWebhook  (live spouse recompute when sponsor plan changes)
 *   - resolvePlanOverride (read-only server-to-server HTTPS endpoint for Muse Library & Field Card)
 *
 * Plan IDs:
 *   - Free: 1839487
 *   - Pro: 1927813
 *   - Platinum: 1927814 (sunsets Jan 4, 2027)
 *   - TNV Cousins / Non-TNV: 1927816 (treated as Free)
 */

const crypto = require("crypto");
const {
  PLAN_IDS,
  PLAN_RANK,
  isDeniedStatus,
  planRank,
  normalizeOverrideReason,
} = require("./webhookPlanLogic");

/**
 * Single config point for the paid plan set.
 * Flip allowPlatinum to false (and paidPlanIds to [PLAN_IDS.PRO]) after Jan 4, 2027
 * once the active Platinum member count reaches 0.
 */
const PAID_PLAN_CONFIG = Object.freeze({
  allowPlatinum: true,
  paidPlanIds: Object.freeze([PLAN_IDS.PRO, PLAN_IDS.PLATINUM]),
  paidTiers: Object.freeze(["PRO", "PLATINUM"]),
});

function getActivePaidTiers(config = PAID_PLAN_CONFIG) {
  const allowPlatinum = config && config.allowPlatinum !== false;
  return new Set(allowPlatinum ? ["PRO", "PLATINUM"] : ["PRO"]);
}

function defaultPlanName(tier) {
  if (tier === "PLATINUM") return "Platinum Access";
  if (tier === "PRO") return "Pro Access";
  return "Free";
}

/**
 * Normalize raw plan string/id into FREE | PRO | PLATINUM,
 * respecting the single paid-tier config point (Platinum -> Pro when allowPlatinum is false).
 */
function normalizePlanTier(raw, config = PAID_PLAN_CONFIG) {
  if (raw == null || raw === "") return "FREE";
  const str = String(raw).trim().toUpperCase();
  if (str === String(PLAN_IDS.NON_TNV_COUSINS) || str.includes("COUSIN") || str.includes("NON-TNV")) {
    return "FREE";
  }
  const allowPlatinum = !config || config.allowPlatinum !== false;
  if (str === "PLATINUM" || str === String(PLAN_IDS.PLATINUM)) {
    return allowPlatinum ? "PLATINUM" : "PRO";
  }
  if (str === "PRO" || str === String(PLAN_IDS.PRO)) {
    return "PRO";
  }
  return "FREE";
}

/**
 * Cap a sponsor's live paid plan at the override's configured plan cap
 * (and at PRO once allowPlatinum is false).
 */
function capPlanTier(sponsorTier, capTier, config = PAID_PLAN_CONFIG) {
  const s = normalizePlanTier(sponsorTier, config);
  const c = normalizePlanTier(capTier, config);
  if (s === "FREE" || c === "FREE") return "FREE";
  return planRank(s) <= planRank(c) ? s : c;
}

/**
 * Pure resolver implementing Herman's rules:
 * - Suspended, banned, or archived member -> always FREE (an override never lifts a ban).
 * - Inactive override (active === false) or no override -> own Mighty plan unchanged.
 * - reason = admin -> override plan (permanent, never auto-dropped).
 * - reason = exception -> override plan.
 * - reason = spouse -> sponsor's LIVE paid plan capped at override plan.
 *   If sponsor is Free, Cousins (1927816), PAST_DUE, canceled, suspended, banned,
 *   archived, or not found -> spouse falls back to their OWN Mighty plan.
 */
function resolveEffectivePlan({
  member = {},
  ownPlan = {},
  override = null,
  sponsor = null,
  config = PAID_PLAN_CONFIG,
} = {}) {
  // Rule: an override never lifts a suspension, ban, or archive.
  if (isDeniedStatus(member && member.status)) {
    return {
      plan: "FREE",
      planName: "Free",
      reason: "member_denied",
      planSource: "member-denied",
    };
  }

  const ownStatusDenied = isDeniedStatus(ownPlan && ownPlan.status);
  const ownTier = ownStatusDenied
    ? "FREE"
    : normalizePlanTier(ownPlan && (ownPlan.tier || ownPlan.plan), config);
  const ownName =
    ownTier === "FREE"
      ? "Free"
      : (ownPlan && ownPlan.planName) || defaultPlanName(ownTier);
  const ownSource = (ownPlan && ownPlan.planSource) || "mighty";

  // No override, or skipped because active === false.
  if (!override || override.active === false || !override.plan) {
    return {
      plan: ownTier,
      planName: ownName,
      reason: "none",
      planSource: ownSource,
    };
  }

  const overrideReason = normalizeOverrideReason(override.reason) || "exception";

  if (overrideReason === "admin") {
    const plan = normalizePlanTier(override.plan, config);
    return {
      plan,
      planName: override.planName || defaultPlanName(plan),
      reason: "admin",
      planSource: "override:admin",
    };
  }

  if (overrideReason === "exception") {
    const plan = normalizePlanTier(override.plan, config);
    return {
      plan,
      planName: override.planName || defaultPlanName(plan),
      reason: "exception",
      planSource: "override:exception",
    };
  }

  if (overrideReason === "spouse") {
    const paidTiers = getActivePaidTiers(config);
    const sponsorFound = Boolean(sponsor && sponsor.found);
    const sponsorDenied = isDeniedStatus(sponsor && sponsor.status);
    const sponsorTier =
      sponsorFound && !sponsorDenied
        ? normalizePlanTier(sponsor.tier || sponsor.plan, config)
        : "FREE";

    if (!sponsorFound || sponsorDenied || !paidTiers.has(sponsorTier)) {
      return {
        plan: ownTier,
        planName: ownName,
        reason: "none",
        planSource: !sponsorFound
          ? "spouse-fallback:sponsor-not-found"
          : sponsorDenied
            ? "spouse-fallback:sponsor-denied"
            : "spouse-fallback:sponsor-free",
      };
    }

    const effectivePlan = capPlanTier(sponsorTier, override.plan, config);
    if (!paidTiers.has(effectivePlan)) {
      return {
        plan: ownTier,
        planName: ownName,
        reason: "none",
        planSource: "spouse-fallback:cap-free",
      };
    }

    return {
      plan: effectivePlan,
      planName: override.planName || defaultPlanName(effectivePlan),
      reason: "spouse",
      planSource: "override:spouse",
    };
  }

  return {
    plan: ownTier,
    planName: ownName,
    reason: "none",
    planSource: ownSource,
  };
}

/**
 * Lookup-aware async wrapper shared by mightyCallback, mightyWebhook, and resolvePlanOverride.
 *
 * Lookup order (unchanged from resolveUserPlan):
 *   1. If email is missing but mightyId is present, resolve email from mightyMembers/{mightyId}.
 *   2. Look up planOverrides by lowercased email first, then by mightyId.
 *      Skip a doc only when active === false.
 *   3. When the matched override has reason = spouse, look up the sponsor's live plan via lookupSponsor.
 */
async function resolvePlanWithLookup({
  email = "",
  mightyId = "",
  memberStatus = "",
  ownPlan = {},
  lookupOverride,
  lookupMemberById,
  lookupSponsor,
  config = PAID_PLAN_CONFIG,
} = {}) {
  let emailLc = String(email || "").trim().toLowerCase();
  const idStr = String(mightyId || "").trim();

  // Rule: an override never lifts a suspension, ban, or archive.
  if (isDeniedStatus(memberStatus)) {
    return resolveEffectivePlan({
      member: { email: emailLc, mightyId: idStr, status: memberStatus },
      ownPlan,
      override: null,
      sponsor: null,
      config,
    });
  }

  if (!emailLc && idStr && typeof lookupMemberById === "function") {
    const memberRecord = await lookupMemberById(idStr);
    if (memberRecord && memberRecord.email) {
      emailLc = String(memberRecord.email).trim().toLowerCase();
    }
    if (!memberStatus && memberRecord && memberRecord.status) {
      memberStatus = memberRecord.status;
    }
  }

  const keys = [emailLc, idStr].filter(Boolean);
  let matchedOverride = null;
  if (typeof lookupOverride === "function") {
    for (const key of keys) {
      const doc = await lookupOverride(key);
      if (!doc) continue;
      if (doc.active === false) continue;
      if (doc.plan) {
        matchedOverride = doc;
        break;
      }
    }
  }

  let sponsor = null;
  if (
    matchedOverride &&
    normalizeOverrideReason(matchedOverride.reason) === "spouse" &&
    typeof lookupSponsor === "function"
  ) {
    const sponsorEmail = String(matchedOverride.sponsorEmail || "").trim().toLowerCase();
    const sponsorMightyId = String(matchedOverride.sponsorMightyId || "").trim();
    if (sponsorEmail || sponsorMightyId) {
      sponsor = await lookupSponsor({ email: sponsorEmail, mightyId: sponsorMightyId });
    }
  }

  return resolveEffectivePlan({
    member: { email: emailLc, mightyId: idStr, status: memberStatus },
    ownPlan,
    override: matchedOverride,
    sponsor,
    config,
  });
}

/**
 * Constant-time bearer secret verification for server-to-server calls.
 */
function verifyResolverSecret(authHeader, expectedSecret) {
  const expected = String(expectedSecret || "").trim();
  if (!expected) return false;
  const raw = String(authHeader || "").trim();
  const match = raw.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = match[1].trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Pure HTTP handler logic for POST /resolvePlanOverride.
 * Returns only { plan, reason } on 200 OK. Never called from a browser.
 */
async function handleResolvePlanOverrideRequest({
  method,
  headers = {},
  body = {},
  expectedSecret = "",
  resolve,
}) {
  if (String(method || "").toUpperCase() !== "POST") {
    return { status: 405, body: { error: "method_not_allowed" } };
  }

  if (!String(expectedSecret || "").trim()) {
    return { status: 503, body: { error: "resolver_not_configured" } };
  }

  const authHeader = headers.authorization || headers.Authorization || "";
  if (!verifyResolverSecret(authHeader, expectedSecret)) {
    return { status: 401, body: { error: "unauthorized" } };
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { error: "invalid_body" } };
  }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const mightyId =
    body.mightyId != null && (typeof body.mightyId === "string" || typeof body.mightyId === "number")
      ? String(body.mightyId).trim()
      : "";
  const memberStatus =
    typeof body.memberStatus === "string" ? body.memberStatus.trim().toUpperCase() : "";

  if (!email && !mightyId) {
    return { status: 400, body: { error: "missing_identifier" } };
  }

  const result = await resolve({ email, mightyId, memberStatus });
  return {
    status: 200,
    body: {
      plan: result.plan,
      reason: result.reason,
    },
  };
}

module.exports = {
  PAID_PLAN_CONFIG,
  getActivePaidTiers,
  defaultPlanName,
  normalizePlanTier,
  capPlanTier,
  resolveEffectivePlan,
  resolvePlanWithLookup,
  verifyResolverSecret,
  handleResolvePlanOverrideRequest,
};
