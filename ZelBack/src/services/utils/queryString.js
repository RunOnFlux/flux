/**
 * A query string from named values, without the leading "?". A value that is
 * undefined or null is left out; every other value is written as its string.
 *
 * @param {Object<string, string|number|boolean|undefined|null>} params
 * @returns {string}
 * @throws {TypeError} on an array or object value, which has no one spelling as a query value
 */
function queryString(params) {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') throw new TypeError(`queryString: ${name} must be a string, number or boolean`);
    search.append(name, String(value));
  }
  return search.toString();
}

module.exports = { queryString };
