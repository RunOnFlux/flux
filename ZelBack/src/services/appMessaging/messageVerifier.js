const config = require('config');
const dbHelper = require('../dbHelper');
const log = require('../../lib/log');
const messageHelper = require('../messageHelper');
const verificationHelper = require('../verificationHelper');
const generalService = require('../generalService');
const signatureVerifier = require('../signatureVerifier');
const fluxCommunicationMessagesSender = require('../fluxCommunicationMessagesSender');
const serviceHelper = require('../serviceHelper');
const fluxEventBus = require('../utils/fluxEventBus');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
// Removed messageStore require to avoid circular dependency - will import locally where needed
const { appPricePerMonth, specificationFormatter } = require('../utils/appUtilities');
const { getChainParamsPriceUpdates, getChainTeamSupportAddressUpdates } = require('../utils/chainUtilities');
const { checkAndDecryptAppSpecs } = require('../utils/enterpriseHelper');
const {
  storeAppSpecificationInForce, getPreviousAppSpecifications, isGoverningAppMessage, governingAppMessage,
} = require('../appDatabase/registryManager');
const { withRegistryWrite } = require('../appDatabase/registryWriteLock');
const {
  globalAppsMessages,
  globalAppsTempMessages,
  // eslint-disable-next-line no-unused-vars
  globalAppsLocations,
  // eslint-disable-next-line no-unused-vars
  globalAppsInstallingLocations,
  appsHashesCollection,
  globalAppsInformation,
  localAppsInformation,
} = require('../utils/appConstants');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const globalState = require('../utils/globalState');
const { registryOperation, registryWritten } = require('../utils/registryCache');
const { Privilege, authOf } = require('../utils/privileges');

/**
 * The support team addresses a teamSupportAddress fork names.
 *
 * A fork used to name one address and now names a list, and both shapes have to
 * be read: the forks already in force were written under the old one, and a
 * message is verified against the fork in force at its own block. Rewriting those
 * entries to the new shape would change which signatures the past accepts, so
 * they stay as they are and this reads either.
 *
 * @param {{address?: string, addresses?: string[]}} fork
 * @returns {string[]}
 */
function supportAddressesOf(fork) {
  if (Array.isArray(fork.addresses)) return fork.addresses.filter(Boolean);
  return fork.address ? [fork.address] : [];
}

/**
 * Whether any of these addresses signed the message.
 *
 * Stops at the first that did, so a message signed by the first address costs
 * exactly what it cost when a fork could only name one.
 *
 * @param {string} message
 * @param {string[]} addresses
 * @param {string} signature
 * @returns {boolean}
 */
function verifySignatureFromAny(message, addresses, signature) {
  return addresses.some(
    (address) => signatureVerifier.verifySignature(message, address, signature) === true,
  );
}

/**
 * Verify app hash against message content
 * @param {object} message - Message object to verify
 * @returns {Promise<boolean>} True if hash is valid
 */
async function verifyAppHash(message) {
  /* message object
   * @param type string
   * @param version number
   * @param appSpecifications object
   * @param hash string
   * @param timestamp number
   * @param signature string
   */
  const specifications = message.appSpecifications;
  let messToHash = message.type + message.version + JSON.stringify(specifications) + message.timestamp + message.signature;
  let messageHASH = await generalService.messageHash(messToHash);

  if (messageHASH === message.hash) return true;

  const appSpecsCopy = JSON.parse(JSON.stringify(specifications));

  if (specifications.version <= 3) {
    // as of specification changes, adjust our appSpecs order of owner and repotag
    // in new scheme it is always version, name, description, owner, repotag... Old format was version, name, description, repotag, owner
    delete appSpecsCopy.version;
    delete appSpecsCopy.name;
    delete appSpecsCopy.description;
    delete appSpecsCopy.repotag;
    delete appSpecsCopy.owner;

    const appSpecOld = {
      version: specifications.version,
      name: specifications.name,
      description: specifications.description,
      repotag: specifications.repotag,
      owner: specifications.owner,
      ...appSpecsCopy,
    };
    messToHash = message.type + message.version + JSON.stringify(appSpecOld) + message.timestamp + message.signature;
    messageHASH = await generalService.messageHash(messToHash);
  } else if (specifications.version === 7) {
    // fix for repoauth / secrets order change for apps created after 1750273721000
    appSpecsCopy.compose.forEach((component) => {
      // previously the order was secrets / repoauth. Now it's repoauth / secrets.
      const comp = component;
      const { secrets, repoauth } = comp;

      delete comp.secrets;
      delete comp.repoauth;

      // try the old secrets / repoauth
      comp.secrets = secrets;
      comp.repoauth = repoauth;
    });

    messToHash = message.type + message.version + JSON.stringify(appSpecsCopy) + message.timestamp + message.signature;
    messageHASH = await generalService.messageHash(messToHash);
  }

  if (messageHASH !== message.hash) {
    log.error(`Hashes dont match - expected - ${message.hash} - calculated - ${messageHASH} for the message ${JSON.stringify(message)}`);
    throw new Error('Invalid Flux App hash received');
  }

  // ToDo: fix this function. Should just return true / false and the upper layer deals with it,
  // none of this needs to be async, crypto.createHash is synchronous
  return true;
}

/**
 * Verify app message signature
 * @param {string} type - Message type
 * @param {number} version - Message version
 * @param {object} appSpec - App specifications
 * @param {number} timestamp - Message timestamp
 * @param {string} signature - Message signature
 * @returns {Promise<boolean>} True if signature is valid
 */
