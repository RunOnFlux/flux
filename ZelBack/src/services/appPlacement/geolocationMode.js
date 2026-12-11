// How an app with a geolocation holds its copies when the region cannot take all
// of them, and how copies outside the region leave when the geolocation changes.
//
// The owner names it in the app's description as `geolocationMode:<mode>`; a
// description without one is strict.
//
//                 new copies outside   old copies with synced     old copies with no
//                 the region           data leave                 synced data leave
//   strict        never                every one, once a copy     as before: one per
//                                      in the region holds all    hand-back turn, the
//                                      the data                   region refilled after
//   keep          never                one per copy in the        one per copy in the
//                                      region holding all the     region running; the
//                                      data; the app keeps N      app keeps N
//   loose         to fill a gap        as keep                    as keep
//
// "Synced data" is a g:, r: or s: component (appEvacuationSafety.syncedComponents):
// a volume that is not synced lives on one node only, and no copy in the region
// can receive it.

const GeolocationMode = Object.freeze({
  STRICT: 'strict',
  KEEP: 'keep',
  LOOSE: 'loose',
});

const MODES = new Set(Object.values(GeolocationMode));

/**
 * The geolocation mode a description names: the first `geolocationMode:<mode>`
 * token, matched without regard to case. A token naming no mode, or none at all,
 * is strict.
 * @param {string} description An app's description.
 * @returns {string} A GeolocationMode.
 */
function parseGeolocationMode(description) {
  if (typeof description !== 'string' || !description) return GeolocationMode.STRICT;
  const match = description.match(/\bgeolocationMode\s*[:=]\s*["']?([a-zA-Z]+)/i);
  const mode = match ? match[1].toLowerCase() : null;
  return MODES.has(mode) ? mode : GeolocationMode.STRICT;
}

/**
 * The geolocation mode of an app's specification.
 * @param {object} appSpecs
 * @returns {string} A GeolocationMode.
 */
function geolocationModeOf(appSpecs) {
  return parseGeolocationMode(appSpecs?.description);
}

/**
 * Whether the app keeps its instance count while copies move into its region:
 * an old copy leaves only when a copy in the region takes its place.
 * @param {string} mode A GeolocationMode.
 * @returns {boolean}
 */
function keepsCount(mode) {
  return mode === GeolocationMode.KEEP || mode === GeolocationMode.LOOSE;
}

module.exports = {
  GeolocationMode,
  parseGeolocationMode,
  geolocationModeOf,
  keepsCount,
};
