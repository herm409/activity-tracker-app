/**
 * Why a plan override exists.
 *
 * spouse     — access rides on another paying member
 * admin      — host/admin tooling; no subscription, not tied to anyone
 * exception  — special case (comp, legacy, other); not tied to a spouse
 */

export const OVERRIDE_REASONS = {
    SPOUSE: 'spouse',
    ADMIN: 'admin',
    EXCEPTION: 'exception',
};

export const OVERRIDE_REASON_LABELS = {
    spouse: 'Spouse / household',
    admin: 'Admin (no subscription)',
    exception: 'Special exception',
};

export function normalizeOverrideReason(reason) {
    const r = String(reason || '')
        .toLowerCase()
        .trim();
    if (r === 'spouse' || r === 'household') return OVERRIDE_REASONS.SPOUSE;
    if (r === 'admin' || r === 'host') return OVERRIDE_REASONS.ADMIN;
    if (r === 'exception' || r === 'legacy' || r === 'comp') {
        return OVERRIDE_REASONS.EXCEPTION;
    }
    return '';
}

export function reasonLabel(reason) {
    const key = normalizeOverrideReason(reason);
    return key ? OVERRIDE_REASON_LABELS[key] : 'Needs a reason';
}

/** True when this override depends on another paying member. */
export function isSpouseOverride(reason) {
    return normalizeOverrideReason(reason) === OVERRIDE_REASONS.SPOUSE;
}

/**
 * Standing access (admin / exception) is never auto-cancelled.
 * Host must Cancel or Continue.
 */
export function isStandingOverride(reason) {
    const key = normalizeOverrideReason(reason);
    return key === OVERRIDE_REASONS.ADMIN || key === OVERRIDE_REASONS.EXCEPTION;
}

export function needsHumanReview(row) {
    if (!row || row.active === false) return false;
    if (row.reviewStatus === 'needs_review') return true;
    if (!normalizeOverrideReason(row.reason)) return true;
    return false;
}