async function verifyAppMessageSignature(type, version, appSpec, timestamp, signature) {
  if (!appSpec || typeof appSpec !== 'object' || Array.isArray(appSpec) || typeof timestamp !== 'number' || typeof signature !== 'string' || typeof version !== 'number' || typeof type !== 'string') {
    throw new Error('Invalid Flux App message specifications');
  }
  // signature is already validated as string in the if check above, no need to ensureString
  const messageToVerify = type + version + JSON.stringify(appSpec) + timestamp;
  let isValidSignature = verificationHelper.verifyMessage(messageToVerify, appSpec.owner, signature); // only btc
  if (timestamp > 1688947200000) {
    isValidSignature = signatureVerifier.verifySignature(messageToVerify, appSpec.owner, signature); // btc, eth
  }
  if (isValidSignature !== true && appSpec.version <= 3) {
    // as of specification changes, adjust our appSpecs order of owner and repotag
    // in new scheme it is always version, name, description, owner, repotag... Old format was version, name, description, repotag, owner
    const appSpecsCopy = JSON.parse(JSON.stringify(appSpec));
    delete appSpecsCopy.version;
    delete appSpecsCopy.name;
    delete appSpecsCopy.description;
    delete appSpecsCopy.repotag;
    delete appSpecsCopy.owner;
    const appSpecOld = {
      version: appSpec.version,
      name: appSpec.name,
      description: appSpec.description,
      repotag: appSpec.repotag,
      owner: appSpec.owner,
      ...appSpecsCopy,
    };
    const messageToVerifyB = type + version + JSON.stringify(appSpecOld) + timestamp;
    isValidSignature = verificationHelper.verifyMessage(messageToVerifyB, appSpec.owner, signature); // only btc
    if (timestamp > 1688947200000) {
      isValidSignature = signatureVerifier.verifySignature(messageToVerifyB, appSpec.owner, signature); // btc, eth
    }
    // fix for repoauth / secrets order change for apps created after 1750273721000
  } else if (isValidSignature !== true && appSpec.version === 7) {
    const appSpecsClone = JSON.parse(JSON.stringify(appSpec));
    appSpecsClone.compose.forEach((component) => {
      // previously the order was secrets / repoauth. Now it's repoauth / secrets.
      const comp = component;
      const { secrets, repoauth } = comp;
      delete comp.secrets;
      delete comp.repoauth;
      // try the old secrets / repoauth
      comp.secrets = secrets;
      comp.repoauth = repoauth;
    });
    const messageToVerifyC = type + version + JSON.stringify(appSpecsClone) + timestamp;
    // we can just use the btc / eth verifier as v7 specs came out at 1688749251
    isValidSignature = signatureVerifier.verifySignature(messageToVerifyC, appSpec.owner, signature);
  }
  if (isValidSignature !== true) {
    log.debug(`${messageToVerify}, ${appSpec.owner}, ${signature}`);
    const errorMessage = isValidSignature === false ? 'Received signature is invalid or Flux App specifications are not properly formatted' : isValidSignature;
    throw new Error(errorMessage);
  }
  return true;
}

/**
 * Check if app update only changes the expire property
 * @param {object} newSpec - New app specifications
 * @param {object} existingSpec - Existing app specifications
 * @returns {boolean} True if only expire property is changed
 */
/**
 * Deep equality check for two values, ignoring property order in objects
 * @param {*} a - First value
 * @param {*} b - Second value
 * @returns {boolean} True if deeply equal
 */
function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null) return a === b;
  if (typeof a !== typeof b) return false;

  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  if (typeof a === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    // eslint-disable-next-line no-restricted-syntax
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }

  return false;
}

function isExpireOnlyUpdate(newSpec, existingSpec) {
  if (!existingSpec || !newSpec) {
    log.info('[isExpireOnlyUpdate] Missing spec - existingSpec:', !!existingSpec, 'newSpec:', !!newSpec);
    return false;
  }

  // Create copies to compare without expire
  const newCopy = JSON.parse(JSON.stringify(newSpec));
  const existingCopy = JSON.parse(JSON.stringify(existingSpec));

  // Remove expire from both (and height/hash which are added by system)
  // Remove enterprise — after decryption its content is represented in compose/contacts,
  // and the encrypted blob differs between updates due to re-encryption
  delete newCopy.expire;
  delete existingCopy.expire;
  delete newCopy.height;
  delete existingCopy.height;
  delete newCopy.hash;
  delete existingCopy.hash;
  delete newCopy.enterprise;
  delete existingCopy.enterprise;

  // Use deep equality check that ignores property order
  const isEqual = deepEqual(newCopy, existingCopy);
  if (!isEqual) {
    log.info('[isExpireOnlyUpdate] Specs differ after removing expire/height/hash');
  } else {
    log.info(`[isExpireOnlyUpdate] Specs match for app ${newSpec.name || existingSpec.name}`);
  }

  return isEqual;
}

/**
 * Verify app message update signature
 * @param {string} type - Message type
 * @param {number} version - Message version
 * @param {object} appSpec - App specifications
 * @param {number} timestamp - Message timestamp
 * @param {string} signature - Message signature
 * @param {string} appOwner - App owner address
 * @param {number} daemonHeight - Daemon height
 * @param {object} previousAppSpec - Previous app specification for usersToExtend expire-only comparison
 * @returns {Promise<boolean>} True if signature is valid
 */
