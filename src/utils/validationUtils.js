/**
 * SRI SHAKTHI SMART MESS - CENTRALIZED REGISTRATION VALIDATION UTILITIES
 */

const { normalizeIndianPhoneNumber } = require('./phoneUtils');

/**
 * Validates conventional email format:
 * - Must be a non-empty string.
 * - Must not contain whitespace.
 * - Must contain local part, '@', and valid domain with suffix (TLD >= 2 chars).
 * - Accepts institutional addresses (e.g., student@college.edu.in, user@sub.domain.org).
 */
function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  const emailRegex = /^[^\s@]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;
  return emailRegex.test(trimmed);
}

/**
 * Validates password:
 * - Minimum 8 characters.
 * - Reject passwords with 0-7 characters.
 * - Do NOT automatically trim or alter passwords.
 */
function isValidPassword(password) {
  if (!password || typeof password !== 'string') return false;
  return password.length >= 8;
}

/**
 * Validates and normalizes Indian mobile phone numbers:
 * - Must be 10 digits starting with 6, 7, 8, or 9.
 * - Supports +91 and 91 prefixes.
 * - Normalizes to 10-digit national string.
 */
function validateIndianMobile(mobile) {
  return normalizeIndianPhoneNumber(mobile);
}

module.exports = {
  isValidEmail,
  isValidPassword,
  validateIndianMobile,
  normalizeIndianPhoneNumber
};
