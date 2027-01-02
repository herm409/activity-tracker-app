const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PAID_PLAN_CONFIG,
  resolveEffectivePlan,
  resolvePlanWithLookup,
  handleResolvePlanOverrideRequest,
} = require("./planOverrideResolver");

test("admin override is permanent and returns override plan", () => {
  const pro = resolveEffectivePlan({
    member: { email: "htjakd@gmail.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PRO", reason: "admin", active: true },
  });
  assert.equal(pro.plan, "PRO");
  assert.equal(pro.reason, "admin");

  const plat = resolveEffectivePlan({
    member: { email: "htjakd@gmail.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PLATINUM", reason: "admin", active: true },
  });
  assert.equal(plat.plan, "PLATINUM");
  assert.equal(plat.reason, "admin");
});

test("post-Jan-4 config shrinks paid set to PRO only via single config point", () => {
  const postJan4 = { allowPlatinum: false, paidPlanIds: [1927813], paidTiers: ["PRO"] };
  const adminPlat = resolveEffectivePlan({
    member: { email: "htjakd@gmail.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PLATINUM", reason: "admin", active: true },
    config: postJan4,
  });
  assert.equal(adminPlat.plan, "PRO");
  assert.equal(adminPlat.reason, "admin");

  const spousePlat = resolveEffectivePlan({
    member: { email: "tommy.miller@aybbenefits.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PLATINUM", reason: "spouse", active: true },
    sponsor: { found: true, tier: "PLATINUM", status: "ACTIVE" },
    config: postJan4,
  });
  assert.equal(spousePlat.plan, "PRO");
  assert.equal(spousePlat.reason, "spouse");
});

test("exception override returns override plan", () => {
  const res = resolveEffectivePlan({
    member: { email: "special@example.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PRO", reason: "exception", active: true },
  });
  assert.equal(res.plan, "PRO");
  assert.equal(res.reason, "exception");
});

test("spouse with sponsor on ACTIVE Pro (1927813) gets Pro even if override cap is Platinum", () => {
  const cappedAtPro = resolveEffectivePlan({
    member: { email: "raysanppl@gmail.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PRO", reason: "spouse", active: true, sponsorEmail: "rhenrysr@gmail.com" },
    sponsor: { found: true, tier: "PRO", status: "ACTIVE" },
  });
  assert.equal(cappedAtPro.plan, "PRO");
  assert.equal(cappedAtPro.reason, "spouse");

  const capHigherThanSponsor = resolveEffectivePlan({
    member: { email: "spouse@example.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PLATINUM", reason: "spouse", active: true, sponsorEmail: "sponsor@example.com" },
    sponsor: { found: true, tier: "PRO", status: "ACTIVE" },
  });
  assert.equal(capHigherThanSponsor.plan, "PRO");
  assert.equal(capHigherThanSponsor.reason, "spouse");
});

test("spouse with sponsor on ACTIVE Platinum (1927814) gets override plan capped at Platinum", () => {
  const plat = resolveEffectivePlan({
    member: { email: "tommy.miller@aybbenefits.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PLATINUM", reason: "spouse", active: true, sponsorEmail: "hscalesmiller.colonial@gmail.com" },
    sponsor: { found: true, tier: "PLATINUM", status: "ACTIVE" },
  });
  assert.equal(plat.plan, "PLATINUM");
  assert.equal(plat.reason, "spouse");

  const cappedAtPro = resolveEffectivePlan({
    member: { email: "tommy.miller@aybbenefits.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PRO", reason: "spouse", active: true, sponsorEmail: "hscalesmiller.colonial@gmail.com" },
    sponsor: { found: true, tier: "PLATINUM", status: "ACTIVE" },
  });
  assert.equal(cappedAtPro.plan, "PRO");
  assert.equal(cappedAtPro.reason, "spouse");
});

test("spouse falls back to own plan when sponsor is Free, PAST_DUE, canceled, Cousins (1927816), or not found", () => {
  const cases = [
    { label: "Free", sponsor: { found: true, tier: "FREE", status: "ACTIVE" } },
    { label: "PAST_DUE", sponsor: { found: true, tier: "PRO", status: "PAST_DUE" } },
    { label: "canceled", sponsor: { found: true, tier: "PRO", status: "CANCELED" } },
    { label: "Cousins 1927816", sponsor: { found: true, tier: "1927816", status: "ACTIVE" } },
    { label: "suspended", sponsor: { found: true, tier: "PRO", status: "SUSPENDED" } },
    { label: "banned", sponsor: { found: true, tier: "PRO", status: "BANNED" } },
    { label: "archived", sponsor: { found: true, tier: "PRO", status: "ARCHIVED" } },
    { label: "not found", sponsor: { found: false } },
  ];

  for (const c of cases) {
    const fallbackFree = resolveEffectivePlan({
      member: { email: "spouse@example.com", status: "ACTIVE" },
      ownPlan: { tier: "FREE" },
      override: { plan: "PRO", reason: "spouse", active: true, sponsorEmail: "sponsor@example.com" },
      sponsor: c.sponsor,
    });
    assert.equal(fallbackFree.plan, "FREE", `expected FREE for sponsor ${c.label}`);
    assert.equal(fallbackFree.reason, "none", `expected reason none for sponsor ${c.label}`);

    // Joel Caston case: sponsor not found, but member has their own Pro (1927813)
    const fallbackOwnPro = resolveEffectivePlan({
      member: { email: "jlcaston75@gmail.com", status: "ACTIVE" },
      ownPlan: { tier: "PRO", planName: "Pro Access" },
      override: { plan: "PLATINUM", reason: "spouse", active: true, sponsorEmail: "iammichele718@gmail.com" },
      sponsor: c.sponsor,
    });
    assert.equal(fallbackOwnPro.plan, "PRO", `expected own PRO fallback for sponsor ${c.label}`);
    assert.equal(fallbackOwnPro.reason, "none");
  }
});