async function verifyAppMessageUpdateSignature(type, version, appSpec, timestamp, signature, appOwner, daemonHeight, previousAppSpec) {
  if (!appSpec || typeof appSpec !== 'object' || Array.isArray(appSpec) || typeof timestamp !== 'number' || typeof signature !== 'string' || typeof version !== 'number' || typeof type !== 'string') {
    throw new Error('Invalid Flux App message specifications');
  }

  // signature is already validated as string in the if check above, no need to ensureString
  let marketplaceApp = false;
  let supportTeamAddresses = [];
  const messageToVerify = type + version + JSON.stringify(appSpec) + timestamp;
  let isValidSignature = signatureVerifier.verifySignature(messageToVerify, appOwner, signature); // btc, eth
  if (isValidSignature !== true) {
    const teamSupportAddresses = getChainTeamSupportAddressUpdates();
    if (teamSupportAddresses.length > 0) {
      const intervals = teamSupportAddresses.filter((interval) => interval.height <= daemonHeight); // if an app message was sent on block before the team support address was activated, will be empty array
      if (intervals && intervals.length) {
        const addressInfo = intervals[intervals.length - 1]; // always defined
        if (addressInfo && addressInfo.height && daemonHeight >= addressInfo.height) { // unneeded check for safety
          supportTeamAddresses = supportAddressesOf(addressInfo);
          const numbersOnAppName = appSpec.name.match(/\d+/g);
          if (numbersOnAppName && numbersOnAppName.length > 0) {
            const dateBeforeReleaseMarketplace = Date.parse('2020-01-01');
            // eslint-disable-next-line no-restricted-syntax
            for (const possibleTimestamp of numbersOnAppName) {
              if (Number(possibleTimestamp) > dateBeforeReleaseMarketplace) {
                marketplaceApp = true;
                break;
              }
            }
            if (marketplaceApp) {
              isValidSignature = verifySignatureFromAny(messageToVerify, supportTeamAddresses, signature); // btc, eth
            }
          }
        }
      }
    }
  }

  if (isValidSignature !== true && appSpec.version <= 3) {
    // Handle old specification format
    const appSpecsCopy = JSON.parse(JSON.stringify(appSpec));
    delete appSpecsCopy.version;
    delete appSpecsCopy.name;
    delete appSpecsCopy.description;
    delete appSpecsCopy.repotag;
    delete appSpecsCopy.owner;

    const appSpecOld = {
      version: appSpec.version,
      name: appSpec.name,
      description: appSpec.description,
      repotag: appSpec.repotag,
      owner: appSpec.owner,
      ...appSpecsCopy,
    };

    const messageToVerifyB = type + version + JSON.stringify(appSpecOld) + timestamp;
    isValidSignature = signatureVerifier.verifySignature(messageToVerifyB, appOwner, signature); // btc, eth
    if (isValidSignature !== true && marketplaceApp) {
      isValidSignature = verifySignatureFromAny(messageToVerifyB, supportTeamAddresses, signature); // btc, eth
    }
    // fix for repoauth / secrets order change for apps created after 1750273721000
  } else if (isValidSignature !== true && appSpec.version === 7) {
    const appSpecsClone = JSON.parse(JSON.stringify(appSpec));
    appSpecsClone.compose.forEach((component) => {
      // previously the order was secrets / repoauth. Now it's repoauth / secrets.
      const comp = component;
      const { secrets, repoauth } = comp;
      delete comp.secrets;
      delete comp.repoauth;
      // try the old secrets / repoauth
      comp.secrets = secrets;
      comp.repoauth = repoauth;
    });
    const messageToVerifyC = type + version + JSON.stringify(appSpecsClone) + timestamp;
    // we can just use the btc / eth verifier as v7 specs came out at 1688749251
    isValidSignature = signatureVerifier.verifySignature(messageToVerifyC, appOwner, signature);
    if (isValidSignature !== true && marketplaceApp) {
      isValidSignature = verifySignatureFromAny(messageToVerifyC, supportTeamAddresses, signature);
    }
  }

  // Check if usersToExtend can sign this update (only for expire-only changes)
  // Uses previousAppSpec (from permanent messages) for the expire-only comparison,
  // so this works even when the app has expired from globalAppsInformation (e.g. during resync)
  // Callers are responsible for decrypting previousAppSpec before passing it in
  // (getPreviousAppSpecifications and processMessages both do this)
  const usersToExtend = config.fluxapps.usersToExtend || [];
  if (isValidSignature !== true && usersToExtend.length > 0 && previousAppSpec) {
    let canCompareSpecs = true;
    let newSpecToCompare = appSpec;
    const prevSpecToCompare = previousAppSpec;
    if (appSpec.version >= 8 && appSpec.enterprise) {
      // eslint-disable-next-line global-require
      const fluxService = require('../fluxService');
      if (await fluxService.isSystemSecure()) {
        const decrypted = await checkAndDecryptAppSpecs(appSpec, { daemonHeight, owner: previousAppSpec.owner || appOwner });
        newSpecToCompare = specificationFormatter(decrypted);
      } else {
        canCompareSpecs = false;
      }
    }
    // Consensus note: non-secure nodes can't decrypt enterprise specs, so
    // canCompareSpecs=false and the isExpireOnlyUpdate check is skipped —
    // they accept any usersToExtend-signed update. Secure (Arcane) nodes
    // enforce expire-only. This means secure and non-secure nodes can reach
    // different validity verdicts for the same message. Interim tradeoff:
    // master's alternative is worse (throws on decrypt failure, permanently
    // marks the hash as messageNotFound, creating data holes). Will be
    // resolved by Arcane attestations — Arcane nodes sign a verification
    // attestation that any node can validate using the attestation pubkey,
    // eliminating the need for per-node decryption.
    // eslint-disable-next-line no-restricted-syntax
    for (const userToExtend of usersToExtend) {
      const isValidUserToExtendSignature = signatureVerifier.verifySignature(messageToVerify, userToExtend, signature);
      if (isValidUserToExtendSignature === true && (!canCompareSpecs || isExpireOnlyUpdate(newSpecToCompare, prevSpecToCompare))) {
        log.info(`App ${appSpec.name} expire extension signed by userToExtend address ${userToExtend}`);
        isValidSignature = true;
        break;
      }
    }
  }

  if (isValidSignature !== true) {
    log.debug(`${messageToVerify}, ${appOwner}, ${signature}`);
    const errorMessage = isValidSignature === false ? 'Received signature does not correspond with Flux App owner or Flux App specifications are not properly formatted' : isValidSignature;
    throw new Error(errorMessage);
  }

  return true;
}

/**
 * Request app message from network
 * @param {string} hash - Message hash to request
 * @returns {Promise<void>}
 */
