const apicache = require('apicache');

// The cached answers drawn from the permanent messages and the specifications in
// force: /apps/permanentmessages, /apps/apporiginalowner, /apps/globalappsspecifications
// and /apps/appowner. Every write to either collection empties them, once per write,
// so an answer is never older than what is stored.
const REGISTRY_CACHE_GROUP = 'appRegistry';

/**
 * Empties the cached registry answers. Called once by each write to the permanent
 * messages or the specifications in force, however many documents it wrote.
 * @returns {void}
 */
function registryChanged() {
  apicache.clear(REGISTRY_CACHE_GROUP);
}

module.exports = { REGISTRY_CACHE_GROUP, registryChanged };
