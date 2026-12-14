/**
 * Normalizes and validates Indian mobile phone numbers.
 * Supports:
 *   - 10 digits: "8015667502"
 *   - With country code: "+918015667502", "918015667502"
 *   - With trunk prefix: "08015667502"
 *   - Formatted: "+91 80156-67502", "+91 (80156) 67502"
 *
 * Rejects:
 *   - Invalid lengths, non-digits, foreign country codes, numbers not starting with 6-9
 */
function normalizeIndianPhoneNumber(input) {
  if (!input || typeof input !== 'string') {
    return { isValid: false, error: 'Phone number is required.' };
  }

  // Remove whitespace, hyphens, parentheses, and dots
  let cleaned = input.trim().replace(/[\s\-\(\)\.]/g, '');
  if (!cleaned) {
    return { isValid: false, error: 'Phone number cannot be empty.' };
  }

  if (cleaned.startsWith('+')) {
    cleaned = cleaned.substring(1);
    if (!/^\d+$/.test(cleaned)) {
      return { isValid: false, error: 'Phone number contains invalid characters.' };
    }
    if (cleaned.startsWith('91')) {
      cleaned = cleaned.substring(2);
    } else {
      return { isValid: false, error: 'Only Indian country code (+91) is supported.' };
    }
  } else {
    if (!/^\d+$/.test(cleaned)) {
      return { isValid: false, error: 'Phone number contains invalid characters.' };
    }
    if (cleaned.length === 12 && cleaned.startsWith('91')) {
      cleaned = cleaned.substring(2);
    } else if (cleaned.length === 11 && cleaned.startsWith('0')) {
      cleaned = cleaned.substring(1);
    }
  }

  if (cleaned.length !== 10) {
    return { isValid: false, error: `Invalid Indian phone number length (${cleaned.length} digits). Expected 10 digits.` };
  }

  // In India, mobile numbers must start with 6, 7, 8, or 9
  if (!/^[6-9]\d{9}$/.test(cleaned)) {
    return { isValid: false, error: 'Invalid Indian mobile number. Must start with 6, 7, 8, or 9.' };
  }

  return {
    isValid: true,
    e164: `+91${cleaned}`,
    national: cleaned,
    digits: cleaned
  };
}

module.exports = {
  normalizeIndianPhoneNumber
};