async function requestAppMessage(hash) {
  // some message type request app message, message hash
  // peer responds with data from permanent database or temporary database. If does not have it requests further
  const message = {
    type: 'fluxapprequest',
    version: 1,
    hash,
  };
  await fluxCommunicationMessagesSender.broadcastMessageToAll(message);
}

/**
 * Request multiple app messages from network
 * @param {Array} apps - List of apps with hash property
 * @param {boolean} incoming - If true, request from incoming peers
 * @returns {Promise<void>}
 */
async function requestAppsMessage(apps, incoming) {
  // some message type request app message, message hash
  // peer responds with data from permanent database or temporary database. If does not have it requests further
  const message = {
    type: 'fluxapprequest',
    version: 2,
    hashes: apps.map((a) => a.hash),
  };

  if (incoming) {
    await fluxCommunicationMessagesSender.broadcastMessageToRandomIncoming(message);
  } else {
    await fluxCommunicationMessagesSender.broadcastMessageToRandomOutgoing(message);
  }
}

/**
 * Request app message via API
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {Promise<void>}
 */
async function requestAppMessageAPI(req, res) {
  try {
    // only flux team and node owner can do this
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }

    let { hash } = req.params;
    hash = hash || req.query.hash;

    if (!hash) {
      throw new Error('No Flux App Hash specified');
    }
    requestAppMessage(hash);
    const resultsResponse = messageHelper.createSuccessMessage(`Application hash ${hash} requested from the network`);
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errMessage = messageHelper.createErrorMessage(error.message, error.name, error.code);
    res.json(errMessage);
  }
}

/**
 * Check if app message exists in permanent storage
 * @param {string} hash - Message hash to check
 * @returns {Promise<object|boolean>} Message object if found, false otherwise
 */
async function checkAppMessageExistence(hash) {
  const dbopen = dbHelper.databaseConnection();
  const appsDatabase = dbopen.db(config.database.appsglobal.database);
  const appsQuery = { hash };
  const appsProjection = {};
  // a permanent global zelappmessage looks like this:
  // const permanentAppMessage = {
  //   type: messageType,
  //   version: typeVersion,
  //   appSpecifications: appSpecFormatted,
  //   hash: messageHASH,
  //   timestamp,
  //   signature,
  //   txid,
  //   height,
  //   valueSat,
  // };
  const appResult = await dbHelper.findOneInDatabase(appsDatabase, globalAppsMessages, appsQuery, appsProjection);
  if (appResult) {
    return appResult;
  }
  return false;
}

/**
 * Sets each stored message's chain facts - txid, height and payment - to this node's record of
 * its payment where they differ. A payment mined again in another block after a reorg is recorded
 * at its new height, and the message it places follows. It writes no registry row
 * (storeGoverningAppSpecifications does).
 * @param {Array<{hash: string, txid: string, height: number, value: number}>} records
 * @returns {Promise<string[]>} the names of the apps with a message that moved
 */
async function moveStoredMessagesToPayments(records) {
  if (records.length === 0) return [];
  const appsDatabase = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const stored = await dbHelper.findInDatabase(
    appsDatabase,
    globalAppsMessages,
    { hash: { $in: records.map((record) => record.hash) } },
    {
      projection: {
        _id: 0, hash: 1, txid: 1, height: 1, valueSat: 1, 'appSpecifications.name': 1,
      },
    },
  );
  const recordOf = new Map(records.map((record) => [record.hash, record]));
  const operations = [];
  const moved = new Set();
  stored.forEach((message) => {
    const record = recordOf.get(message.hash);
    if (message.txid === record.txid && message.height === record.height && message.valueSat === record.value) return;
    log.warn(`App message ${message.hash} of ${message.appSpecifications.name} was stored at txid ${message.txid} height ${message.height}, `
      + `this node's payment record is txid ${record.txid} height ${record.height}; taking the record's`);
    operations.push({
      updateOne: {
        filter: { hash: message.hash },
        update: { $set: { txid: record.txid, height: record.height, valueSat: record.value } },
      },
    });
    moved.add(message.appSpecifications.name);
  });
  if (operations.length) {
    await dbHelper.bulkWriteInDatabase(appsDatabase, globalAppsMessages, operations);
    registryWritten();
  }
  return [...moved];
}

/**
 * Writes the registry row of each app from the message that governs it now
 * (storeAppSpecificationInForce). Which message governs reads the payment records' positions, so
 * it is called once they are written.
 * @param {string[]} appNames
 */
async function storeGoverningAppSpecifications(appNames) {
  // eslint-disable-next-line no-restricted-syntax
  for (const name of appNames) {
    // eslint-disable-next-line no-await-in-loop
    const governing = await governingAppMessage(name);
    // eslint-disable-next-line no-await-in-loop
    if (governing) await storeAppSpecificationInForce({ ...governing.appSpecifications, hash: governing.hash, height: governing.height });
  }
}

/**
 * Resolves messages this node already holds: moves each to this node's record of its payment
 * (moveStoredMessagesToPayments), and writes the registry row of every app they belong to
 * (storeGoverningAppSpecifications). A message whose promotion stopped before its registry row
 * was written is completed here, so the row is written before the hash is marked as resolved.
 * @param {Array<{hash: string, txid: string, height: number, value: number}>} records
 * @returns {Promise<string[]>} the names of the apps with a message that moved
 */
async function alignStoredMessagesWithPayments(records) {
  return registryOperation(async () => {
    const moved = await moveStoredMessagesToPayments(records);
    if (records.length === 0) return moved;
    const appsDatabase = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    const stored = await dbHelper.findInDatabase(
      appsDatabase,
      globalAppsMessages,
      { hash: { $in: records.map((record) => record.hash) } },
      { projection: { _id: 0, 'appSpecifications.name': 1 } },
    );
    await storeGoverningAppSpecifications([...new Set(stored.map((message) => message.appSpecifications.name))]);
    return moved;
  });
}

