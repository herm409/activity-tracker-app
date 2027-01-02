/**
 * Plan entitlements for Activity Tracker (Mighty claims.plan).
 *
 * Currently gated:
 *   - AI Daily Briefing → PRO and PLATINUM only
 *
 * Everything else is available on FREE.
 * Add features to FEATURE_MIN_PLAN when packaging expands.
 */

export const PLANS = {
    FREE: 'FREE',
    PRO: 'PRO',
    PLATINUM: 'PLATINUM',
};

const PLAN_RANK = {
    FREE: 0,
    PRO: 1,
    PLATINUM: 2,
};

/** Minimum plan required per feature. Unlisted features = FREE. */
export const FEATURE_MIN_PLAN = {
    dailyBriefing: PLANS.PRO,
};

export function normalizePlan(plan) {
    const p = String(plan || 'FREE').toUpperCase();
    if (p === 'PLATINUM' || p === 'PRO' || p === 'FREE') return p;
    return PLANS.FREE;
}

export function planRank(plan) {
    return PLAN_RANK[normalizePlan(plan)] ?? 0;
}

export function hasMinPlan(userPlan, requiredPlan) {
    return planRank(userPlan) >= planRank(requiredPlan);
}

export function canAccess(userPlan, featureKey) {
    const required = FEATURE_MIN_PLAN[featureKey] || PLANS.FREE;
    return hasMinPlan(userPlan, required);
}

export function requiredPlanFor(featureKey) {
    return FEATURE_MIN_PLAN[featureKey] || PLANS.FREE;
}

export const PLAN_LABELS = {
    FREE: 'Free',
    PRO: 'Pro',
    PLATINUM: 'Platinum',
};

/**
 * Direct Mighty Networks plan share links (web checkout only — no iOS IAP).
 * Prefer UPGRADE_URLS.PRO / .PLATINUM for dual CTAs.
 */
export const UPGRADE_URLS = {
    PRO: 'https://team-nuvision.mn.co/plans/1927813?bundle_token=1f7ed681aecf5624259ac8ddfbedba37&utm_source=suite',
    PLATINUM:
        'https://team-nuvision.mn.co/plans/1927814?bundle_token=698b7d055c312b62bde2ebcb1c7cbb09&utm_source=suite',
    COMMUNITY: 'https://tnvapp.com',
};

/** @deprecated Prefer UPGRADE_URLS.PRO or dual CTAs — Pro is the default upgrade path. */
export const UPGRADE_URL = UPGRADE_URLS.PRO;
