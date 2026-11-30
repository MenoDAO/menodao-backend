import {
  enforcePatientMedicationBoundary,
  isPatientMedicationService,
} from './patient-medication-boundary';

it.each([
  'Pick up Panadol at the pharmacy.',
  'Nunua dawa za maumivu.',
  'Take 500 mg after food.',
  'You can try an over-the-counter option.',
])('replaces unsafe medication instructions: %s', (reply) =>
  expect(enforcePatientMedicationBoundary(reply, 'en')).toMatch(
    /^A dentist can advise/,
  ),
);

it('preserves urgent referral in an unsafe mixed reply', () => {
  expect(
    enforcePatientMedicationBoundary(
      'Try Panadol, but seek urgent care.',
      'en',
    ),
  ).toMatch(/^Seek urgent care now/);
});

it('keeps booking guidance and excludes medicines from booking choices', () => {
  const reply = 'I can arrange a consultation. Which clinic suits you?';
  expect(enforcePatientMedicationBoundary(reply, 'en')).toBe(reply);
  expect(isPatientMedicationService('Pain Relief (Panadol)')).toBe(true);
  expect(isPatientMedicationService('Antibiotic Therapy')).toBe(true);
  expect(isPatientMedicationService('Consultation')).toBe(false);
});

it('defers direct medication requests even if a drug name is unfamiliar', () => {
  expect(
    enforcePatientMedicationBoundary(
      'You can buy an unfamiliar brand.',
      'en',
      'What medicine should I buy?',
    ),
  ).toMatch(/^A dentist can advise/);
});
