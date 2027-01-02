import { getSpouseEffectiveStatus } from './spouseEffectivePlan';

test('getSpouseEffectiveStatus computes Follows sponsor and flags unmatched sponsors', () => {
  const membersByEmail = {
    'rhenrysr@gmail.com': { id: '22001944', email: 'rhenrysr@gmail.com', plan: 'PRO' },
    'hscalesmiller.colonial@gmail.com': { id: '23696785', email: 'hscalesmiller.colonial@gmail.com', plan: 'PLATINUM' },
    'free@example.com': { id: '999', email: 'free@example.com', plan: 'FREE' },
  };

  const sandra = getSpouseEffectiveStatus(
    { reason: 'spouse', plan: 'PRO', sponsorEmail: 'rhenrysr@gmail.com' },
    membersByEmail
  );
  expect(sandra.label).toBe('Follows sponsor: Pro');
  expect(sandra.warning).toBe(false);

  const tommyPlat = getSpouseEffectiveStatus(
    { reason: 'spouse', plan: 'PLATINUM', sponsorEmail: 'hscalesmiller.colonial@gmail.com' },
    membersByEmail
  );
  expect(tommyPlat.label).toBe('Follows sponsor: Platinum');
  expect(tommyPlat.warning).toBe(false);

  const tommyCapPro = getSpouseEffectiveStatus(
    { reason: 'spouse', plan: 'PRO', sponsorEmail: 'hscalesmiller.colonial@gmail.com' },
    membersByEmail
  );
  expect(tommyCapPro.label).toBe('Follows sponsor: Pro');

  const joel = getSpouseEffectiveStatus(
    { reason: 'spouse', plan: 'PLATINUM', sponsorEmail: 'iammichele718@gmail.com' },
    membersByEmail
  );
  expect(joel.label).toBe('Sponsor not found: Free');
  expect(joel.found).toBe(false);
  expect(joel.warning).toBe(true);

  const freeSpouse = getSpouseEffectiveStatus(
    { reason: 'spouse', plan: 'PRO', sponsorEmail: 'free@example.com' },
    membersByEmail
  );
  expect(freeSpouse.label).toBe('Follows sponsor: Free');
  expect(freeSpouse.warning).toBe(true);

  expect(getSpouseEffectiveStatus({ reason: 'admin', plan: 'PLATINUM' }, membersByEmail)).toBeNull();
});
