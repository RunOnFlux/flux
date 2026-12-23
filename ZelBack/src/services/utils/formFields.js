/** The most fields a form may carry; the largest app specification has about 30. */
const MAX_FORM_FIELDS = 100;

/**
 * Whether a form's text has more than MAX_FORM_FIELDS fields, told without parsing it.
 * @param {string} text
 * @returns {boolean}
 */
function tooManyFields(text) {
  let at = -1;
  for (let fields = 1; fields <= MAX_FORM_FIELDS; fields += 1) {
    at = text.indexOf('&', at + 1);
    if (at === -1) return false;
  }
  return true;
}

/**
 * Form fields (`a=1&b=2`) as an object; a field named twice keeps its last value.
 * @param {string} text
 * @returns {object|null} null for more than MAX_FORM_FIELDS fields, which are not parsed
 */
function formFields(text) {
  return tooManyFields(text) ? null : Object.fromEntries(new URLSearchParams(text));
}

module.exports = { MAX_FORM_FIELDS, formFields };
