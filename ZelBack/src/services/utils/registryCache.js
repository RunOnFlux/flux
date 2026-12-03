const { AsyncLocalStorage } = require('node:async_hooks');
const apicache = require('apicache');

// The cached answers drawn from the permanent messages and the specifications in
// force: /apps/permanentmessages, /apps/apporiginalowner, /apps/globalappsspecifications
// and /apps/appowner. They are emptied once by each operation that writes either
// collection, as it ends, so an answer is never older than what is stored.
const REGISTRY_CACHE_GROUP = 'appRegistry';

const operations = new AsyncLocalStorage();

function clear() {
  apicache.clear(REGISTRY_CACHE_GROUP);
}

/**
 * Records a write to the permanent messages or the specifications in force. Inside
 * an operation the answers are emptied when the operation ends; outside one, or
 * after it has ended, at once.
 * @returns {void}
 */
function registryWritten() {
  const operation = operations.getStore();
  if (operation && !operation.ended) {
    operation.written = true;
    return;
  }
  clear();
}

/**
 * Runs `fn` as one operation on the registry: however many writes it makes, the
 * cached answers are emptied once as it ends, and not at all if it wrote nothing.
 * An operation run inside another is part of it.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>} What fn resolved to
 */
async function registryOperation(fn) {
  const outer = operations.getStore();
  if (outer && !outer.ended) return fn();
  const operation = { written: false, ended: false };
  try {
    return await operations.run(operation, fn);
  } finally {
    operation.ended = true;
    if (operation.written) clear();
  }
}

module.exports = { REGISTRY_CACHE_GROUP, registryOperation, registryWritten };
