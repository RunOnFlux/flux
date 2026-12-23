/**
 * What a log or an audit report records of a request's URL: its path, never its query string, so
 * nothing a client puts in a query string (a URL-form session grant among it) is kept.
 * @param {{originalUrl?: string, url?: string}} req
 * @returns {string}
 */
function pathOf(req) {
  const url = req?.originalUrl || req?.url || '';
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

module.exports = { pathOf };
