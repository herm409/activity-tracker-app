/**
 * Pure Mighty webhook plan resolution & spouse override helpers.
 * Extracted for Phase 2 Platinum (1927814) -> Pro (1927813) move hardening
 * and direct unit testing without altering Firebase Functions exports.
 */

const PLAN_IDS = {
  PRO: 1927813, // "Pro Access"
  PLATINUM: 1927814, // "Platinum Access"
  NON_TNV_COUSINS: 1927816, // "TNV Cousins" ($5/mo, mapped to FREE)
};

const PLAN_RANK = { FREE: 0, PRO: 1, PLATINUM: 2 };

const DENIED_STATUSES = new Set([
  "PAST_DUE",
  "PAST_DUE_INCOMPLETE",
  "INCOMPLETE",
  "INCOMPLETE_CANCELED",
  "INCOMPLETE_EXPIRED",
  "TRIALING_INCOMPLETE",
  "CANCELED",
  "CANCELLED",
  "SUSPENDED",
  "BANNED",
  "ARCHIVED",
  "EXPIRED",
  "UNPAID",
  "INACTIVE",
]);

function isDeniedStatus(raw) {
  if (raw == null || raw === "") return false;
  return DENIED_STATUSES.has(String(raw).trim().toUpperCase());
}

/**
 * Map Mighty plan list -> FREE | PRO | PLATINUM.
 * Highest active tier wins. Denied statuses (PAST_DUE, suspended, banned,
 * archived, canceled) and TNV Cousins (1927816) never grant paid access.
 */
function mapPlansToTier(plans) {
  const list = Array.isArray(plans) ? plans : [];
  let tier = "FREE";
  let planName = "Free";

  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    const status = p.status || p.subscription_status || p.state || p.plan?.status;
    if (isDeniedStatus(status)) continue;

    const id = Number(p.id || p.plan_id || p.plan?.id || 0);
    const name = String(p.name || p.plan?.name || "").toLowerCase();

    if (id === PLAN_IDS.NON_TNV_COUSINS || name.includes("non-tnv") || name.includes("cousins")) {
      continue;
    }

    if (id === PLAN_IDS.PLATINUM || name.includes("platinum")) {
      return { tier: "PLATINUM", planName: p.name || p.plan?.name || "Platinum Access" };
    }
    if (id === PLAN_IDS.PRO || (name.includes("pro") && !name.includes("non-tnv"))) {
      tier = "PRO";
      planName = p.name || p.plan?.name || "Pro Access";
    }
  }

  return { tier, planName };
}

function planRank(plan) {
  return PLAN_RANK[String(plan || "FREE").toUpperCase()] ?? 0;
}

function normalizeOverrideReason(reason) {
  const r = String(reason || "").toLowerCase().trim();
  if (r === "spouse" || r === "household") return "spouse";
  if (r === "admin" || r === "host") return "admin";
  if (r === "exception" || r === "legacy" || r === "comp") return "exception";
  return "";
}

