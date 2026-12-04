const config = require('config');
const serviceHelper = require('../serviceHelper');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');

/**
 * Whether version 2 messages are in force: from the identity upgrade's activation
 * height, as fluxd reports it, where every fluxd on the chain certifies; and once
 * minimumFluxOSAllowedVersion is at least runtimeKeySignsFrom, the first release
 * that reads them, so every node they reach does. Before that a version 2 message
 * is neither signed, taken nor passed on, and refusing it does not charge the peer
 * that sent it.
 * @returns {boolean}
 */
function inForce() {
  return daemonServiceMiscRpcs.getIdentityUpgrade()?.active === true
    && serviceHelper.semverAtLeast(config.minimumFluxOSAllowedVersion, config.runtimeKeySignsFrom);
}

module.exports = { inForce };
