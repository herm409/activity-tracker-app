import React, { useEffect, useState, useCallback } from 'react';
import {
    collection,
    getDocs,
    doc,
    setDoc,
    deleteDoc,
    serverTimestamp,
} from 'firebase/firestore';
import { PLANS, PLAN_LABELS } from '../utils/planAccess';
import { isAdminEmail } from '../utils/adminConfig';
import { getSpouseEffectiveStatus } from '../utils/spouseEffectivePlan';
import {
    OVERRIDE_REASONS,
    OVERRIDE_REASON_LABELS,
    normalizeOverrideReason,
    reasonLabel,
    isSpouseOverride,
    isStandingOverride,
    needsHumanReview,
} from '../utils/overrideReasons';

const EMPTY_FORM = {
    email: '',
    plan: PLANS.PRO,
    active: true,
    planName: '',
    notes: '',
    reason: OVERRIDE_REASONS.SPOUSE,
    sponsorEmail: '',
};

function formatWhen(value) {
    if (!value) return '';
    try {
        const d = value.toDate ? value.toDate() : new Date(value);
        if (Number.isNaN(d.getTime())) return '';
        return d.toLocaleString();
    } catch {
        return '';
    }
}

function reasonBadgeClass(reason) {
    const key = normalizeOverrideReason(reason);
    if (key === OVERRIDE_REASONS.ADMIN) return 'bg-violet-50 text-violet-800 border-violet-100';
    if (key === OVERRIDE_REASONS.EXCEPTION) return 'bg-sky-50 text-sky-800 border-sky-100';
    if (key === OVERRIDE_REASONS.SPOUSE) return 'bg-indigo-50 text-indigo-800 border-indigo-100';
    return 'bg-amber-50 text-amber-900 border-amber-100';
}

/**
 * Host-only CRUD UI for Firestore planOverrides.
 * Doc id = lowercased email (matches bridge lookup).
 */
