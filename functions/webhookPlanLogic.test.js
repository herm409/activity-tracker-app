const test = require("node:test");
const assert = require("node:assert/strict");
const {
  mapPlansToTier,
  resolveWebhookPlan,
  shouldFlagSpouseOverride,
} = require("./webhookPlanLogic");

test("1. MemberRemovedFromPlan for Platinum (1927814) when member holds active Pro (1927813) stays PRO", async () => {
  let calledAdminApi = false;
  const result = await resolveWebhookPlan({
    eventType: "MemberRemovedFromPlan",
    payload: { member_id: "445566", plan: { id: 1927814, name: "Platinum Access" } },
    fetchPlans: async () => {
      calledAdminApi = true;
      return [{ id: 1927813, name: "Pro Access", status: "ACTIVE" }];
    },
  });
  assert.equal(calledAdminApi, true);
  assert.equal(result.tier, "PRO");
  assert.equal(result.planName, "Pro Access");
  assert.equal(result.planSource, "removal-event-admin-recheck");
});

test("2. MemberRemovedFromPlan for Platinum (1927814) when member has NO remaining active paid plan drops to FREE", async () => {
  const result = await resolveWebhookPlan({
    eventType: "MemberRemovedFromPlan",
    payload: { member_id: "445566", plan: { id: 1927814, name: "Platinum Access" } },
    fetchPlans: async () => [],
  });
  assert.equal(result.tier, "FREE");
  assert.equal(result.planName, "Free");
  assert.equal(result.planSource, "removal-event-admin-recheck");
});

test("3. MemberRemovedFromPlan for Platinum (1927814) with spouse override + active Pro (1927813) stays PRO and does not flag/break spouse override", async () => {
  const result = await resolveWebhookPlan({
    eventType: "MemberRemovedFromPlan",
    payload: { member_id: "445566", plan: { id: 1927814, name: "Platinum Access" } },
    fetchPlans: async () => [{ id: 1927813, name: "Pro Access", status: "ACTIVE" }],
  });
  assert.equal(result.tier, "PRO");

  const spousePro = { id: "spouse@example.com", reason: "spouse", plan: "PRO" };
  const spousePlat = { id: "spouse2@example.com", reason: "spouse", plan: "PLATINUM" };
  assert.equal(
    shouldFlagSpouseOverride({
      eventType: "MemberRemovedFromPlan",
      previousTier: "PLATINUM",
      tier: result.tier,
      override: spousePro,
    }),
    false
  );
  assert.equal(
    shouldFlagSpouseOverride({
      eventType: "MemberRemovedFromPlan",
      previousTier: "PLATINUM",
      tier: result.tier,
      override: spousePlat,
    }),
    false
  );
  // Real drop to FREE still flags spouse override for host review
  assert.equal(
    shouldFlagSpouseOverride({
      eventType: "MemberRemovedFromPlan",
      previousTier: "PLATINUM",
      tier: "FREE",
      override: spousePro,
    }),
    true
  );
});

test("4. TNV Cousins (1927816) stays mapped to FREE", async () => {
  assert.deepEqual(
    mapPlansToTier([{ id: 1927816, name: "Non-TNV Community", status: "ACTIVE" }]),
    { tier: "FREE", planName: "Free" }
  );
  const res = await resolveWebhookPlan({
    eventType: "MemberAddedToPlan",
    payload: { plan: { id: 1927816, name: "TNV Cousins" } },
    fetchPlans: async () => [{ id: 1927816, name: "TNV Cousins" }],
  });
  assert.equal(res.tier, "FREE");
});

test("5. PAST_DUE, suspended, banned, and archived members remain denied (FREE)", async () => {
  for (const status of ["PAST_DUE", "SUSPENDED", "BANNED", "ARCHIVED", "CANCELED"]) {
    const mapped = mapPlansToTier([{ id: 1927813, name: "Pro Access", status }]);
    assert.equal(mapped.tier, "FREE", `status ${status} must map to FREE`);
  }

  for (const eventType of ["member_deleted", "member_left", "member_banned", "member_suspended", "member_archived"]) {
    const res = await resolveWebhookPlan({
      eventType,
      payload: { member_id: "999" },
      fetchPlans: async () => {
        throw new Error("should not call fetchPlans for member-gone event");
      },
    });
    assert.equal(res.tier, "FREE");
    assert.equal(res.planSource, "member-gone-event");
  }

  const deniedMemberStatus = await resolveWebhookPlan({
    eventType: "MemberAddedToPlan",
    payload: { member: { status: "SUSPENDED" }, plan: { id: 1927813, name: "Pro Access" } },
    fetchPlans: async () => [{ id: 1927813, name: "Pro Access", status: "ACTIVE" }],
  });
  assert.equal(deniedMemberStatus.tier, "FREE");
  assert.equal(deniedMemberStatus.planSource, "denied-member-status");
});
