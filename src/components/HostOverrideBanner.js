import React, { useEffect, useState } from 'react';
import { collection, getDocs } from 'firebase/firestore';
import { isAdminEmail, PLAN_OVERRIDES_ADMIN_PATH } from '../utils/adminConfig';
import { needsHumanReview } from '../utils/overrideReasons';

/**
 * Host-only notice when an override needs Cancel or Continue.
 * Reads Firestore only — no Mighty API.
 */
const HostOverrideBanner = ({ db, user }) => {
    const [count, setCount] = useState(0);

    useEffect(() => {
        if (!db || !isAdminEmail(user?.email)) return undefined;
        let cancelled = false;

        (async () => {
            try {
                const snap = await getDocs(collection(db, 'planOverrides'));
                if (cancelled) return;
                const n = snap.docs.filter((d) => needsHumanReview({ id: d.id, ...d.data() }))
                    .length;
                setCount(n);
            } catch (err) {
                console.warn('[overrides] review banner skipped:', err?.message || err);
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [db, user?.email]);

    if (!isAdminEmail(user?.email) || count < 1) return null;

    return (
        <a
            href={PLAN_OVERRIDES_ADMIN_PATH}
            className="mt-2 mb-1 flex items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100 hover:bg-amber-500/15"
        >
            <span>
                <span className="font-bold">{count}</span>{' '}
                {count === 1 ? 'override needs review' : 'overrides need review'} — Cancel or
                Continue
            </span>
            <span className="font-semibold shrink-0">Open →</span>
        </a>
    );
};

export default HostOverrideBanner;
