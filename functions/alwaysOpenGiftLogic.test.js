const test = require("node:test");
const assert = require("node:assert/strict");
const {
  computeAffiliateStatus,
  mapPlanReasonForLookup,
  formatLookupResult,
  handleSyncAlwaysOpenGiftsRequest,
  handleLookupAffiliateByMightyIdRequest,
} = require("./alwaysOpenGiftLogic");

test("computeAffiliateStatus activates PRO, PLATINUM, or aoGift, and denies PAST_DUE/suspended/banned/archived", () => {
  assert.equal(computeAffiliateStatus("PRO", false), "active");
  assert.equal(computeAffiliateStatus("PLATINUM", false), "active");
  assert.equal(computeAffiliateStatus("FREE", true), "active");
  assert.equal(computeAffiliateStatus("FREE", false), "inactive");

  for (const bad of ["PAST_DUE", "SUSPENDED", "BANNED", "ARCHIVED"]) {
    assert.equal(computeAffiliateStatus("PRO", true, bad), "inactive", `expected inactive for ${bad}`);
    assert.equal(computeAffiliateStatus("FREE", true, bad), "inactive", `expected inactive for gift+${bad}`);
  }
});

test("mapPlanReasonForLookup maps resolver output cleanly", () => {
  assert.equal(mapPlanReasonForLookup({ plan: "PRO", reason: "none" }), "paid");
  assert.equal(mapPlanReasonForLookup({ plan: "PLATINUM", reason: "none" }), "paid");
  assert.equal(mapPlanReasonForLookup({ plan: "FREE", reason: "none" }), "none");
  assert.equal(mapPlanReasonForLookup({ plan: "PLATINUM", reason: "admin" }), "admin");
  assert.equal(mapPlanReasonForLookup({ plan: "PRO", reason: "spouse" }), "spouse");
  assert.equal(mapPlanReasonForLookup({ plan: "PRO", reason: "exception" }), "exception");
  assert.equal(mapPlanReasonForLookup({ plan: "FREE", reason: "member_denied" }), "none");
});

test("formatLookupResult enforces eligibility, duplicate matchCount > 1, denied statuses, and strips PII", () => {
  // Single match gift-only FREE member -> eligible true, plan stays FREE, no PII
  const giftRow = formatLookupResult({
    mightyId: "50101",
    matches: [{
      id: "uid_gift_1",
      legalShieldUsername: "alexmorgan",
      status: "active",
      email: "alex@example.com",
      phone: "5551234567",
      photoUrl: "https://example.com/a.jpg",
      corporateUsername: "alexcorp",
    }],
    plan: "FREE",
    planReason: "none",
    aoGift: true,
    memberStatus: "ACTIVE",
  });
  assert.equal(giftRow.eligible, true);
  assert.equal(giftRow.plan, "FREE");
  assert.equal(giftRow.aoGift, true);
  assert.equal(giftRow.matchCount, 1);
  assert.equal("email" in giftRow, false);
  assert.equal("phone" in giftRow, false);
  assert.equal("photoUrl" in giftRow, false);
  assert.equal("corporateUsername" in giftRow, false);

  // Plain FREE without gift -> eligible false
  const plainFree = formatLookupResult({
    mightyId: "50102",
    matches: [{ id: "uid_free_1", legalShieldUsername: "jordanlee", status: "inactive" }],
    plan: "FREE",
    planReason: "none",
    aoGift: false,
  });
  assert.equal(plainFree.eligible, false);

  // Duplicate profiles (matchCount > 1) -> eligible false and affiliateIds listed
  const dup = formatLookupResult({
    mightyId: "50103",
    matches: [
      { id: "uid_dup_a", legalShieldUsername: "taylorsmith", status: "active" },
      { id: "uid_dup_b", legalShieldUsername: "taylorsmith2", status: "active" },
    ],
    plan: "PRO",
    planReason: "paid",
    aoGift: false,
  });
  assert.equal(dup.found, true);
  assert.equal(dup.matchCount, 2);
  assert.equal(dup.eligible, false);
  assert.deepEqual(dup.affiliateIds, ["uid_dup_a", "uid_dup_b"]);

  // Banned / PAST_DUE with gift -> eligible false
  for (const bad of ["BANNED", "SUSPENDED", "ARCHIVED", "PAST_DUE"]) {
    const denied = formatLookupResult({
      mightyId: "50104",
      matches: [{ id: "uid_bad", legalShieldUsername: "casey", status: "active" }],
      plan: "PRO",
      planReason: "paid",
      aoGift: true,
      memberStatus: bad,
    });
    assert.equal(denied.eligible, false, `expected ineligible for ${bad}`);
    assert.equal(denied.aoGift, false);
    assert.equal(denied.plan, "FREE");
  }
});