/**
 * Check if app temporary message exists
 * @param {string} hash - Message hash to check
 * @returns {Promise<object|boolean>} Message object if found, false otherwise
 */
async function checkAppTemporaryMessageExistence(hash) {
  const dbopen = dbHelper.databaseConnection();
  const appsDatabase = dbopen.db(config.database.appsglobal.database);
  const appsQuery = { hash };
  const appsProjection = {};
  // a temporary zelappmessage looks like this:
  // const newMessage = {
  //   appSpecifications: message.appSpecifications,
  //   type: message.type,
  //   version: message.version,
  //   hash: message.hash,
  //   timestamp: message.timestamp,
  //   signature: message.signature,
  //   createdAt: new Date(message.timestamp),
  //   expireAt: new Date(validTill),
  // };
  const tempResult = await dbHelper.findOneInDatabase(appsDatabase, globalAppsTempMessages, appsQuery, appsProjection);
  if (tempResult) {
    return tempResult;
  }
  return false;
}

/**
 * Check if app hash has message
 * @param {string} hash - Hash to check
 * @returns {Promise<boolean>} True if hash has message
 */
async function appHashHasMessage(hash) {
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.daemon.database);
  const query = { hash };
  const update = { $set: { message: true, messageNotFound: false } };
  const options = {};
  await dbHelper.updateOneInDatabase(database, appsHashesCollection, query, update, options);
  return true;
}

/**
 * Check if app hash has message not found
 * @param {string} hash - Hash to check
 * @returns {Promise<boolean>} True if hash has message not found
 */
async function appHashHasMessageNotFound(hash) {
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.daemon.database);
  const query = { hash };
  const update = { $set: { messageNotFound: true } };
  const options = {};
  await dbHelper.updateOneInDatabase(database, appsHashesCollection, query, update, options);
  return true;
}

/**
 * Get temporary app messages via API
 * @param {object} req - Request object
 * @param {object} res - Response object
 */