const PlanOverridesAdmin = ({ db, user, onSignOut }) => {
    const [rows, setRows] = useState([]);
    const [membersByEmail, setMembersByEmail] = useState({});
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [form, setForm] = useState(EMPTY_FORM);
    const [editingId, setEditingId] = useState(null);
    const [reviewReasonDraft, setReviewReasonDraft] = useState({});
    const [reviewSponsorDraft, setReviewSponsorDraft] = useState({});

    const load = useCallback(async () => {
        if (!db) return;
        setLoading(true);
        setError('');
        try {
            const [snap, membersSnap] = await Promise.all([
                getDocs(collection(db, 'planOverrides')),
                getDocs(collection(db, 'mightyMembers')).catch(() => null),
            ]);
            const memberMap = {};
            if (membersSnap) {
                membersSnap.docs.forEach((d) => {
                    const data = d.data() || {};
                    const em = String(data.email || '').trim().toLowerCase();
                    if (em) memberMap[em] = { id: d.id, ...data };
                });
            }
            setMembersByEmail(memberMap);
            const list = snap.docs.map((d) => ({
                id: d.id,
                ...d.data(),
            }));
            list.sort((a, b) => String(a.id).localeCompare(String(b.id)));
            setRows(list);
        } catch (err) {
            console.error(err);
            setError(
                err?.message ||
                    'Could not load overrides. Check Firestore rules and that you are an admin.'
            );
        } finally {
            setLoading(false);
        }
    }, [db]);

    useEffect(() => {
        load();
    }, [load]);

    const resetForm = () => {
        setForm(EMPTY_FORM);
        setEditingId(null);
    };

    const startEdit = (row) => {
        setEditingId(row.id);
        setForm({
            email: row.email || row.id || '',
            plan: row.plan || PLANS.PRO,
            active: row.active !== false,
            planName: row.planName || '',
            notes: row.notes || '',
            reason: normalizeOverrideReason(row.reason) || OVERRIDE_REASONS.EXCEPTION,
            sponsorEmail: row.sponsorEmail || '',
        });
        setMessage('');
        setError('');
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const persistOverride = async (id, payload, { create = false } = {}) => {
        await setDoc(
            doc(db, 'planOverrides', id),
            {
                ...payload,
                updatedAt: serverTimestamp(),
                updatedBy: user?.email || user?.uid || 'admin',
                ...(create ? { createdAt: serverTimestamp() } : {}),
            },
            { merge: true }
        );
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        setMessage('');

        const email = String(form.email || '')
            .trim()
            .toLowerCase();
        if (!email || !email.includes('@')) {
            setError('Enter a valid email address.');
            return;
        }

        const plan = String(form.plan || PLANS.FREE).toUpperCase();
        if (!['FREE', 'PRO', 'PLATINUM'].includes(plan)) {
            setError('Plan must be FREE, PRO, or PLATINUM.');
            return;
        }

        const reason = normalizeOverrideReason(form.reason);
        if (!reason) {
            setError('Choose why this override exists (spouse, admin, or exception).');
            return;
        }

        const sponsorEmail = String(form.sponsorEmail || '')
            .trim()
            .toLowerCase();
        if (reason === OVERRIDE_REASONS.SPOUSE) {
            if (!sponsorEmail || !sponsorEmail.includes('@')) {
                setError('Spouse overrides must name the paying member (sponsor email).');
                return;
            }
            if (sponsorEmail === email) {
                setError('Sponsor email cannot be the same as the member receiving the override.');
                return;
            }
        }

        setSaving(true);
        try {
            const id = email;
            await persistOverride(
                id,
                {
                    email,
                    plan,
                    active: Boolean(form.active),
                    planName: form.planName?.trim() || PLAN_LABELS[plan] || plan,
                    notes: form.notes?.trim() || '',
                    reason,
                    sponsorEmail: reason === OVERRIDE_REASONS.SPOUSE ? sponsorEmail : '',
                    reviewStatus: 'ok',
                    reviewReason: '',
                },
                { create: !editingId }
            );
            setMessage(
                editingId
                    ? `Updated override for ${email}. Member must re-login via Team NuVision for claims to refresh.`
                    : `Added override for ${email}. Member must re-login via Team NuVision for claims to refresh.`
            );
            resetForm();
            await load();
        } catch (err) {
            console.error(err);
            setError(err?.message || 'Save failed.');
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (id) => {
        if (!window.confirm(`Delete plan override for "${id}"?`)) return;
        setError('');
        setMessage('');
        try {
            await deleteDoc(doc(db, 'planOverrides', id));
            setMessage(`Deleted override for ${id}.`);
            if (editingId === id) resetForm();
            await load();
        } catch (err) {
            console.error(err);
            setError(err?.message || 'Delete failed.');
        }
    };

    const handleCancelOverride = async (row) => {
        const who = row.email || row.id;
        if (
            !window.confirm(
                `Cancel the override for ${who}? They will lose ${row.plan || 'granted'} access on their next login.`
            )
        ) {
            return;
        }
        setError('');
        setMessage('');
        try {
            await persistOverride(row.id, {
                active: false,
                reviewStatus: 'cancelled',
                cancelledAt: serverTimestamp(),
                cancelledBy: user?.email || user?.uid || 'admin',
                reviewReason: row.reviewReason || '',
            });
            setMessage(`Cancelled override for ${who}. They keep access until they re-login.`);
            if (editingId === row.id) resetForm();
            await load();
        } catch (err) {
            console.error(err);
            setError(err?.message || 'Cancel failed.');
        }
    };

    const handleContinueOverride = async (row) => {
        const who = row.email || row.id;
        const pickedReason =
            normalizeOverrideReason(reviewReasonDraft[row.id]) ||
            normalizeOverrideReason(row.reason);
        if (!pickedReason) {
            setError(
                `Choose a reason for ${who} (admin, exception, or spouse) before continuing.`
            );
            return;
        }

        let sponsorEmail = String(
            reviewSponsorDraft[row.id] ?? row.sponsorEmail ?? ''
        )
            .trim()
            .toLowerCase();

        if (pickedReason === OVERRIDE_REASONS.SPOUSE) {
            if (!sponsorEmail || !sponsorEmail.includes('@')) {
                setError(`Spouse override for ${who} needs the paying member’s email.`);
                return;
            }
            if (sponsorEmail === String(who).toLowerCase()) {
                setError('Sponsor email cannot be the same as the member receiving the override.');
                return;
            }
        } else {
            sponsorEmail = '';
        }

        setError('');
        setMessage('');
        try {
            await persistOverride(row.id, {
                active: true,
                reason: pickedReason,
                sponsorEmail,
                reviewStatus: 'ok',
                reviewReason: '',
                lastReviewedAt: serverTimestamp(),
                lastReviewedBy: user?.email || user?.uid || 'admin',
            });
            setMessage(`Continued override for ${who}.`);
            setReviewReasonDraft((d) => {
                const next = { ...d };
                delete next[row.id];
                return next;
            });
            setReviewSponsorDraft((d) => {
                const next = { ...d };
                delete next[row.id];
                return next;
            });
            await load();
        } catch (err) {
            console.error(err);
            setError(err?.message || 'Continue failed.');
        }
    };

    if (!isAdminEmail(user?.email)) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
                <div className="bg-white border border-red-100 rounded-xl p-8 max-w-md text-center shadow-sm">
                    <h1 className="text-xl font-bold text-gray-900 mb-2">Access denied</h1>
                    <p className="text-sm text-gray-600 mb-4">
                        This page is only available to authorized hosts.
                    </p>
                    <a href="/" className="text-indigo-600 font-semibold text-sm hover:underline">
                        Back to app
                    </a>
                </div>
            </div>
        );
    }

    const reviewRows = rows.filter(needsHumanReview);
    const standingRows = rows.filter(
        (row) =>
            row.active !== false &&
            isStandingOverride(row.reason) &&
            !needsHumanReview(row)
    );
    const spouseReason = form.reason === OVERRIDE_REASONS.SPOUSE;

    return (
        <div className="min-h-screen bg-gray-50 text-gray-900">
            <div className="max-w-3xl mx-auto px-4 py-8">
                <div className="flex flex-wrap items-start justify-between gap-3 mb-6">
                    <div>
                        <p className="text-xs font-bold uppercase tracking-widest text-indigo-600 mb-1">
                            Host admin
                        </p>
                        <h1 className="text-2xl font-bold text-gray-900">Plan overrides</h1>
                        <p className="text-sm text-gray-500 mt-1">
                            Spouse, admin, and exception access. Signed in as{' '}
                            <span className="font-medium text-gray-700">{user.email}</span>
                        </p>
                    </div>
                    <div className="flex items-center gap-3 text-sm">
                        <a href="/" className="text-gray-600 hover:text-indigo-600 font-medium">
                            ← App
                        </a>
                        {onSignOut && (
                            <button
                                type="button"
                                onClick={onSignOut}
                                className="text-gray-500 hover:text-red-600 font-medium"
                            >
                                Sign out
                            </button>
                        )}
                    </div>
                </div>

                <div className="bg-amber-50 border border-amber-100 rounded-lg px-4 py-3 text-xs text-amber-900 mb-6 space-y-1">
                    <p>
                        Overrides apply on the member&apos;s <strong>next Team NuVision (Mighty)
                        login</strong>, when custom claims are refreshed.
                    </p>
                    <p>
                        <strong>Spouse</strong> access is tied to a paying member and will show
                        here if that person downgrades.{' '}
                        <strong>Admin</strong> and <strong>exception</strong> access are not tied
                        to anyone; they stay until you <strong>Cancel</strong> or{' '}
                        <strong>Continue</strong> them.
                    </p>
                </div>

                {reviewRows.length > 0 && (
                    <section className="bg-white rounded-xl border border-amber-200 shadow-sm mb-8 overflow-hidden">
                        <div className="px-5 py-3 border-b border-amber-100 bg-amber-50 flex items-center justify-between">
                            <h2 className="text-sm font-bold text-amber-950">
                                Needs review ({reviewRows.length})
                            </h2>
                        </div>
                        <ul className="divide-y divide-amber-100">
                            {reviewRows.map((row) => (
                                <ReviewRow
                                    key={row.id}
                                    row={row}
                                    reasonDraft={reviewReasonDraft[row.id] || ''}
                                    sponsorDraft={reviewSponsorDraft[row.id] ?? row.sponsorEmail ?? ''}
                                    onReasonDraft={(value) =>
                                        setReviewReasonDraft((d) => ({ ...d, [row.id]: value }))
                                    }
                                    onSponsorDraft={(value) =>
                                        setReviewSponsorDraft((d) => ({ ...d, [row.id]: value }))
                                    }
                                    onContinue={() => handleContinueOverride(row)}
                                    onCancel={() => handleCancelOverride(row)}
                                    onEdit={() => startEdit(row)}
                                />
                            ))}
                        </ul>
                    </section>
                )}

                <form
                    onSubmit={handleSubmit}
                    className="bg-white rounded-xl border border-gray-100 shadow-sm p-5 mb-8 space-y-4"
                >
                    <h2 className="text-sm font-bold text-gray-800">
                        {editingId ? `Edit: ${editingId}` : 'Add override'}
                    </h2>

                    <div>
                        <label className="block text-xs font-semibold text-gray-600 mb-1">
                            Member email
                        </label>
                        <input
                            type="email"
                            required
                            disabled={Boolean(editingId)}
                            value={form.email}
                            onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-indigo-500 focus:border-indigo-500 disabled:bg-gray-50"
                            placeholder="spouse@example.com"
                        />
                        {editingId && (
                            <p className="text-[11px] text-gray-400 mt-1">
                                Email (doc id) cannot change — delete and re-add to rename.
                            </p>
                        )}
                    </div>

                    <div>
                        <label className="block text-xs font-semibold text-gray-600 mb-1">
                            Why this override
                        </label>
                        <select
                            value={form.reason}
                            onChange={(e) => {
                                const reason = e.target.value;
                                setForm((f) => ({
                                    ...f,
                                    reason,
                                    plan:
                                        reason === OVERRIDE_REASONS.ADMIN && !editingId
                                            ? PLANS.PLATINUM
                                            : f.plan,
                                    sponsorEmail:
                                        reason === OVERRIDE_REASONS.SPOUSE ? f.sponsorEmail : '',
                                }));
                            }}
                            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-indigo-500 focus:border-indigo-500"
                        >
                            {Object.entries(OVERRIDE_REASON_LABELS).map(([value, label]) => (
                                <option key={value} value={value}>
                                    {label}
                                </option>
                            ))}
                        </select>
                        <p className="text-[11px] text-gray-400 mt-1">
                            {form.reason === OVERRIDE_REASONS.ADMIN &&
                                'Admin access is not billed and is not tied to another member. It stays until you cancel or continue it.'}
                            {form.reason === OVERRIDE_REASONS.EXCEPTION &&
                                'Special exceptions are not tied to a spouse. Review them with Cancel or Continue — they are never auto-dropped.'}
                            {form.reason === OVERRIDE_REASONS.SPOUSE &&
                                'Spouse access is cancelled from review when the paying member drops below this plan.'}
                        </p>
                    </div>

                    {spouseReason && (
                        <div>
                            <label className="block text-xs font-semibold text-gray-600 mb-1">
                                Paying member (sponsor) email
                            </label>
                            <input
                                type="email"
                                required
                                value={form.sponsorEmail}
                                onChange={(e) =>
                                    setForm((f) => ({ ...f, sponsorEmail: e.target.value }))
                                }
                                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-indigo-500 focus:border-indigo-500"
                                placeholder="paying-member@example.com"
                            />
                        </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                            <label className="block text-xs font-semibold text-gray-600 mb-1">
                                Plan
                            </label>
                            <select
                                value={form.plan}
                                onChange={(e) => setForm((f) => ({ ...f, plan: e.target.value }))}
                                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-indigo-500 focus:border-indigo-500"
                            >
                                <option value={PLANS.FREE}>FREE</option>
                                <option value={PLANS.PRO}>PRO</option>
                                <option value={PLANS.PLATINUM}>PLATINUM</option>
                            </select>
                        </div>
                        <div className="flex items-end pb-2">
                            <label className="inline-flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={form.active}
                                    onChange={(e) =>
                                        setForm((f) => ({ ...f, active: e.target.checked }))
                                    }
                                    className="h-4 w-4 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                                />
                                Active
                            </label>
                        </div>
                    </div>

                    <div>
                        <label className="block text-xs font-semibold text-gray-600 mb-1">
                            Label (optional)
                        </label>
                        <input
                            type="text"
                            value={form.planName}
                            onChange={(e) => setForm((f) => ({ ...f, planName: e.target.value }))}
                            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-indigo-500 focus:border-indigo-500"
                            placeholder={
                                form.reason === OVERRIDE_REASONS.ADMIN
                                    ? 'e.g. Suite admin'
                                    : 'e.g. Spouse PRO'
                            }
                        />
                    </div>

                    <div>
                        <label className="block text-xs font-semibold text-gray-600 mb-1">
                            Notes (optional)
                        </label>
                        <input
                            type="text"
                            value={form.notes}
                            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
                            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:ring-indigo-500 focus:border-indigo-500"
                            placeholder="Household / reason"
                        />
                    </div>

                    {error && (
                        <p className="text-sm text-red-600 bg-red-50 rounded-md px-3 py-2">{error}</p>
                    )}
                    {message && (
                        <p className="text-sm text-green-700 bg-green-50 rounded-md px-3 py-2">
                            {message}
                        </p>
                    )}

                    <div className="flex flex-wrap gap-2 pt-1">
                        <button
                            type="submit"
                            disabled={saving}
                            className="px-4 py-2 rounded-md bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-60"
                        >
                            {saving ? 'Saving…' : editingId ? 'Save changes' : 'Add override'}
                        </button>
                        {editingId && (
                            <button
                                type="button"
                                onClick={resetForm}
                                className="px-4 py-2 rounded-md border border-gray-200 text-sm font-medium text-gray-600 hover:bg-gray-50"
                            >
                                Cancel edit
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={load}
                            className="px-4 py-2 rounded-md border border-gray-200 text-sm font-medium text-gray-600 hover:bg-gray-50 ml-auto"
                        >
                            Refresh list
                        </button>
                    </div>
                </form>

                {standingRows.length > 0 && (
                    <section className="bg-white rounded-xl border border-gray-100 shadow-sm mb-8 overflow-hidden">
                        <div className="px-5 py-3 border-b border-gray-100">
                            <h2 className="text-sm font-bold text-gray-800">
                                Standing admin / exception access ({standingRows.length})
                            </h2>
                            <p className="text-[11px] text-gray-500 mt-1">
                                Not tied to a spouse. These stay until you cancel or continue them.
                            </p>
                        </div>
                        <ul className="divide-y divide-gray-100">
                            {standingRows.map((row) => (
                                <OverrideRow
                                    key={row.id}
                                    row={row}
                                    showStandingActions
                                    onEdit={() => startEdit(row)}
                                    onContinue={() => handleContinueOverride(row)}
                                    onCancel={() => handleCancelOverride(row)}
                                    onDelete={() => handleDelete(row.id)}
                                />
                            ))}
                        </ul>
                    </section>
                )}

                {(() => {
                    const unmatched = rows.filter(
                        (r) =>
                            r.active !== false &&
                            isSpouseOverride(r.reason) &&
                            !getSpouseEffectiveStatus(r, membersByEmail)?.found
                    );
                    if (unmatched.length === 0) return null;
                    return (
                        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-900 mb-6">
                            <strong>Unmatched sponsor email ({unmatched.length}):</strong>{' '}
                            {unmatched
                                .map((r) => `${r.email || r.id} (sponsor ${r.sponsorEmail || 'missing'})`)
                                .join(', ')}
                            . These spouse entries currently resolve to Free unless the member has their own paid plan.
                        </div>
                    );
                })()}

                <div className="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
                    <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between">
                        <h2 className="text-sm font-bold text-gray-800">
                            Current overrides ({rows.length})
                        </h2>
                    </div>

                    {loading ? (
                        <p className="p-6 text-sm text-gray-500">Loading…</p>
                    ) : rows.length === 0 ? (
                        <p className="p-6 text-sm text-gray-500">No overrides yet.</p>
                    ) : (
                        <ul className="divide-y divide-gray-100">
                            {rows.map((row) => (
                                <OverrideRow
                                    key={row.id}
                                    row={row}
                                    spouseStatus={getSpouseEffectiveStatus(row, membersByEmail)}
                                    onEdit={() => startEdit(row)}
                                    onContinue={
                                        isStandingOverride(row.reason) && row.active !== false
                                            ? () => handleContinueOverride(row)
                                            : undefined
                                    }
                                    onCancel={
                                        row.active !== false
                                            ? () => handleCancelOverride(row)
                                            : undefined
                                    }
                                    onDelete={() => handleDelete(row.id)}
                                />
                            ))}
                        </ul>
                    )}
                </div>

                <p className="mt-6 text-[11px] text-center text-gray-400">
                    Direct URL (bookmark):{' '}
                    <code className="bg-gray-100 px-1 rounded">/admin/overrides</code>
                </p>
            </div>
        </div>
    );
};

function ReviewRow({
    row,
    reasonDraft,
    sponsorDraft,
    onReasonDraft,
    onSponsorDraft,
    onContinue,
    onCancel,
    onEdit,
}) {
    const unclassified = !normalizeOverrideReason(row.reason);
    const picked = reasonDraft || row.reason || '';
    const showSponsor = normalizeOverrideReason(picked) === OVERRIDE_REASONS.SPOUSE;

    return (
        <li className="px-5 py-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-start gap-3">
                <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-gray-900 truncate">
                        {row.email || row.id}
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5">
                        Plan:{' '}
                        <span className="font-bold text-gray-700">{row.plan || '—'}</span>
                        {' · '}
                        {reasonLabel(row.reason)}
                        {row.sponsorEmail ? ` · sponsor ${row.sponsorEmail}` : ''}
                    </p>
                    {row.reviewReason && (
                        <p className="text-xs text-amber-900 mt-1">{row.reviewReason}</p>
                    )}
                    {unclassified && !row.reviewReason && (
                        <p className="text-xs text-amber-900 mt-1">
                            Older override with no reason. Assign spouse, admin, or exception,
                            then Continue or Cancel.
                        </p>
                    )}
                    {row.sponsorPlanAfter && (
                        <p className="text-[11px] text-gray-400 mt-1">
                            Paying member is now {row.sponsorPlanAfter}
                            {row.reviewEventType ? ` · ${row.reviewEventType}` : ''}
                            {row.reviewFlaggedAt ? ` · ${formatWhen(row.reviewFlaggedAt)}` : ''}
                        </p>
                    )}
                </div>
            </div>

            {unclassified && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                        <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                            Set reason
                        </label>
                        <select
                            value={picked}
                            onChange={(e) => onReasonDraft(e.target.value)}
                            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm"
                        >
                            <option value="">Choose…</option>
                            {Object.entries(OVERRIDE_REASON_LABELS).map(([value, label]) => (
                                <option key={value} value={value}>
                                    {label}
                                </option>
                            ))}
                        </select>
                    </div>
                    {showSponsor && (
                        <div>
                            <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                                Paying member email
                            </label>
                            <input
                                type="email"
                                value={sponsorDraft}
                                onChange={(e) => onSponsorDraft(e.target.value)}
                                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm"
                                placeholder="paying-member@example.com"
                            />
                        </div>
                    )}
                </div>
            )}

            <div className="flex flex-wrap gap-2">
                <button
                    type="button"
                    onClick={onContinue}
                    className="px-3 py-1.5 text-xs font-semibold rounded-md bg-indigo-600 text-white hover:bg-indigo-700"
                >
                    Continue
                </button>
                <button
                    type="button"
                    onClick={onCancel}
                    className="px-3 py-1.5 text-xs font-semibold rounded-md border border-red-100 text-red-600 hover:bg-red-50"
                >
                    Cancel override
                </button>
                <button
                    type="button"
                    onClick={onEdit}
                    className="px-3 py-1.5 text-xs font-semibold rounded-md border border-gray-200 text-gray-700 hover:bg-gray-50"
                >
                    Edit
                </button>
            </div>
        </li>
    );
}

function OverrideRow({
    row,
    spouseStatus = null,
    showStandingActions = false,
    onEdit,
    onContinue,
    onCancel,
    onDelete,
}) {
    const reason = normalizeOverrideReason(row.reason);

    return (
        <li className="px-5 py-4 flex flex-col sm:flex-row sm:items-center gap-3">
            <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-gray-900 truncate">
                    {row.email || row.id}
                </p>
                <p className="text-xs text-gray-500 mt-0.5">
                    Plan:{' '}
                    <span className="font-bold text-gray-700">{row.plan || '—'}</span>
                    {' · '}
                    {row.active === false ? (
                        <span className="text-amber-700 font-medium">inactive</span>
                    ) : (
                        <span className="text-green-700 font-medium">active</span>
                    )}
                    {row.planName ? ` · ${row.planName}` : ''}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border ${reasonBadgeClass(
                            row.reason
                        )}`}
                    >
                        {reasonLabel(row.reason)}
                    </span>
                    {isSpouseOverride(row.reason) && row.sponsorEmail && (
                        <span className="text-[11px] text-gray-400">
                            tied to {row.sponsorEmail}
                        </span>
                    )}
                    {spouseStatus && (
                        <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                                spouseStatus.warning
                                    ? 'bg-red-50 text-red-800 border-red-200'
                                    : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            }`}
                        >
                            {spouseStatus.label}
                        </span>
                    )}
                    {row.lastReviewedAt && (
                        <span className="text-[11px] text-gray-400">
                            reviewed {formatWhen(row.lastReviewedAt)}
                            {row.lastReviewedBy ? ` by ${row.lastReviewedBy}` : ''}
                        </span>
                    )}
                </div>
                {row.notes && (
                    <p className="text-[11px] text-gray-400 mt-1">{row.notes}</p>
                )}
            </div>
            <div className="flex flex-wrap gap-2 shrink-0">
                {(showStandingActions || onContinue) && row.active !== false && reason && (
                    <button
                        type="button"
                        onClick={onContinue}
                        className="px-3 py-1.5 text-xs font-semibold rounded-md border border-indigo-100 text-indigo-700 hover:bg-indigo-50"
                    >
                        Continue
                    </button>
                )}
                {onCancel && (
                    <button
                        type="button"
                        onClick={onCancel}
                        className="px-3 py-1.5 text-xs font-semibold rounded-md border border-red-100 text-red-600 hover:bg-red-50"
                    >
                        Cancel
                    </button>
                )}
                <button
                    type="button"
                    onClick={onEdit}
                    className="px-3 py-1.5 text-xs font-semibold rounded-md border border-gray-200 text-gray-700 hover:bg-gray-50"
                >
                    Edit
                </button>
                <button
                    type="button"
                    onClick={onDelete}
                    className="px-3 py-1.5 text-xs font-semibold rounded-md border border-gray-200 text-gray-500 hover:bg-gray-50"
                >
                    Delete
                </button>
            </div>
        </li>
    );
}

export default PlanOverridesAdmin;