test("syncAlwaysOpenGifts auth, validation, upsert, remove, and full sync", async () => {
  const secret = "sync-test-secret-value-123456";

  // 401 without secret
  const unauth = await handleSyncAlwaysOpenGiftsRequest({
    method: "POST",
    headers: {},
    body: { mode: "upsert", gifts: [{ mightyId: "101" }] },
    expectedSecret: secret,
    applySync: async () => ({}),
  });
  assert.equal(unauth.status, 401);

  // 401 wrong secret
  const wrong = await handleSyncAlwaysOpenGiftsRequest({
    method: "POST",
    headers: { authorization: "Bearer wrong" },
    body: { mode: "upsert", gifts: [{ mightyId: "101" }] },
    expectedSecret: secret,
    applySync: async () => ({}),
  });
  assert.equal(wrong.status, 401);

  // 405 GET rejected
  const badMethod = await handleSyncAlwaysOpenGiftsRequest({
    method: "GET",
    headers: { authorization: `Bearer ${secret}` },
    body: {},
    expectedSecret: secret,
    applySync: async () => ({}),
  });
  assert.equal(badMethod.status, 405);

  // 400 > 500 gifts rejected
  const tooMany = await handleSyncAlwaysOpenGiftsRequest({
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: { mode: "upsert", gifts: Array.from({ length: 501 }, (_, i) => ({ mightyId: String(i + 1) })) },
    expectedSecret: secret,
    applySync: async () => ({}),
  });
  assert.equal(tooMany.status, 400);

  // Simulate in-memory Firestore gift + affiliate store for upsert & full sync removal
  const giftsDb = new Map();
  const affiliatesDb = new Map([
    ["uid_1", { mightyId: "101", plan: "FREE", status: "inactive" }],
    ["uid_2", { mightyId: "102", plan: "PRO", status: "active" }],
  ]);

  const applySync = async ({ mode, gifts }) => {
    let upserted = 0;
    let removed = 0;
    let affiliatesUpdated = 0;
    const unmatchedMightyIds = [];

    const touchAffiliate = (mightyId, isGiftNow) => {
      let matched = false;
      for (const [, aff] of affiliatesDb.entries()) {
        if (aff.mightyId === mightyId) {
          matched = true;
          aff.status = computeAffiliateStatus(aff.plan, isGiftNow);
          affiliatesUpdated += 1;
        }
      }
      if (!matched) unmatchedMightyIds.push(mightyId);
    };

    if (mode === "upsert") {
      for (const g of gifts) {
        giftsDb.set(g.mightyId, { gift: true, source: "always-open" });
        upserted += 1;
        touchAffiliate(g.mightyId, true);
      }
    } else if (mode === "full") {
      const keep = new Set(gifts.map((g) => g.mightyId));
      for (const g of gifts) {
        giftsDb.set(g.mightyId, { gift: true, source: "always-open" });
        upserted += 1;
        touchAffiliate(g.mightyId, true);
      }
      for (const existingId of [...giftsDb.keys()]) {
        if (!keep.has(existingId)) {
          giftsDb.delete(existingId);
          removed += 1;
          touchAffiliate(existingId, false);
        }
      }
    }
    return { upserted, removed, affiliatesUpdated, unmatchedMightyIds };
  };

  // Upsert activates gift-only affiliate and reports unmatched ID
  const resUpsert = await handleSyncAlwaysOpenGiftsRequest({
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: { mode: "upsert", gifts: [{ mightyId: "101" }, { mightyId: "102" }, { mightyId: "999" }] },
    expectedSecret: secret,
    applySync,
  });
  assert.equal(resUpsert.status, 200);
  assert.equal(resUpsert.body.ok, true);
  assert.equal(resUpsert.body.upserted, 3);
  assert.deepEqual(resUpsert.body.unmatchedMightyIds, ["999"]);
  assert.equal(affiliatesDb.get("uid_1").status, "active");
  assert.equal(affiliatesDb.get("uid_1").plan, "FREE");

  // Full sync with empty list drops gift-only uid_1 to inactive while PRO uid_2 stays active
  const resFull = await handleSyncAlwaysOpenGiftsRequest({
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: { mode: "full", gifts: [] },
    expectedSecret: secret,
    applySync,
  });
  assert.equal(resFull.status, 200);
  assert.equal(resFull.body.removed, 3);
  assert.equal(affiliatesDb.get("uid_1").status, "inactive");
  assert.equal(affiliatesDb.get("uid_2").status, "active");
});

test("lookupAffiliateByMightyId auth, batch limit, and pinned profile check", async () => {
  const secret = "lookup-test-secret-value-123456";

  const unauth = await handleLookupAffiliateByMightyIdRequest({
    method: "POST",
    headers: {},
    body: { mightyIds: ["101"] },
    expectedSecret: secret,
    lookupMany: async () => [],
    lookupPinned: async () => ({}),
  });
  assert.equal(unauth.status, 401);

  const tooMany = await handleLookupAffiliateByMightyIdRequest({
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: { mightyIds: Array.from({ length: 201 }, (_, i) => String(i + 1)) },
    expectedSecret: secret,
    lookupMany: async () => [],
    lookupPinned: async () => ({}),
  });
  assert.equal(tooMany.status, 400);

  const pinnedOk = await handleLookupAffiliateByMightyIdRequest({
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: { affiliateId: "uid_1", mightyId: "101" },
    expectedSecret: secret,
    lookupMany: async () => [],
    lookupPinned: async ({ affiliateId, mightyId }) =>
      formatLookupResult({
        mightyId,
        matches: [{ id: affiliateId, legalShieldUsername: "alexmorgan", status: "active" }],
        plan: "FREE",
        planReason: "none",
        aoGift: true,
      }),
  });
  assert.equal(pinnedOk.status, 200);
  assert.equal(pinnedOk.body.results.length, 1);
  assert.equal(pinnedOk.body.results[0].eligible, true);
  assert.equal(pinnedOk.body.results[0].affiliateId, "uid_1");
});
