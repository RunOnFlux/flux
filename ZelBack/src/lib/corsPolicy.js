const { REQUEST_COMPONENTS } = require('@runonflux/flux-spec');

/**
 * What a browser on another origin may ask of this node, for every HTTP route and
 * every socket.io namespace. One declaration, so the two transports cannot differ,
 * and nothing is answered that is not named here.
 *
 * - Any origin: the API is public, and its credentials are explicit (a zelidauth
 *   header, a grant's signatures), never cookies a browser attaches by itself, so
 *   another site gains nothing a page could not send anyway.
 * - Request headers, named rather than echoed back from the preflight:
 *   - `zelidauth`, `x-apicache-bypass`, `enterprise-key`: sent by the frontends;
 *   - `sspwkid`: added by the SSP wallet to runonflux.io requests;
 *   - `access-control-allow-origin`: sent by frontend releases before
 *     fluxos-frontend#227, which set it on upload requests;
 *   - a grant's: `authorization` (RFC 9110), `signature` and `signature-input`
 *     (RFC 9421), and the components it signs that are headers.
 * - Response headers a client reads: `retry-after` with a refusal to wait, and
 *   `location` and `operation-id` with an accepted long-running operation.
 * - A preflight answer is reused for two hours, the longest Chromium keeps one
 *   (MDN, Access-Control-Max-Age); without it browsers keep it five seconds.
 */
const GRANT_HEADERS = ['authorization', 'signature', 'signature-input',
  ...REQUEST_COMPONENTS.filter((component) => !component.startsWith('@'))];

const corsPolicy = Object.freeze({
  origin: '*',
  methods: ['GET', 'POST', 'DELETE'],
  allowedHeaders: [
    'content-type', 'zelidauth', 'x-apicache-bypass', 'enterprise-key', 'sspwkid',
    // TO BE REMOVED once the frontends in use no longer send it on uploads
    // (fluxos-frontend#227): a response header no request needs, allowed only so
    // those uploads pass their preflight meanwhile.
    'access-control-allow-origin',
    ...GRANT_HEADERS,
  ],
  exposedHeaders: ['retry-after', 'location', 'operation-id'],
  maxAge: 7200,
});

module.exports = { corsPolicy };
