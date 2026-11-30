const medicationName =
  /\b(?:panad[o0]l|paracetamol|acetaminophen|ibuprofen|aspirin|amoxicillin|amoxicilina|augmentin|metronidazole|flagyl|diclofenac|naproxen|tramadol|codeine|brufen|nurofen|tylenol|cephalexin|clindamycin|dexamethasone)\b/i;
const medicationCategory =
  /\b(?:pain[ -]?killers?|analgesics?|antibiotics?|antibiotiki|antibiot(?:ic|iki) therapy|over[ -]the[ -]counter|otc|dawa za maumivu)\b/i;
const medicationInstruction =
  /\b(?:take|buy|get|pick up|start|try|use|apply|give|can take|could take|nunua|tumia|meza|anza|chukua|pata)\b[^.!?\n]{0,65}\b(?:medicines?|medications?|tablets?|capsules?|pills?|pain relief|antiseptic|dawa|vidonge|kidonge)\b/i;
const medicationQuestion =
  /\b(?:(?:what|which) (?:medicine|medication|painkiller|pill|tablet)s?\b|what (?:can|should) i (?:take|buy)\b|dawa gani\b|(?:can|should) i take\b)/i;
const dosage = /\b\d+(?:\.\d+)?\s*(?:mg|mcg|µg|milligrams?)\b/i;

export function isPatientMedicationService(name: string) {
  return (
    medicationName.test(name) ||
    medicationCategory.test(name) ||
    /\b(?:dispens(?:ing|ary)|medication|pain relief)\b/i.test(name)
  );
}

export function enforcePatientMedicationBoundary(
  reply: string,
  language: 'en' | 'sw',
  patientMessage = '',
) {
  const text = reply.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (
    !(
      medicationName.test(text) ||
      medicationCategory.test(text) ||
      medicationInstruction.test(text) ||
      dosage.test(text) ||
      medicationQuestion.test(patientMessage)
    )
  )
    return reply;
  const urgent =
    /\b(?:urgent|emergency|right away|immediately|dharura|haraka|facial swelling|uncontrolled bleeding|difficulty breathing|uvimbe wa uso|damu isiyokoma|siwezi kupumua)\b/i.test(
      [patientMessage, text].join(' '),
    );
  if (language === 'sw') {
    return urgent
      ? 'Tafuta huduma ya dharura sasa. Daktari atakuelekeza kuhusu dawa baada ya kukuchunguza.'
      : 'Daktari wa meno ndiye atakayekuelekeza kuhusu dawa baada ya kukuchunguza. Unataka nikusaidie kupanga uchunguzi?';
  }
  return urgent
    ? 'Seek urgent care now. The clinician will advise you about medication after assessing you.'
    : 'A dentist can advise you about medication after assessing you. Would you like help booking a consultation?';
}