async function getAppsTemporaryMessages(req, res) {
  try {
    const db = dbHelper.databaseConnection();

    const database = db.db(config.database.appsglobal.database);
    let query = {};
    let { hash } = req.params;
    hash = hash || req.query.hash;
    if (hash) {
      query = { hash };
    }
    // A client tag stays between the nodes that count it: published, it would let
    // anyone match a guess against it.
    const projection = {
      projection: {
        _id: 0, clientTag: 0, clientTagHeight: 0, clientTagCap: 0,
      },
    };
    const results = await dbHelper.findInDatabase(database, globalAppsTempMessages, query, projection);
    const resultsResponse = messageHelper.createDataMessage(results);
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Get permanent app messages via API
 * @param {object} req - Request object
 * @param {object} res - Response object
 */
async function getAppsPermanentMessages(req, res) {
  try {
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);
    const query = {};
    let { hash } = req.params;
    hash = hash || req.query.hash;
    let { owner } = req.params;
    owner = owner || req.query.owner;
    let { appname } = req.params;
    appname = appname || req.query.appname;
    if (hash) {
      query.hash = hash;
    }
    if (owner) {
      query['appSpecifications.owner'] = owner;
    }
    if (appname) {
      query['appSpecifications.name'] = appname;
    }
    const projection = { projection: { _id: 0 } };
    const results = await dbHelper.findInDatabase(database, globalAppsMessages, query, projection);
    const resultsResponse = messageHelper.createDataMessage(results);
    // The answer is built; from here every wait is the reader's. One that takes nothing of it for
    // messageReaderIdleMs has its connection closed.
    res.setTimeout(config.fluxapps.messageReaderIdleMs, () => res.destroy());
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * The newest message of each app `owner` has registered, or of the app `appname`: one entry per
 * app, read through the owner index and newestAppMessageByName.
 * @param {object} req Request, with `owner` or `appname` in its path.
 * @param {object} res Response.
 * @returns {Promise<void>}
 */
async function getNewestAppSpecifications(req, res) {
  try {
    const { owner, appname } = req.params;
    const match = owner ? { 'appSpecifications.owner': owner } : { 'appSpecifications.name': appname };
    const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    const newest = await dbHelper.aggregateInDatabase(database, globalAppsMessages, [
      { $match: match },
      { $sort: dbHelper.NEWEST_APP_MESSAGE_SORT },
      { $group: { _id: '$appSpecifications.name', message: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$message' } },
      { $project: { _id: 0, hash: 1, height: 1, appSpecifications: 1 } },
      { $sort: { 'appSpecifications.name': 1 } },
    ]);
    res.json(messageHelper.createDataMessage(newest));
  } catch (error) {
    log.error(error);
    res.json(messageHelper.createErrorMessage(error.message || error, error.name, error.code));
  }
}

/**
 * Check if app message exists and request it if not found
 * @param {string} hash - Message hash
 * @param {string} txid - Transaction ID
 * @param {number} height - Block height
 * @param {number} valueSat - Transaction value in satoshis
 * @param {number} i - Retry counter
 * @returns {Promise<boolean>} True if message found or stored, false otherwise
 */
/**
 * This node's payment record for an app message hash: the txid, block height and payment its
 * own scan recorded. One record per hash, so a hash paid more than once is placed by the payment
 * the scan recorded for it. A record whose transaction is not on the chain (`notOnChain`) is no
 * payment.
 * @param {string} hash
 * @returns {Promise<{txid: string, height: number, value: number}|null>}
 */
async function paymentRecordOf(hash) {
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.daemon.database);
  const record = await dbHelper.findOneInDatabase(
    database,
    appsHashesCollection,
    { hash, notOnChain: { $ne: true } },
    { projection: { _id: 0, txid: 1, height: 1, value: 1 } },
  );
  return record;
}

/**
 * Stores and promotes an app message whose payment this node's scan recorded, fetching it from
 * peers when this node does not hold it yet. It is placed by this node's record of its payment,
 * whichever payment of the hash the caller came from.
 * @param {string} hash
 * @param {string} txid the payment the caller came from
 * @param {number} height
 * @param {number} valueSat
 * @param {number} [i] attempt
 * @returns {Promise<boolean>} whether the message is stored. False when the payment record
 *   could not be read: the hash stays unresolved and is asked about again.
 */
async function checkAndRequestApp(hash, txid, height, valueSat, i = 0) {
  return registryOperation(async () => {
    let record;
    try {
      record = await paymentRecordOf(hash);
    } catch (error) {
      log.error(`checkAndRequestApp - payment record for ${hash} could not be read, left unresolved: ${error.message}`);
      return false;
    }
    if (!record) {
      log.warn(`checkAndRequestApp - no payment recorded for ${hash} (requested from txid ${txid}), not stored`);
      return false;
    }
    // eslint-disable-next-line no-use-before-define
    return checkAndRequestRecordedApp(hash, record.txid, record.height, record.value, i);
  });
}

async function checkAndRequestRecordedApp(hash, txid, height, valueSat, i = 0) {
  try {
    if (height < config.fluxapps.epochstart) { // do not request testing apps
      return false;
    }

    const appMessageExists = await checkAppMessageExistence(hash);
    if (appMessageExists === false) { // otherwise do nothing
      // we surely do not have that message in permanent storage.
      // check temporary message storage
      // if we have it in temporary storage, get the temporary message
      const tempMessage = await checkAppTemporaryMessageExistence(hash);
      if (tempMessage && typeof tempMessage === 'object' && !Array.isArray(tempMessage)) {
        const specifications = tempMessage.appSpecifications;
        if (!specifications) {
          log.error(`Temp message ${hash} has no specifications! Full message: ${JSON.stringify(tempMessage)}`);
          return false;
        }
        // Re-verify signature against current permanent state before promoting.
        // This prevents a race condition where two updates are both verified against
        // the same permanent state at temp arrival time, but the first one changes
        // the owner before the second is promoted.
        const isUpdate = tempMessage.type === 'fluxappupdate' || tempMessage.type === 'zelappupdate';
        if (isUpdate) {
          const previousAppSpecs = await getPreviousAppSpecifications(specifications, height, tempMessage.timestamp);
          if (previousAppSpecs) {
            const messageVersion = serviceHelper.ensureNumber(tempMessage.version);
            const messageTimestamp = serviceHelper.ensureNumber(tempMessage.timestamp);
            const syncStatus = daemonServiceMiscRpcs.isDaemonSynced();
            const daemonHeight = syncStatus.data.height;
            try {
              await verifyAppMessageUpdateSignature(
                tempMessage.type, messageVersion, specifications, messageTimestamp,
                tempMessage.signature, previousAppSpecs.owner, daemonHeight, previousAppSpecs,
              );
            } catch (error) {
              // Before height 2000000, owner-change races were accepted by the
              // network (re-verification was not deployed until v8.10.0, well
              // after the last known race at h=1880981). Retry with previous
              // owner to replay history as it was.
              if (height < 2000000) {
                const db = dbHelper.databaseConnection();
                const appsDb = db.db(config.database.appsglobal.database);
                const prevOwnerDoc = await dbHelper.findOneInDatabase(
                  appsDb, globalAppsMessages,
                  { 'appSpecifications.name': specifications.name, 'appSpecifications.owner': { $ne: previousAppSpecs.owner } },
                  { projection: { _id: 0, 'appSpecifications.owner': 1 }, sort: { height: -1 } },
                );
                const prevOwner = prevOwnerDoc?.appSpecifications?.owner;
                if (prevOwner) {
                  try {
                    await verifyAppMessageUpdateSignature(
                      tempMessage.type, messageVersion, specifications, messageTimestamp,
                      tempMessage.signature, prevOwner, daemonHeight, previousAppSpecs,
                    );
                  } catch {
                    log.warn(`Promotion re-verification failed for ${specifications.name} (${hash}): ${error.message}`);
                    return false;
                  }
                } else {
                  log.warn(`Promotion re-verification failed for ${specifications.name} (${hash}): ${error.message}`);
                  return false;
                }
              } else {
                log.warn(`Promotion re-verification failed for ${specifications.name} (${hash}): ${error.message}`);
                return false;
              }
            }
          }
        }

        const permanentAppMessage = {
          type: tempMessage.type,
          version: tempMessage.version,
          appSpecifications: specifications,
          hash: tempMessage.hash,
          timestamp: tempMessage.timestamp,
          signature: tempMessage.signature,
          txid: serviceHelper.ensureString(txid),
          height: serviceHelper.ensureNumber(height),
          valueSat: serviceHelper.ensureNumber(valueSat),
        };
        // Import locally to avoid circular dependency
        // eslint-disable-next-line global-require
        const messageStore = require('./messageStore');
        await messageStore.storeAppPermanentMessage(permanentAppMessage);
        // The hash is marked as holding its message only once the message's effect on
        // the registry is written, at each way out below: a failure before that leaves
        // the hash unresolved, and resolving it again writes the registry
        // (alignStoredMessagesWithPayments).

        const syncStatus = daemonServiceMiscRpcs.isDaemonSynced();
        const daemonHeight = syncStatus.data.height;
        // Determine default expire based on whether app was registered after PON fork
        const defaultExpire = height >= config.fluxapps.daemonPONFork ? 88000 : 22000;
        const expire = specifications.expire || defaultExpire;
        let actualExpirationHeight = height + expire;

        // If app was registered before fork block and we are past fork block
        // the chain moves 4x faster, so we need to adjust the expiration
        if (height < config.fluxapps.daemonPONFork && daemonHeight >= config.fluxapps.daemonPONFork) {
          const originalExpirationHeight = height + expire;
          if (originalExpirationHeight > config.fluxapps.daemonPONFork) {
            // Calculate blocks that were supposed to live after fork block
            const blocksAfterFork = originalExpirationHeight - config.fluxapps.daemonPONFork;
            // Multiply by 4 to account for 4x faster chain
            const adjustedBlocksAfterFork = blocksAfterFork * 4;
            // New expiration = fork block + adjusted blocks
            actualExpirationHeight = config.fluxapps.daemonPONFork + adjustedBlocksAfterFork;
          }
        }

        if (actualExpirationHeight > daemonHeight) {
          // we only do this validations if the app can still be currently running to insert it or update it in globalappspecifications
          const appPrices = await getChainParamsPriceUpdates();
          const intervals = appPrices.filter((interval) => interval.height < height);
          const priceSpecifications = intervals[intervals.length - 1]; // filter does not change order
          if (tempMessage.type === 'zelappregister' || tempMessage.type === 'fluxappregister') {
          // check if value is optimal or higher
            let appPrice = await appPricePerMonth(specifications, height, appPrices);
            // Use defaultExpire from outer scope which accounts for PON fork
            const expireIn = specifications.expire || defaultExpire;
            // app prices are ceiled to highest 0.01
            const multiplier = expireIn / defaultExpire;
            appPrice *= multiplier;
            appPrice = Math.ceil(appPrice * 100) / 100;
            if (appPrice < priceSpecifications.minPrice) {
              appPrice = priceSpecifications.minPrice;
            }
            if (valueSat >= appPrice * 1e8) {
              const updateForSpecifications = permanentAppMessage.appSpecifications;
              updateForSpecifications.hash = permanentAppMessage.hash;
              updateForSpecifications.height = permanentAppMessage.height;
              // object of appSpecifications extended for hash and height
              await storeAppSpecificationInForce(updateForSpecifications);
              const appName = specifications.name;
              const pendingUpdates = globalState.getPendingUpdates(appName);
              if (pendingUpdates.length > 0) {
                log.info(`Processing ${pendingUpdates.length} pending updates for ${appName}`);
                // Process updates in order (sorted by height). Each gives back its place in its
                // sender's allowance once its replay has taken a place of its own, or it is dropped.
                try {
                  for (let idx = 0; idx < pendingUpdates.length; idx += 1) {
                    const pendingUpdate = pendingUpdates[idx];
                    try {
                      // It passed the authenticated-link rule when it was queued.
                      // eslint-disable-next-line no-await-in-loop
                      await messageStore.storeAppTemporaryMessage(pendingUpdate.message, { authenticated: true });
                      log.info(`Processed pending update ${idx + 1}/${pendingUpdates.length} for ${appName}`);
                    } catch (error) {
                      // If an update fails, stop processing and clear remaining updates
                      log.warn(`Pending update for ${appName} failed: ${error.message}. Clearing ${pendingUpdates.length - idx} remaining updates.`);
                      globalState.clearPendingUpdates(appName);
                      break;
                    }
                  }
                } finally {
                  pendingUpdates.forEach((pendingUpdate) => pendingUpdate.release?.());
                }
              }
            // every time we ask for a missing app message that is a appregister call after expireGlobalApplications to make sure we don't have on
            } else {
              log.warn(`Apps message ${permanentAppMessage.hash} is underpaid ${valueSat} < ${appPrice * 1e8} - priceSpecs ${JSON.stringify(priceSpecifications)} - specs ${JSON.stringify(specifications)}`);
            }
          } else if (tempMessage.type === 'zelappupdate' || tempMessage.type === 'fluxappupdate') {
            const db = dbHelper.databaseConnection();
            const database = db.db(config.database.appsglobal.database);
            const messageInfo = await dbHelper.findOneInDatabase(
              database,
              globalAppsMessages,
              {
                'appSpecifications.name': specifications.name,
                timestamp: { $lte: tempMessage.timestamp },
              },
              { projection: { _id: 0 }, sort: { height: -1 } },
            );
            if (!messageInfo) {
              log.error(`Last permanent message for ${specifications.name} not found`);
              await appHashHasMessage(hash);
              return true;
            }
            const previousSpecs = messageInfo.appSpecifications;
            // here comparison of height differences and specifications
            // price shall be price for standard registration plus minus already paid price according to old specifics. height remains height valid for 22000 blocks
            let appPrice = await appPricePerMonth(specifications, height, appPrices);
            let previousSpecsPrice = await appPricePerMonth(previousSpecs, messageInfo.height || height, appPrices);
            // Calculate default expire for current and previous apps based on their registration heights
            const defaultExpireCurrent = height >= config.fluxapps.daemonPONFork
              ? config.fluxapps.blocksLasting * 4
              : config.fluxapps.blocksLasting;
            const defaultExpirePrevious = (messageInfo.height || height) >= config.fluxapps.daemonPONFork
              ? config.fluxapps.blocksLasting * 4
              : config.fluxapps.blocksLasting;
            const currentExpireIn = specifications.expire || defaultExpireCurrent;
            const previousExpireIn = previousSpecs.expire || defaultExpirePrevious;
            // app prices are ceiled to highest 0.01
            const multiplierCurrent = currentExpireIn / defaultExpireCurrent;
            appPrice *= multiplierCurrent;
            appPrice = Math.ceil(appPrice * 100) / 100;
            const multiplierPrevious = previousExpireIn / defaultExpirePrevious;
            previousSpecsPrice *= multiplierPrevious;
            previousSpecsPrice = Math.ceil(previousSpecsPrice * 100) / 100;
            // what is the height difference
            const heightDifference = permanentAppMessage.height - messageInfo.height;
            // currentExpireIn is always higher than heightDifference
            const perc = (previousExpireIn - heightDifference) / previousExpireIn; // how much of previous specs was not used yet
            let actualPriceToPay = appPrice * 0.9;
            if (perc > 0) {
              actualPriceToPay = (appPrice - (perc * previousSpecsPrice)) * 0.9; // discount for missing heights. Allow 90%
            }
            actualPriceToPay = Number(Math.ceil(actualPriceToPay * 100) / 100);
            if (actualPriceToPay < priceSpecifications.minPrice) {
              actualPriceToPay = priceSpecifications.minPrice;
            }
            if (valueSat >= actualPriceToPay * 1e8) {
              const updateForSpecifications = permanentAppMessage.appSpecifications;
              updateForSpecifications.hash = permanentAppMessage.hash;
              updateForSpecifications.height = permanentAppMessage.height;
              // object of appSpecifications extended for hash and height
              await storeAppSpecificationInForce(updateForSpecifications);
            } else {
              log.warn(`Apps message ${permanentAppMessage.hash} is underpaid ${valueSat} < ${appPrice * 1e8}`);
            }
          }
          await appHashHasMessage(hash);
          return true;
        } else {
          // App has expired (actualExpirationHeight <= daemonHeight)
          // Clean up stale data from both global and local databases
          // This handles the case where an update message was received after the app expired
          // Only when this message governs the app (appMessageChain). An old update fetched late by
          // the missing-hash sync has long expired by itself, but a newer message may be keeping
          // the app alive, and another owner's registration of a held name governs nothing -
          // ending the app here would drop a paid app from this node and uninstall it.
          if (!await isGoverningAppMessage(specifications.name, permanentAppMessage.hash)) {
            log.info(`App message ${permanentAppMessage.hash} for ${specifications.name} has expired, but does not govern the app. Nothing to clean up.`);
            await appHashHasMessage(hash);
            return true;
          }
          log.warn(`App ${specifications.name} has expired (expiration height ${actualExpirationHeight} <= daemon height ${daemonHeight}). Cleaning up stale data.`);

          const db = dbHelper.databaseConnection();

          // Remove from global apps information if it exists with stale data
          const databaseGlobal = db.db(config.database.appsglobal.database);
          const queryDeleteApp = { name: specifications.name };
          const projectionApps = { projection: { _id: 0, name: 1 } };
          await withRegistryWrite(async () => {
            const existingGlobalApp = await dbHelper.findOneInDatabase(databaseGlobal, globalAppsInformation, queryDeleteApp, projectionApps);
            if (existingGlobalApp) {
              log.warn(`Removing expired app ${specifications.name} from global apps database`);
              await dbHelper.findOneAndDeleteInDatabase(databaseGlobal, globalAppsInformation, queryDeleteApp, projectionApps);
              registryWritten();
            }
          });

          // Check if app is installed locally and remove it
          const databaseLocal = db.db(config.database.appslocal.database);
          const existingLocalApp = await dbHelper.findOneInDatabase(databaseLocal, localAppsInformation, queryDeleteApp, projectionApps);
          if (existingLocalApp) {
            log.warn(`REMOVAL REASON: App expired - ${specifications.name} update received after expiration (messageVerifier)`);
            // Use dynamic require to avoid circular dependency
            // eslint-disable-next-line global-require
            const appUninstaller = require('../appLifecycle/appUninstaller');
            // force: removed by the stored or global spec; no response to end; peers told
            await appUninstaller.removeAppLocally(specifications.name, null, true, false, true);
          }

          await appHashHasMessage(hash);
          return true;
        }
      }

      if (i < 2) {
        await requestAppMessage(hash);
        await serviceHelper.delay(60 * 1000);
        return checkAndRequestApp(hash, txid, height, valueSat, i + 1);
        // additional requesting of missing app messages is done on rescans
      }
      fluxEventBus.publish('app:paidMessageNotHeld', { hash, txid, height });
      return false;
    }
    // Stored already: it follows this node's payment record.
    await alignStoredMessagesWithPayments([{
      hash, txid, height, value: valueSat,
    }]);
    await appHashHasMessage(hash);
    return true;
  } catch (error) {
    log.error(`Error checking and requesting app ${hash}:`, error);
    log.error(`Error details - Message: ${error.message}, Stack: ${error.stack}`);
    return false;
  }
}

/**
 * Check and request multiple app messages in batch
 * @param {object[]} apps - Array of app objects with hash, txid, height, value properties
 * @param {boolean} incoming - Whether messages are incoming
 * @param {number} i - Retry counter
 * @returns {Promise<void>} Completion status
 */
async function checkAndRequestMultipleApps(apps, incoming = false, i = 1) {
  try {
    const numberOfPeers = fluxNetworkHelper.getNumberOfPeers();
    if (numberOfPeers < config.fluxapps.minHashSyncPeers) {
      log.info('checkAndRequestMultipleApps - Not enough connected peers to request missing Flux App messages');
      return;
    }
    await requestAppsMessage(apps, incoming);
    await serviceHelper.delay(30 * 1000);
    const appsToRemove = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const app of apps) {
      // eslint-disable-next-line no-await-in-loop
      const messageReceived = await checkAndRequestApp(app.hash, app.txid, app.height, app.value, 2);
      if (messageReceived) {
        appsToRemove.push(app);
      }
    }
    // eslint-disable-next-line no-param-reassign
    apps = apps.filter((item) => !appsToRemove.includes(item));
    if (apps.length > 0 && i < 5) {
      await checkAndRequestMultipleApps(apps, i % 2 === 0, i + 1);
    }
  } catch (error) {
    log.error(error);
  }
}

module.exports = {
  verifyAppHash,
  verifyAppMessageSignature,
  verifyAppMessageUpdateSignature,
  isExpireOnlyUpdate,
  requestAppMessage,
  requestAppsMessage,
  requestAppMessageAPI,
  checkAppMessageExistence,
  checkAppTemporaryMessageExistence,
  alignStoredMessagesWithPayments,
  moveStoredMessagesToPayments,
  storeGoverningAppSpecifications,
  appHashHasMessage,
  appHashHasMessageNotFound,
  getAppsTemporaryMessages,
  getAppsPermanentMessages,
  getNewestAppSpecifications,
  checkAndRequestApp,
  checkAndRequestMultipleApps,
};
