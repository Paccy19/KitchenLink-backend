/**
 * Regular-expression helpers shared by repositories and services.
 */

/**
 * Escapes every character that has a meaning in a regular expression, so
 * user text (a search box, a name) matches literally and can't inject a
 * pattern.
 * @param {*} value text to escape (converted to a string)
 * @returns {string}
 */
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

module.exports = { escapeRegex };