function compactEventType(eventType) {
  return String(eventType || "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
}

function isRemovalEvent(eventType) {
  const t = compactEventType(eventType);
  return (
    t.includes("removedfromplan") ||
    t.includes("subscriptioncanceled") ||
    t.includes("subscriptioncancelled") ||
    t.includes("memberdeleted") ||
    t.includes("memberleft") ||
    t.includes("memberremoved") ||
    t.includes("memberbanned") ||
    t.includes("membersuspended") ||
    t.includes("memberarchived")
  );
}

function isMemberGoneEvent(eventType) {
  const t = compactEventType(eventType);
  return (
    t.includes("memberdeleted") ||
    t.includes("memberleft") ||
    t.includes("memberbanned") ||
    t.includes("membersuspended") ||
    t.includes("memberarchived")
  );
}

function extractPayloadPlan(payload) {
  if (!payload || typeof payload !== "object") return null;
  const status =
    payload.subscription?.status ||
    payload.new_plan?.status ||
    payload.status ||
    payload.member?.status ||
    null;
  if (isDeniedStatus(status)) {
    return { tier: "FREE", planName: "Free" };
  }
  const name =
    payload.new_plan?.name ||
    payload.plan?.name ||
    payload.plan_name ||
    payload.subscription?.plan?.name ||
    null;
  const id =
    payload.new_plan?.id ||
    payload.plan?.id ||
    payload.plan_id ||
    payload.subscription?.plan?.id ||
    null;
  if (!name && !id) return null;
  return mapPlansToTier([{ name, id, status }]);
}

/**
 * Resolve the member's post-event tier for mightyWebhook.
 *
 * Critical Phase 2 hardening:
 * When Mighty fires MemberRemovedFromPlan (e.g. removing Platinum 1927814
 * during a manual Platinum -> Pro move) without payload.new_plan, re-check
 * active plans via Mighty Admin API so an active Pro (1927813) subscription
 * is preserved instead of blindly dropping the member to FREE.
 */
async function resolveWebhookPlan({ eventType, payload = {}, fetchPlans, onError }) {
  if (isMemberGoneEvent(eventType)) {
    return { tier: "FREE", planName: "Free", planSource: "member-gone-event" };
  }

  const memberStatus = payload.member?.status || payload.user?.status || payload.membership_status;
  if (isDeniedStatus(memberStatus)) {
    return { tier: "FREE", planName: "Free", planSource: "denied-member-status" };
  }

  if (isRemovalEvent(eventType)) {
    if (payload.new_plan) {
      const mappedNew = mapPlansToTier([payload.new_plan]);
      return {
        tier: mappedNew.tier,
        planName: mappedNew.planName,
        planSource: "webhook-payload",
      };
    }
    try {
      const plans = await fetchPlans();
      const mapped = mapPlansToTier(plans);
      return {
        tier: mapped.tier,
        planName: mapped.planName,
        planSource: "removal-event-admin-recheck",
      };
    } catch (e) {
      if (typeof onError === "function") onError(e);
      return { tier: "FREE", planName: "Free", planSource: "removal-event-admin-error" };
    }
  }

  const mappedFromPayload = extractPayloadPlan(payload);
  if (mappedFromPayload) {
    return {
      tier: mappedFromPayload.tier,
      planName: mappedFromPayload.planName,
      planSource: "webhook-payload",
    };
  }

  try {
    const plans = await fetchPlans();
    const mapped = mapPlansToTier(plans);
    return {
      tier: mapped.tier,
      planName: mapped.planName,
      planSource: "admin-api-fallback",
    };
  } catch (e) {
    if (typeof onError === "function") onError(e);
    return { tier: "FREE", planName: "Free", planSource: "default-after-error" };
  }
}

/**
 * Determine whether a linked spouse override should be flagged for host review.
 *
 * Never falsely flags a spouse override during a clean Platinum -> Pro move
 * when the sponsor still holds an active Pro (1927813) subscription.
 */
function shouldFlagSpouseOverride({ eventType, previousTier, tier, override }) {
  if (!override || normalizeOverrideReason(override.reason) !== "spouse") {
    return false;
  }
  const prev = String(previousTier || "FREE").toUpperCase();
  const next = String(tier || "FREE").toUpperCase();
  const granted = String(override.plan || "PRO").toUpperCase();

  if (isMemberGoneEvent(eventType)) return true;

  // Clean Platinum -> Pro move: sponsor remains an active paid Pro member.
  if (prev === "PLATINUM" && next === "PRO") return false;

  // Sponsor dropped to FREE (no remaining active paid plan).
  if (next === "FREE" && (isRemovalEvent(eventType) || planRank(next) < planRank(prev))) {
    return true;
  }

  if (planRank(next) >= planRank(granted)) return false;

  return planRank(next) < planRank(prev);
}

module.exports = {
  PLAN_IDS,
  PLAN_RANK,
  DENIED_STATUSES,
  isDeniedStatus,
  mapPlansToTier,
  planRank,
  normalizeOverrideReason,
  compactEventType,
  isRemovalEvent,
  isMemberGoneEvent,
  extractPayloadPlan,
  resolveWebhookPlan,
  shouldFlagSpouseOverride,
};
