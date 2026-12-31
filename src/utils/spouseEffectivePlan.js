import { isSpouseOverride } from './overrideReasons';

const PLAN_RANK = { FREE: 0, PRO: 1, PLATINUM: 2 };

function normalizeTier(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (s === 'PLATINUM' || s === '1927814') return 'PLATINUM';
    if (s === 'PRO' || s === '1927813') return 'PRO';
    return 'FREE';
}

function tierLabel(tier) {
    if (tier === 'PLATINUM') return 'Platinum';
    if (tier === 'PRO') return 'Pro';
    return 'Free';
}

/**
 * Compute the display effective plan for a spouse override row on /admin/overrides
 * from the read-only mightyMembers map (keyed by lowercased email).
 *
 * Returns null for non-spouse rows.
 */
export function getSpouseEffectiveStatus(row, membersByEmail) {
    if (!row || !isSpouseOverride(row.reason)) return null;
    const sponsorEmail = String(row.sponsorEmail || '').trim().toLowerCase();
    if (!sponsorEmail) {
        return {
            found: false,
            effectivePlan: 'FREE',
            label: 'Sponsor not found: Free',
            warning: true,
        };
    }

    const sponsor = membersByEmail ? membersByEmail[sponsorEmail] : null;
    if (!sponsor) {
        return {
            found: false,
            effectivePlan: 'FREE',
            label: 'Sponsor not found: Free',
            warning: true,
        };
    }

    const sponsorTier = normalizeTier(sponsor.plan);
    const capTier = normalizeTier(row.plan);
    if (sponsorTier === 'FREE' || capTier === 'FREE') {
        return {
            found: true,
            effectivePlan: 'FREE',
            label: 'Follows sponsor: Free',
            warning: true,
        };
    }

    const effectivePlan =
        (PLAN_RANK[sponsorTier] ?? 0) <= (PLAN_RANK[capTier] ?? 0) ? sponsorTier : capTier;

    return {
        found: true,
        effectivePlan,
        label: `Follows sponsor: ${tierLabel(effectivePlan)}`,
        warning: false,
    };
}