test("banned, suspended, or archived spouse or admin is always denied (override never lifts a ban)", () => {
  for (const status of ["BANNED", "SUSPENDED", "ARCHIVED"]) {
    const bannedSpouse = resolveEffectivePlan({
      member: { email: "raysanppl@gmail.com", status },
      ownPlan: { tier: "PRO" },
      override: { plan: "PRO", reason: "spouse", active: true, sponsorEmail: "rhenrysr@gmail.com" },
      sponsor: { found: true, tier: "PRO", status: "ACTIVE" },
    });
    assert.equal(bannedSpouse.plan, "FREE");
    assert.equal(bannedSpouse.reason, "member_denied");

    const bannedAdmin = resolveEffectivePlan({
      member: { email: "admin@example.com", status },
      ownPlan: { tier: "FREE" },
      override: { plan: "PLATINUM", reason: "admin", active: true },
    });
    assert.equal(bannedAdmin.plan, "FREE");
    assert.equal(bannedAdmin.reason, "member_denied");
  }
});

test("no override or active === false uses own Mighty plan unchanged", () => {
  const noOverride = resolveEffectivePlan({
    member: { email: "member@example.com", status: "ACTIVE" },
    ownPlan: { tier: "PRO", planName: "Pro Access" },
    override: null,
  });
  assert.equal(noOverride.plan, "PRO");
  assert.equal(noOverride.reason, "none");

  const inactive = resolveEffectivePlan({
    member: { email: "member@example.com", status: "ACTIVE" },
    ownPlan: { tier: "FREE" },
    override: { plan: "PLATINUM", reason: "admin", active: false },
  });
  assert.equal(inactive.plan, "FREE");
  assert.equal(inactive.reason, "none");
});

test("resolvePlanWithLookup resolves email via mightyId when email is omitted, and checks email before mightyId", async () => {
  const overrides = {
    "raysanppl@gmail.com": { plan: "PRO", reason: "spouse", active: true, sponsorEmail: "rhenrysr@gmail.com" },
  };
  const members = {
    "1926851": { email: "raysanppl@gmail.com", plan: "FREE" },
  };
  const sponsors = {
    "rhenrysr@gmail.com": { found: true, tier: "PRO", status: "ACTIVE" },
  };

  const res = await resolvePlanWithLookup({
    mightyId: "1926851",
    ownPlan: { tier: "FREE" },
    lookupMemberById: async (id) => members[id] || null,
    lookupOverride: async (key) => overrides[key] || null,
    lookupSponsor: async ({ email }) => sponsors[email] || { found: false },
    config: PAID_PLAN_CONFIG,
  });

  assert.equal(res.plan, "PRO");
  assert.equal(res.reason, "spouse");
});

test("endpoint auth rejects missing/wrong secret, non-POST, missing identifier, and returns only { plan, reason }", async () => {
  const secret = "test-resolver-secret-32-bytes-long";
  const okResolve = async () => ({ plan: "PRO", reason: "spouse", planName: "Spouse Pro", planSource: "override:spouse" });

  // Non-POST rejected
  const getRes = await handleResolvePlanOverrideRequest({
    method: "GET",
    headers: { authorization: `Bearer ${secret}` },
    body: { email: "raysanppl@gmail.com" },
    expectedSecret: secret,
    resolve: okResolve,
  });
  assert.equal(getRes.status, 405);

  // Missing secret config -> 503
  const unconfigured = await handleResolvePlanOverrideRequest({
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: { email: "raysanppl@gmail.com" },
    expectedSecret: "",
    resolve: okResolve,
  });
  assert.equal(unconfigured.status, 503);

  // Missing Authorization header -> 401
  const missingAuth = await handleResolvePlanOverrideRequest({
    method: "POST",
    headers: {},
    body: { email: "raysanppl@gmail.com" },
    expectedSecret: secret,
    resolve: okResolve,
  });
  assert.equal(missingAuth.status, 401);

  // Wrong secret -> 401
  const wrongAuth = await handleResolvePlanOverrideRequest({
    method: "POST",
    headers: { authorization: "Bearer wrong-secret" },
    body: { email: "raysanppl@gmail.com" },
    expectedSecret: secret,
    resolve: okResolve,
  });
  assert.equal(wrongAuth.status, 401);

  // Missing email & mightyId -> 400
  const missingId = await handleResolvePlanOverrideRequest({
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: {},
    expectedSecret: secret,
    resolve: okResolve,
  });
  assert.equal(missingId.status, 400);

  // Valid request -> 200 with ONLY { plan, reason }
  const ok = await handleResolvePlanOverrideRequest({
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
    body: { email: "raysanppl@gmail.com", mightyId: "1926851", memberStatus: "ACTIVE" },
    expectedSecret: secret,
    resolve: okResolve,
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { plan: "PRO", reason: "spouse" });
  assert.deepEqual(Object.keys(ok.body).sort(), ["plan", "reason"]);
});
