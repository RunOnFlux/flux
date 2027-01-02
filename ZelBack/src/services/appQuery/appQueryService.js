// App Query Service - Query and information functions for installed apps
const config = require('config');
const dbHelper = require('../dbHelper');
const messageHelper = require('../messageHelper');
const dockerService = require('../dockerService');
const registryManager = require('../appDatabase/registryManager');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appConstants = require('../utils/appConstants');
const mountParser = require('../utils/mountParser');
const { checkAndDecryptAppSpecs, withoutEnterpriseSecrets } = require('../utils/enterpriseHelper');
const { specificationFormatter } = require('../utils/appSpecHelpers');
const fluxCaching = require('../utils/cacheManager');
const serviceHelper = require('../serviceHelper');
const verificationHelper = require('../verificationHelper');
const { Privilege, authOf } = require('../utils/privileges');
const {
  socketAddressesMatch, normalizeSocketAddress, extractIp, bareIp,
} = require('../utils/socketAddressUtils');
const networkStateService = require('../networkStateService');
const peerIdentityService = require('../peerIdentityService');
const primaryRoleChanges = require('../appLifecycle/primaryRoleChanges');
const folderStates = require('../appMonitoring/folderStates');
const syncthingService = require('../syncthingService');
const fluxEventBus = require('../utils/fluxEventBus');
const { callerAddress } = require('../utils/apiSocket');
const log = require('../../lib/log');

const FOLDER_RECORDS_LIMIT = 101;
const FOLDER_RECORDS_AT_ONCE = 8;

// How many folders one question may name: more than a node holds for one reason at once.
const ASKED_FOLDERS_LIMIT = 16;

// Socket addresses of nodes whose named folders are being answered for: one question
// at a time per node.
const askedFoldersAnswering = new Set();

// Socket addresses of nodes whose folder records request is being answered: one at a
// time per node.
const folderRecordsAnswering = new Set();

// Database collections
const globalAppsMessages = config.database.appsglobal.collections.appsMessages;

// Decryption is delegated to fluxbenchd, and many callers can ask about the
// same spec at once (every component's reconcile retry, sweeps, listings). To
// keep that from hammering benchd while it is down or hung: one in-flight
// attempt per spec is shared by concurrent callers, and a failure is
// remembered for a short window during which callers are answered from it
// (lenient callers get the spec back encrypted, strict callers get the
// rethrow) without another benchd call. Failures are deliberately NOT cached
// longer - a long-lived failure cache would delay recovery; successes live in
// the 7-day enterpriseAppDecryptionCache.
const DECRYPT_FAILURE_WINDOW_MS = 60 * 1000;
const decryptFailures = new Map(); // spec hash -> { error, at }
const decryptInFlight = new Map(); // spec hash -> Promise<decrypted spec>

/**
 * Resolves the decrypted spec for one enterprise app via cache, the failure
 * window, or a (shared) fluxbenchd attempt. Throws the decrypt error on
 * failure - the caller decides lenient vs strict handling.
 * @param {object} spec - Enterprise app specification (encrypted)
 * @returns {Promise<object>} Decrypted specification (unformatted)
 */
async function decryptEnterpriseSpec(spec) {
  const cacheKey = spec.hash;
  const cache = fluxCaching.default.enterpriseAppDecryptionCache;

  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const failure = decryptFailures.get(cacheKey);
  if (failure && Date.now() - failure.at < DECRYPT_FAILURE_WINDOW_MS) {
    throw failure.error;
  }

  let inFlight = decryptInFlight.get(cacheKey);
  if (!inFlight) {
    inFlight = (async () => {
      try {
        const decrypted = await checkAndDecryptAppSpecs(spec);
        // Store unformatted in cache with 7-day TTL (configured in cacheManager)
        cache.set(cacheKey, decrypted);
        decryptFailures.delete(cacheKey);
        log.info(`Cached decrypted app for ${spec.name} (${cacheKey})`);
        return decrypted;
      } catch (error) {
        decryptFailures.set(cacheKey, { error, at: Date.now() });
        throw error;
      } finally {
        decryptInFlight.delete(cacheKey);
      }
    })();
    decryptInFlight.set(cacheKey, inFlight);
  }
  return inFlight;
}

/**
 * Decrypt enterprise apps, reporting the ones that could not be read.
 *
 * An enterprise spec carries its components inside the encrypted blob, so a
 * failed decrypt leaves a spec with no components - which is not a valid app
 * and must never be handed out as though it were. Every caller that enumerates
 * components would act on it as "this app has none": the sweep would delete its
 * folders, the blocked-image scan would find no images to block, the update
 * check would find nothing to update. All silent.
 *
 * So the result offers two views of one decryption, and the caller says at the
 * point of use which it needs:
 *
 *   readable   only the specs whose components can be read. What a caller that
 *              ACTS on components takes - it cannot be handed an invalid spec.
 *   unreadable the specs that did not decrypt, to report or defer.
 *   inPlace    every spec in the order asked about, unreadable ones left as
 *              they arrived. What a caller that only DISPLAYS or counts takes -
 *              an app missing from that list would read as uninstalled.
 *
 * One name with named views rather than two near-identical exports: picking the
 * wrong one of those is silent, and a caller that reaches for the whole result
 * where an array is meant fails loudly on the first array method instead.
 * @param {Array} apps - Array of app specifications
 * @param {Object} options - Options for decryption
 * @param {boolean} options.formatSpecs - Whether to format specs (strips metadata like hash, height). Default: true
 * @returns {Promise<{readable: Array, unreadable: Array, inPlace: Array}>}
 */
async function decryptEnterpriseApps(apps, options = {}) {
  const { formatSpecs = true } = options;
  const readable = [];
  const unreadable = [];
  const inPlace = [];

  // eslint-disable-next-line no-restricted-syntax
  for (const spec of apps) {
    const isEnterprise = Boolean(
      spec.version >= 8 && spec.enterprise,
    );
    if (isEnterprise) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const decrypted = await decryptEnterpriseSpec(spec);

        // Apply formatting if requested
        const result = formatSpecs ? specificationFormatter(decrypted) : decrypted;
        readable.push(result);
        inPlace.push(result);
      } catch (error) {
        log.error(`Failed to decrypt enterprise app ${spec.name}: ${error.message}`);
        unreadable.push(spec);
        inPlace.push(spec);
      }
    } else {
      readable.push(spec);
      inPlace.push(spec);
    }
  }
  return { readable, unreadable, inPlace };
}

/**
 * The specifications of the apps installed on this node, from its own table.
 * @param {object} [query] Narrows the read, as a filter on the table.
 * @returns {Promise<object[]>}
 * @throws {Error} When the table cannot be read.
 */
async function installedAppSpecs(query = {}) {
  const appsDatabase = dbHelper.databaseConnection().db(config.database.appslocal.database);
  return dbHelper.findInDatabase(appsDatabase, appConstants.localAppsInformation, query, { projection: { _id: 0 } });
}

/**
 * The installed component a docker app identifier names, with its app. Rejects when the installed
 * apps cannot be read.
 * @param {string} identifier
 * @returns {Promise<{app: object, component: object}|undefined>} undefined when no app whose
 *   specification can be read has it
 */
async function installedComponent(identifier) {
  const bare = dockerService.getBaseAppName(identifier);
  const names = [...new Set([identifier, bare].map((name) => name.slice(name.lastIndexOf('_') + 1)))];
  const { readable } = await decryptEnterpriseApps(await installedAppSpecs({ name: { $in: names } }), { formatSpecs: false });
  const owners = readable.flatMap((app) => (Array.isArray(app.compose)
    ? app.compose.map((component) => ({ app, component, name: `${component.name}_${app.name}` }))
    : [{ app, component: app, name: app.name }]));
  return owners.find(({ name }) => dockerService.getAppIdentifier(name) === identifier);
}

/**
 * The names of the file mounts in a component's volume, as the installed
 * specification of its app gives them: its own and the files other components
 * mount from it.
 * @param {string} identifier The component's container name, e.g. fluxcomp_app, which is its volume's and its synced folder's.
 * @returns {Promise<string[]|null>} Null when the specification cannot be read, or none installed has the component.
 */
async function fileMountNames(identifier) {
  try {
    const owner = await installedComponent(identifier);
    return (owner && mountParser.volumeMountsOf(owner.app, owner.component)?.files) ?? null;
  } catch (error) {
    log.warn(`fileMountNames - the file mounts of ${identifier} could not be read: ${error.message}`);
    return null;
  }
}

/**
 * Whether syncthing replicates a component's volume, by its specification.
 * @param {string} identifier Docker app identifier.
 * @returns {Promise<boolean|null>} null when its specification cannot be read
 */
async function replicates(identifier) {
  try {
    const owner = await installedComponent(identifier);
    return owner ? Boolean(mountParser.getComponentSyncMode(owner.component.containerData)) : null;
  } catch (error) {
    log.warn(`replicates - the specification of ${identifier} could not be read: ${error.message}`);
    return null;
  }
}

/**
 * The names of the apps installed on this node that the network lists at
 * `socketAddress`: what a node that held that address left there. Rejects
 * when either cannot be read.
 * @param {string} socketAddress
 * @returns {Promise<string[]>}
 */
async function installedAppsListedAt(socketAddress) {
  const names = new Set((await installedAppSpecs()).map((app) => app.name));
  return (await registryManager.appsListedAt(socketAddress)).filter((name) => names.has(name));
}

/**
 * To list installed apps. Returns apps from local database.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function installedApps(req, res) {
  try {
    let appsQuery = {};
    if (req && req.params && req.query) {
      let { appname } = req.params;
      appname = appname || req.query.appname;
      if (appname) {
        appsQuery = { name: appname };
      }
    } else if (req && typeof req === 'string') {
      appsQuery = { name: req };
    }

    const apps = await installedAppSpecs(appsQuery);
    const dataResponse = messageHelper.createDataMessage(res ? withoutEnterpriseSecrets(apps) : apps);
    return res ? res.json(dataResponse) : dataResponse;
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res ? res.json(errorResponse) : errorResponse;
  }
}

/**
 * The container fields a public listing carries.
 *
 * An allowlist rather than a filter: the view is built from three of docker's
 * own fields, keeping docker's names and forms, so it holds nothing else and a
 * field docker adds in a future version is absent by default rather than
 * carried until someone notices. A listing assembled this way cannot report an
 * application's image, entrypoint, ports or build metadata; those belong to its
 * owner, and are published from its specification when its specification is
 * public.
 *
 * The same three fields for every application, not a smaller view for some.
 * Choosing per application would put that choice at the exit, where getting it
 * wrong is silent.
 *
 * Names stays docker's array, verbatim. FDM builds /flux{component}_{app} and
 * matches Names[0] exactly, failing closed when it does not - so a bare name,
 * or one with the prefix stripped, takes every g: app out of routing.
 *
 * @param {Array<object>} containers - docker container objects
 * @returns {Array<object>} each container as {Names, State, Status}
 */
function publicContainerView(containers) {
  return containers.map((container) => ({
    Names: container.Names,
    State: container.State,
    Status: container.Status,
  }));
}

/**
 * The containers this node should be routed to: everything running, plus each
 * container a backup or restore took down (globalState.operationStoppedContainers),
 * which was running when the operation began.
 *
 * Not a filter of listAllApps. A container stopped for a backup is still the
 * application's, and leaving it out is FDM dropping that application from
 * haproxy for the length of the backup. A container that was already stopped -
 * a standby's g: component, one its operator stopped, one that crashed - is not
 * listed, whatever operation its app is under.
 *
 * Returns docker's container objects whole, for callers inside this process.
 * The public route answers from listRunningAppsApi, which projects them.
 *
 * @returns {object} Message carrying the container objects.
 */
async function listRunningApps() {
  try {
    let apps = await dockerService.dockerListContainers(false);
    if (apps.length > 0) {
      apps = apps.filter((app) => dockerService.isAppContainer(app));
    }

    const globalState = require('../utils/globalState');
    const { operationStoppedContainers } = globalState;
    if (operationStoppedContainers.size > 0) {
      const allContainers = await dockerService.dockerListContainers(true);
      allContainers
        .filter((container) => operationStoppedContainers.has(container.Names[0].slice(1)))
        .filter((container) => !apps.some((app) => app.Names[0] === container.Names[0]))
        // Kept as docker reports it: FDM treats any container in the list as active
        .forEach((container) => apps.push({ ...container }));
    }

    const modifiedApps = [];
    apps.forEach((app) => {
      // eslint-disable-next-line no-param-reassign
      delete app.HostConfig;
      // eslint-disable-next-line no-param-reassign
      delete app.NetworkSettings;
      // eslint-disable-next-line no-param-reassign
      delete app.Mounts;
      modifiedApps.push(app);
    });
    const appsResponse = messageHelper.createDataMessage(modifiedApps);
    return appsResponse;
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return errorResponse;
  }
}

/**
 * GET /apps/listrunningapps - the public view of the containers this node
 * should be routed to.
 *
 * The response is the same for every caller, which is what lets the route keep
 * its cache: apicache keys an entry on the request URL alone and answers from
 * its store before the handler runs, so anything decided from who is asking is
 * decided once and then served to everyone else.
 *
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {void}
 */
async function listRunningAppsApi(req, res) {
  const response = await listRunningApps();
  if (response.status === 'error') {
    res.json(response);
    return;
  }
  res.json(messageHelper.createDataMessage(publicContainerView(response.data)));
}

/**
 * Component identifiers this node holds by its own account: running here,
 * committed to running and not started yet, or deliberately stopped here by the
 * operator.
 *
 * The answer is about OWNERSHIP, not about what is up. Three sources, because no
 * one of them answers it on its own:
 *
 * - Running containers miss a node becoming the primary, which makes its folder
 *   send before it starts anything. For that whole window the node has decided
 *   but has no container.
 * - The promotion in progress covers that window, and the reconciler's
 *   committedIdentifiers everything asked to run after it. Both are in-memory and
 *   re-derived from live truth, so a FluxOS restart empties them. They are only
 *   ever written when a node wins an election, never re-asserted while it goes on
 *   being the primary.
 * - The operator stop lock is the durable one. `appstop` writes it to hold the
 *   component down HERE - the election skips this node and the reconciler will
 *   not restart it. A lock holds the component only on the node that was its
 *   primary when it was stopped - see appsRuntimeState.operatorHeldIdentifiers.
 *
 * Throws when the lock store cannot be read.
 * @returns {Promise<string[]>} container-name identifiers
 */
async function ownHoldings() {
  const containers = await dockerService.dockerListContainers(false);
  const running = containers
    .map((container) => (container.Names?.[0] || '').replace(/^\//, ''))
    .filter((name) => name.slice(0, 3) === 'zel' || name.slice(0, 4) === 'flux');

  // eslint-disable-next-line global-require
  const appReconciler = require('../appMonitoring/appReconciler');
  const committed = [...appReconciler.committedIdentifiers(), ...primaryRoleChanges.promotingIdentifiers()]
    .map((identifier) => dockerService.getAppIdentifier(identifier));

  const operatorHeld = (await appsRuntimeState.operatorHeldIdentifiers())
    .map((identifier) => dockerService.getAppIdentifier(identifier));

  return [...new Set([...running, ...committed, ...operatorHeld])];
}

function notKnownYet() {
  return messageHelper.createErrorMessage('Which folders send here is not known yet', 'ServiceUnavailable', 503);
}

/**
 * The folders syncthing holds sendreceive, read from its configuration. A
 * paused syncthing answers too: pausing stops a folder moving data, not its
 * configuration being read.
 * @returns {Promise<string[]|null>} folder ids, null when syncthing cannot say
 */
async function sendingFolderIds() {
  try {
    const folders = await syncthingService.getConfigFolders();
    if (!Array.isArray(folders)) return null;
    return folders.filter((folder) => folder.type === 'sendreceive').map((folder) => folder.id);
  } catch {
    return null;
  }
}

/**
 * Each installed app that has a g: component, with the container names of those it
 * has, anchor first (mountParser.anchorComponentIdentifier).
 *
 * Throws when the installed apps cannot be read.
 * @returns {Promise<Array<{app: object, names: string[]}>>}
 */
async function electedApps() {
  const installed = await installedApps();
  if (installed.status !== 'success') throw new Error('the installed apps cannot be read');
  const { inPlace } = await decryptEnterpriseApps(installed.data);
  return inPlace
    .map((app) => ({ app, names: mountParser.gComponentIdentifiers(app).map((identifier) => dockerService.getAppIdentifier(identifier)) }))
    .filter(({ names }) => names.length > 0);
}

/**
 * A holdings list with the anchor of every app it holds any g: component of.
 *
 * A peer on a release that elects one g: component asks only about the anchor,
 * so to it a node holding another of the app's g: components - one whose
 * anchor has not started yet, has stopped on its own, or failed to start -
 * holds nothing, and it starts the app beside it.
 * @param {string[]} holding Container names.
 * @param {Array<{names: string[]}>} apps As electedApps.
 * @returns {string[]}
 */
function withAnchors(holding, apps) {
  const names = new Set(holding);
  apps.forEach((elected) => {
    if (elected.names.some((name) => names.has(name))) names.add(elected.names[0]);
  });
  return [...names];
}

/**
 * What this node holds, both ways a peer reads it: `decided` is its own account
 * (ownHoldings), and `held` adds every component whose folder sends here. A
 * component in `held` and not in `decided` has a sending folder and nothing
 * behind it yet: a primary back from a stop, still deciding whether another
 * holder took over. Each list carries the anchor of every app it holds a g:
 * component of (withAnchors).
 *
 * Throws when the lock store or the installed apps cannot be read.
 * @returns {Promise<{decided: string[], held: string[], apps: object[]}|null>}
 *   `apps` as electedApps; null while syncthing cannot say which folders send here
 */
async function holdingsAccount() {
  const sending = await sendingFolderIds();
  if (sending === null) return null;
  const decided = await ownHoldings();
  const apps = await electedApps();
  return {
    decided: withAnchors(decided, apps),
    held: withAnchors([...decided, ...sending], apps),
    apps,
  };
}

// Whether this node's whole copy of a folder holds data, by folder: syncthing is asked once in
// this time however often peers ask.
const WHOLE_COPY_TTL_MS = 5000;
const wholeCopies = new Map();

/**
 * Whether this node's copy of a folder holds data of the owner's, when it is whole: it has
 * everything its syncthing has heard of. A receiving folder whose files are gone from its disk
 * needs nothing, as syncthing takes that for a change of this node's own: it counts them in
 * receiveOnlyChangedDeletes alone.
 * @param {string} folderId
 * @param {number} now Monotonic ms.
 * @returns {Promise<boolean|null>} null for a copy that is not whole, or while syncthing cannot say.
 */
async function wholeCopyHoldsData(folderId, now) {
  const known = wholeCopies.get(folderId);
  if (known && now - known.at < WHOLE_COPY_TTL_MS) return known.holdsData;
  // eslint-disable-next-line global-require
  const { getFolderSyncCompletion } = require('../appMonitoring/syncthingFolderStateMachine');
  const status = await getFolderSyncCompletion(folderId);
  const whole = status?.state === 'idle' && status.needTotalItems === 0 && !status.receiveOnlyChangedDeletes
    && status.ownedEmptyFiles !== null;
  const holdsData = whole ? status.globalBytes > 0 || status.ownedEmptyFiles > 0 : null;
  wholeCopies.set(folderId, { holdsData, at: now });
  return holdsData;
}

/**
 * The g: components this node could start and does not hold: each has a container
 * here, no operator stop, a whole copy of its data that nothing holds, and nothing keeps
 * any component of its app from running here (runnableHere). What a node that cannot run an
 * app asks before it leaves it to this one.
 * @param {{held: string[], apps: Array<{app: object, names: string[]}>}} account As holdingsAccount.
 * @param {number} now Monotonic ms.
 * @returns {Promise<Object<string, boolean>|undefined>} Whether each one's copy holds data, by
 *   container name; undefined while docker or the records cannot say
 */
async function startableComponents({ held, apps }, now) {
  try {
    // eslint-disable-next-line global-require
    const runnableHere = require('../appLifecycle/runnableHere');
    const [containers, stopped, cannotRunHere] = await Promise.all([
      dockerService.dockerListContainers(true),
      appsRuntimeState.operatorStoppedIdentifiers(),
      runnableHere.readCannotRunHere(),
    ]);
    const built = new Set(containers.flatMap((container) => (container.Names || []).map((name) => name.replace(/^\//, ''))));
    const unavailable = new Set([...held, ...stopped.map((identifier) => dockerService.getAppIdentifier(identifier))]);
    const candidates = apps.filter(({ app }) => !cannotRunHere(app).length)
      .flatMap((elected) => elected.names).filter((name) => built.has(name) && !unavailable.has(name));
    // A folder whose index was dropped reads idle and in need of nothing until the other holders' lists arrive.
    const holds = await Promise.all(candidates.map((name) => appsRuntimeState.dataHold(name)));
    const names = candidates.filter((name, index) => !holds[index]);
    const holdsData = await Promise.all(names.map((name) => wholeCopyHoldsData(name, now)));
    return Object.fromEntries(names.map((name, index) => [name, holdsData[index]]).filter(([, holds]) => holds !== null));
  } catch (error) {
    log.warn(`heldComponents - which components could start here cannot be read: ${error.message}`);
    return undefined;
  }
}

/**
 * Component identifiers this node holds, as a peer is told: its own account,
 * and every component whose folder sends here. The question a primary election
 * asks a peer, and FDM's last way to name a primary.
 *
 * A sending folder is a writer. A primary back from a stop has its folder still
 * sending, paused, and no container or commitment until it has decided whether
 * another holder took over; read without its folder, it answers that it holds
 * nothing, and the holder asking starts the component beside it. Which folders
 * send is read from syncthing; while syncthing cannot say, this node answers
 * that it cannot say yet rather than that it holds nothing.
 *
 * Not filtered to g: components. The list answers "is this component mine", and
 * the callers ask about g: components alone - so filtering would cost a spec
 * lookup to leave out entries nobody looks up.
 *
 * Cached for one second at the route, not the fifteen listrunningapps takes: long
 * enough to bound an anonymous caller to one pass of this work per second, short
 * enough to be meaningless against the tens of seconds the window it closes runs
 * for.
 *
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message carrying an array of container-name identifiers.
 */
async function heldComponents(req, res) {
  try {
    const account = await holdingsAccount();
    if (!account) {
      const notReady = notKnownYet();
      return res ? res.json(notReady) : notReady;
    }
    const response = messageHelper.createDataMessage(account.held);
    return res ? res.json(response) : response;
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res ? res.json(errorResponse) : errorResponse;
  }
}

/**
 * Whether this node holds a component by its own account - running here,
 * committed to start here, or stopped here by its owner. Not its folder: this
 * asks whether a folder that sends here has anything behind it.
 *
 * @param {string} identifier - The component's container name, e.g. fluxcomp_app
 * @returns {Promise<boolean|null>} null when the account cannot be read
 */
async function holdsComponent(identifier) {
  try {
    return (await ownHoldings()).includes(identifier);
  } catch (error) {
    log.error(error);
    return null;
  }
}

// Peers ask what this node holds on every election pass, unauthenticated and
// uncached (each answer is signed for one call), so the account
// behind the answer is read at most once a second however often it is asked.
const HELD_FOR_PEERS_TTL_MS = 1000;
let heldForPeers = null;

/**
 * heldComponents as a peer asks it: `{ held, decided }` (see holdingsAccount) and
 * `startable` (see startableComponents), signed over the challenge the request
 * body carries.
 *
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {Promise<object>} Message carrying the signed `{ held, decided, startable }`.
 */
async function heldComponentsAnswer(req, res) {
  try {
    const seal = peerIdentityService.answerSealer(
      peerIdentityService.AnswerPurpose.HELD_COMPONENTS,
      serviceHelper.ensureObject(req?.body) || {},
    );
    const now = Number(process.hrtime.bigint() / 1000000n);
    if (!heldForPeers || now - heldForPeers.at >= HELD_FOR_PEERS_TTL_MS) {
      const account = await holdingsAccount();
      if (!account) return res.json(notKnownYet());
      const { held, decided } = account;
      heldForPeers = { answer: { held, decided, startable: await startableComponents(account, now) }, at: now };
    }
    return res.json(messageHelper.createDataMessage(await seal(heldForPeers.answer)));
  } catch (error) {
    log.error(error);
    return res.json(messageHelper.createErrorMessage(error.message || error, error.name, error.code));
  }
}

/**
 * Syncthing folder ids this node has promoted to sendreceive - the folders it
 * holds the writable copy of.
 *
 * Asked by a peer before it promotes a folder of its own. Promotion is decided
 * from each node's own view of the holder list, and those views fill in at
 * different moments, so two nodes can each conclude they are the one - the first
 * while it is briefly the only holder it knows of, the second once it can see
 * more and wins the tiebreak among them. Neither revisits the decision, because a
 * promoted folder never re-enters the election. Nothing else carries this: folder
 * type is local syncthing config, and at genesis the promoted node has no data
 * yet, so the has-data signal is silent exactly when it is needed.
 *
 * Served from the set the syncthing monitor refreshes each pass, not by reading
 * syncthing per request: the route is unauthenticated and reachable by any peer,
 * so an on-demand read would be an amplifier into syncthing, and the API has no
 * rate limiting of its own. It is also then O(1), so it needs no response cache
 * and carries no staleness beyond one monitor pass.
 *
 * `ready` is what stops a booting node being read as a free one. Before the
 * monitor's first pass this node cannot distinguish "I hold nothing" from "I have
 * not looked", and answering the first would invite a peer to promote alongside a
 * folder this node is already holding. The asker treats an unready peer as a
 * reason to wait rather than a clearance.
 *
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message carrying { ready, folders }.
 */
async function promotedFolders(req, res) {
  try {
    // eslint-disable-next-line global-require
    const globalState = require('../utils/globalState');
    const ids = globalState.promotedFolderIds;
    const response = messageHelper.createDataMessage({
      ready: ids !== null,
      folders: ids === null ? [] : [...ids],
    });
    return res ? res.json(response) : response;
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res ? res.json(errorResponse) : errorResponse;
  }
}

/**
 * Whether the node asking for folder records holds the folder's app, as this node does.
 *
 * `from` is the caller's socket address, covered by its signature: the request has to
 * come from that address's IP, the signing key has to own the node listed there, and
 * the network has to list an app installed here at it whose component's folder this is.
 *
 * @param {object} req Request.
 * @param {object} body The request body.
 * @returns {Promise<boolean>}
 */
/**
 * The address a folder request says it comes from: `asker` in a version 2
 * request, whose `from` is its signer's collateral, and `from` in version 1.
 * @param {object} body The request body.
 * @returns {*}
 */
function callerOf(body) {
  return body.version === 2 ? body.asker : body.from;
}

/**
 * The collateral a version 2 request's signer is listed under, once the
 * request's signature has been checked: who a signed answer to it is for.
 * @param {object} body The request body.
 * @param {boolean} signatureChecked Whether callerIsFluxnode took the request.
 * @returns {string|undefined}
 */
function provenAsker(body, signatureChecked) {
  return signatureChecked && body.version === 2 && !body.pubKey ? body.from : undefined;
}

/**
 * The folders of the apps installed here that the network lists at the caller's
 * address too: the folders the caller holds as this node does. `from` is the caller's
 * socket address, covered by its signature: the request has to come from that
 * address's IP, and the signing key has to own the node listed there.
 * @param {object} req Request.
 * @param {object} body The request body.
 * @returns {Promise<Set<string>>} Folder ids; none for a caller that proves neither.
 */
async function foldersHeldByCaller(req, body) {
  const from = callerOf(body);
  if (typeof from !== 'string') return new Set();
  const source = bareIp(callerAddress(req));
  if (!source || source !== extractIp(from)) return new Set();
  if (!(await callerIsFluxnode(body, { socketAddress: from }))) return new Set();
  const names = await installedAppsListedAt(from);
  if (!names.length) return new Set();
  const { readable } = await decryptEnterpriseApps(await installedAppSpecs({ name: { $in: names } }), { formatSpecs: false });
  return new Set(readable.flatMap((app) => (Array.isArray(app.compose)
    ? app.compose.map((component) => `flux${component.name}_${app.name}`)
    : [])));
}

async function callerHoldsFolder(req, body) {
  return typeof body.folder === 'string' && (await foldersHeldByCaller(req, body)).has(body.folder);
}

/**
 * What this node says of one folder to another holder of its app that names it
 * (askedFolders), read from this node's syncthing as the question is answered.
 *
 *   own    - this node's own copy: `running` (its folder is neither paused nor halted),
 *            `diskHoldsItsData` (a look at its volume found the data its index lists:
 *            true or false, null while no look made for this asker has established
 *            it - volumeLooks), `needsNothing` (it has every file the cluster lists)
 *            and `listsData` (its own index lists any of the owner's data). Each is
 *            null where syncthing does not say.
 *   global - `listsData`: whether the index of the whole cluster, as this node holds
 *            it, lists any of the owner's data; null when that cannot be said.
 *   asker  - how this node's syncthing reads the asker's copy: `remoteState`, and the
 *            items and deletions it counts the asker as needing. Left out when this
 *            node knows no device by the asker's address.
 *
 * Nothing is answered for a folder whose status syncthing does not give. A paused
 * folder answers `own.running` false and nothing else: syncthing reads none of its index.
 * @param {string} folderId
 * @param {string} asker The asking holder's socket address.
 * @param {string} since Since when the asker asks about the folder, as it says.
 * @returns {Promise<object|undefined>}
 */
async function askedFolderAnswer(folderId, asker, since) {
  /* eslint-disable global-require */
  const stateMachine = require('../appMonitoring/syncthingFolderStateMachine');
  const volumeLooks = require('../appMonitoring/volumeLooks');
  const { peerDeviceId } = require('../appMonitoring/peerFolderLiveness');
  const fileMounts = require('../appSystem/fileMounts');
  /* eslint-enable global-require */
  const { status, reason } = await stateMachine.probeFolderSyncCompletion(folderId);
  if (!status) {
    return reason === 'paused' ? {
      own: {
        running: false, diskHoldsItsData: null, needsNothing: null, listsData: null,
      },
      global: { listsData: null },
    } : undefined;
  }
  const folderPath = `${appConstants.appsFolder}${folderId}`;
  const diskHoldsItsData = volumeLooks.askedBy(folderId, asker, since, () => stateMachine.volumeHoldsItsData(folderId, folderPath));
  // Of an index without bytes, the files that are not a file mount's own empty ones.
  let ownEmptyFiles = 0;
  if (status.localBytes === 0 && status.localFiles > 0) {
    const names = await fileMountNames(folderId);
    const nodesOwn = names && await fileMounts.emptyFilesIndexed(folderId, names);
    ownEmptyFiles = nodesOwn ? Math.max(0, status.localFiles - nodesOwn.local) : null;
  }
  const hasFigures = Number.isFinite(status.localBytes) && Number.isInteger(status.localFiles);
  const answer = {
    own: {
      running: status.state !== 'error',
      diskHoldsItsData,
      needsNothing: Number.isFinite(status.needBytes) && Number.isInteger(status.needFiles) ? status.needBytes === 0 && status.needFiles === 0 : null,
      listsData: !hasFigures || ownEmptyFiles === null ? null : status.localBytes > 0 || ownEmptyFiles > 0,
    },
    global: { listsData: status.ownedEmptyFiles === null ? null : status.globalBytes > 0 || status.ownedEmptyFiles > 0 },
  };
  const device = await peerDeviceId(asker);
  const read = device ? await syncthingService.getDbCompletion({ folder: folderId, device }).catch(() => null) : null;
  if (read) answer.asker = { remoteState: read.remoteState ?? 'unknown', needItems: read.needItems ?? null, needDeletes: read.needDeletes ?? null };
  return answer;
}

/**
 * What this node says of the folders a question names (askedFolderAnswer): of each it
 * holds whose app the asker holds too, and of no other. One question at a time per
 * asker, and of ASKED_FOLDERS_LIMIT folders at most.
 *
 * Always an object, with no folder in it when none is answered: an answer that
 * carries no `asked` at all is that of a release that does not answer for named
 * folders, and its asker reads it so (peerFolderLiveness `answersNamedFolders`).
 * @param {object} req Request.
 * @param {object} body The request body, whose `asked` names folders, each with since when.
 * @returns {Promise<object>} By folder id.
 */
async function askedFolderAnswers(req, body) {
  const asked = serviceHelper.ensureObject(body.asked);
  const names = asked && !Array.isArray(asked) ? Object.keys(asked).slice(0, ASKED_FOLDERS_LIMIT) : [];
  if (!names.length) return {};
  const held = await foldersHeldByCaller(req, body);
  const answered = names.filter((folderId) => held.has(folderId));
  if (!answered.length) return {};
  const asker = normalizeSocketAddress(callerOf(body));
  if (askedFoldersAnswering.has(asker)) return {};
  askedFoldersAnswering.add(asker);
  try {
    const answers = {};
    // eslint-disable-next-line no-restricted-syntax
    for (const folderId of answered) {
      // eslint-disable-next-line no-await-in-loop
      const answer = await askedFolderAnswer(folderId, asker, String(asked[folderId])).catch((error) => {
        log.warn(`promotedFolderHoldings - ${folderId} is not answered for ${asker}: ${error.message}`);
        return undefined;
      });
      if (answer) answers[folderId] = answer;
    }
    return answers;
  } finally {
    askedFoldersAnswering.delete(asker);
  }
}

/**
 * This node's records of items of a folder, for a standby asking whether a delete of
 * ours ever reached it. A request per item into syncthing and the names of a tenant's
 * files, so it answers the Flux team, or a node that holds the folder's app
 * (callerHoldsFolder) one request at a time, and asks about FOLDER_RECORDS_LIMIT items
 * at most.
 *
 * @param {object} req Request. The body carries `folder` and `items`.
 * @param {object} res Response.
 * @returns {object} Message carrying { folder, records }, a record being { deleted, version }.
 */
async function folderRecords(req, res) {
  try {
    if (!networkStateService.isReady()) {
      const notReady = messageHelper.createErrorMessage('Network state is not ready', 'ServiceUnavailable', 503);
      return res ? res.status(503).json(notReady) : notReady;
    }
    const body = serviceHelper.ensureObject(req?.body) || {};
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    if (authorized !== true && !(await callerHoldsFolder(req, body))) {
      const refused = messageHelper.errUnauthorizedMessage();
      return res ? res.json(refused) : refused;
    }
    const { folder, items } = body;
    if (typeof folder !== 'string' || !Array.isArray(items) || !items.length || items.length > FOLDER_RECORDS_LIMIT
      || !items.every((item) => typeof item === 'string')) {
      throw new Error('folder and between 1 and 101 items are required');
    }
    const caller = authorized === true ? null : normalizeSocketAddress(callerOf(body));
    if (caller && folderRecordsAnswering.has(caller)) {
      const busy = messageHelper.createErrorMessage(`A folder records request from ${caller} is already being answered`, 'TooManyRequests', 429);
      return res ? res.json(busy) : busy;
    }
    if (caller) folderRecordsAnswering.add(caller);
    try {
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.FOLDER_RECORDS_BEFORE_READ, folder);
      const records = {};
      const batches = [];
      for (let start = 0; start < items.length; start += FOLDER_RECORDS_AT_ONCE) {
        batches.push(items.slice(start, start + FOLDER_RECORDS_AT_ONCE));
      }
      // eslint-disable-next-line no-restricted-syntax
      for (const batch of batches) {
        // eslint-disable-next-line no-await-in-loop
        const answers = await Promise.all(batch.map((item) => syncthingService.getDbFile(folder, item)));
        batch.forEach((item, index) => {
          const local = answers[index]?.local;
          if (local) records[item] = { deleted: local.deleted === true, version: local.version };
        });
      }
      const seal = peerIdentityService.answerSealer(peerIdentityService.AnswerPurpose.FOLDER_RECORDS, body, provenAsker(body, authorized !== true));
      const response = messageHelper.createDataMessage(await seal({ folder, records }));
      return res ? res.json(response) : response;
    } finally {
      if (caller) folderRecordsAnswering.delete(caller);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res ? res.json(errorResponse) : errorResponse;
  }
}

/**
 * Every container of an application on this node, running or not.
 *
 * Returns docker's container objects whole, for callers inside this process.
 * The public route answers from listAllAppsApi, which projects them.
 *
 * @returns {object} Message carrying the container objects.
 */
async function listAllApps() {
  try {
    let apps = await dockerService.dockerListContainers(true);
    if (apps.length > 0) {
      apps = apps.filter((app) => dockerService.isAppContainer(app));
    }
    const modifiedApps = [];
    apps.forEach((app) => {
      // eslint-disable-next-line no-param-reassign
      delete app.HostConfig;
      // eslint-disable-next-line no-param-reassign
      delete app.NetworkSettings;
      // eslint-disable-next-line no-param-reassign
      delete app.Mounts;
      modifiedApps.push(app);
    });
    return messageHelper.createDataMessage(modifiedApps);
  } catch (error) {
    log.error(error);
    return messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
  }
}

/**
 * GET /apps/listallapps - the public view of every container on this node.
 *
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {void}
 */
async function listAllAppsApi(req, res) {
  const response = await listAllApps();
  if (response.status === 'error') {
    res.json(response);
    return;
  }
  res.json(messageHelper.createDataMessage(publicContainerView(response.data)));
}

/**
 * To get latest application specification API version.
 * @param {object} req Request.
 * @param {object} res Response.
 */
async function getlatestApplicationSpecificationAPI(req, res) {
  const latestSpec = config.fluxapps.latestAppSpecification || 1;

  const message = messageHelper.createDataMessage(latestSpec);

  res.json(message);
}

/**
 * To get application original owner.
 * @param {object} req Request.
 * @param {object} res Response.
 */
async function getApplicationOriginalOwner(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    if (!appname) {
      throw new Error('No Application Name specified');
    }
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);
    const projection = {
      projection: {
        _id: 0,
      },
    };
    log.info(`Searching register permanent messages for ${appname}`);
    const appsQuery = {
      'appSpecifications.name': appname,
      type: 'fluxappregister',
    };
    const permanentAppMessage = await dbHelper.findInDatabase(database, globalAppsMessages, appsQuery, projection);
    const lastAppRegistration = permanentAppMessage[permanentAppMessage.length - 1];
    const ownerResponse = messageHelper.createDataMessage(lastAppRegistration.appSpecifications.owner);
    res.json(ownerResponse);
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
 * To get apps installing locations.
 * @param {object} req Request.
 * @param {object} res Response.
 */
async function getAppsInstallingLocations(req, res) {
  try {
    const results = await registryManager.appInstallingLocation();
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
 * To get count of app messages by owner.
 * @param {object} req Request.
 * @param {object} res Response.
 */
async function getAppsMessagesCount(req, res) {
  try {
    let { appowner } = req.params;
    appowner = appowner || req.query.appowner;
    if (!appowner) {
      throw new Error('No Application Owner specified');
    }
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);

    const query = { 'appSpecifications.owner': appowner };

    const count = await dbHelper.countInDatabase(database, globalAppsMessages, query);
    const countResponse = messageHelper.createDataMessage(count);
    res.json(countResponse);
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
 * Whether a request was signed by a node on the deterministic list, for THIS node, now.
 *
 * Three questions, and all three have to hold. The signature says a Fluxnode sent it.
 * `target` says it was sent to this node, so one captured in flight cannot be turned on
 * the rest of the fleet. The timestamp says it was sent recently, on the bound the
 * network already holds every signed broadcast to - which is what makes a captured
 * request expire rather than become a credential.
 *
 * Required at all because this node cannot be told who is calling by the connection: a
 * source address is not a proof, and several nodes share one behind UPnP.
 *
 * ASKED IN THE ORDER THEY COST. The route is open, so everything before the signature
 * runs for whoever sends bytes at it: the shape and the timestamp answer from the body
 * alone, and the signature is checked against the node list before this node looks
 * anything up about itself. Own-address is served from a cached value that expires on a
 * timer, so the read behind it is a status call to the local benchmark daemon rather
 * than work - but which caller is holding the door when the timer expires is still a
 * choice, and it should be one that has proved itself.
 *
 * `target` therefore comes last, and loses nothing by it: it exists to stop a request
 * captured here being replayed at another node, which it does wherever it sits.
 *
 * @param {object} body - the request body, already an object
 * @param {object} [options] - passed to verifySignedFluxnodeMessage: `socketAddress`
 *   requires the signing key to own the node listed at that address
 * @returns {Promise<boolean>}
 */
async function callerIsFluxnode(body, options = {}) {
  if (!body || !(body.pubKey || (body.version === 2 && body.from)) || !body.signature || !body.target) return false;

  // Required here rather than at the top: fluxNetworkHelper reaches back into the
  // application services, and this module is on that path.
  // eslint-disable-next-line global-require
  const fluxNetworkHelper = require('../fluxNetworkHelper');
  // eslint-disable-next-line global-require
  const fluxCommunicationUtils = require('../fluxCommunicationUtils');

  // BOUNDED BOTH WAYS, because only one of them is a freshness question.
  // verifyTimestampInFluxBroadcast asks whether a request is too OLD, which is what
  // makes one captured off the wire stop working. It says nothing about a request
  // stamped for next year, and that is the one a node can mint deliberately: signed
  // once against a chosen target, it authorises whoever holds the body, for as long as
  // they hold it - so what a node may serve only to a node becomes public the moment
  // that body is. The forward bound is the network's own tolerance for clocks that do
  // not agree, and beyond it a timestamp is a choice rather than skew.
  //
  // Freshness first: it establishes that the timestamp is a number, and the forward
  // comparison below is arithmetic on it.
  const now = Date.now();
  if (!fluxCommunicationUtils.verifyTimestampInFluxBroadcast(body, now)) return false;
  if (body.timestamp > now + fluxCommunicationUtils.BROADCAST_CLOCK_SKEW_MS) return false;

  const verified = await fluxNetworkHelper.verifySignedFluxnodeMessage(body, { ...options, addressed: true });
  if (verified !== true) return false;

  const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
  return Boolean(localSocketAddr) && socketAddressesMatch(body.target, localSocketAddr);
}

/**
 * The same answer, plus what each receive-only folder here holds.
 *
 * `holding` is a size and a last-write time per app whose data this node is carrying,
 * which is the tenant's, so it is not served to whoever asks. A caller proves itself
 * the way every node-to-node call on this API does - a signature whose public key is
 * on the deterministic node list - or holds Flux team privilege. The folder ids beside
 * it stay on the open GET, because they are app names and the location table already
 * publishes those.
 *
 * SIGNED FOR ONE RECIPIENT AND ONE MOMENT. `target` is the address of the node being
 * asked, checked against this node's own, so a signature captured in flight cannot be
 * turned on the rest of the fleet. `timestamp` is held to the bound every signed Flux
 * broadcast is held to (verifyTimestampInFluxBroadcast, fluxCommunicationUtils.js) -
 * the network's own figure rather than one chosen here, and wide enough for the clock
 * skew the fleet actually carries.
 *
 * A caller that cannot show either gets the open answer, not an error: a peer too old
 * to sign is not a peer doing something wrong, and it reads an absent `holding` as
 * claiming nothing - which is what the address-order election already expects of it.
 *
 * The answer is signed over the challenge the request body carries, when it
 * carries one.
 *
 * `seeding` is where this node stands in deciding which holder seeds each folder at a
 * cold start (globalState.seedMarks); it carries the same figures as `holding`, so it
 * goes only where `holding` does.
 *
 * `notLookedAt` is every receive-only folder of an installed app this node has not yet
 * looked at (folderStates). A peer about to seed waits on them, so a holder that has
 * not looked is never read as holding nothing.
 *
 * `heldOut` and `volumeGone` are the receive-only folders this node cannot seed because
 * their volume will not mount: under `heldOut` with the volume's image still on the node,
 * so what it holds is unknown, and under `volumeGone` with the image gone, so it holds
 * nothing. A peer about to seed leaves this node out of the choice, and does not seed
 * over a `heldOut` folder unless another holder has data.
 *
 * `asked` answers for the folders the question names, to a node that holds their app
 * (askedFolderAnswers). It is read from syncthing as the question is answered, and
 * never kept: what a holder says of another's copy is true of the moment it is asked.
 *
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message carrying { ready, folders, notLookedAt, heldOut, volumeGone, holding, seeding, asked }.
 */
async function promotedFolderHoldings(req, res) {
  try {
    // eslint-disable-next-line global-require
    const globalState = require('../utils/globalState');
    const ids = globalState.promotedFolderIds;
    const body = serviceHelper.ensureObject(req?.body) || {};

    // NOT READY IS AN ANSWER, AND IT IS OWED IMMEDIATELY. Establishing who the caller is
    // reads the deterministic node list, and the accessors for that WAIT for it to
    // arrive - deliberately, for the callers that cannot tell an unknown list from an
    // empty one. This is on a peer's monitor pass, which is the case that comment names
    // as the one that must not reach it: parked here, the request holds a handler open
    // and the peer that sent it learns nothing until its own probe expires, which it
    // then reads as this node being gone rather than starting.
    //
    // Refused rather than answered, because the open shape cannot say this. `ready`
    // there is syncthing's first pass, set by a different pass from this one, so a
    // node in this state can answer `ready: true` while being unable to say who
    // anybody is - and a peer reads that as this node holding nothing.
    if (!networkStateService.isReady()) {
      log.info('promotedFolderHoldings - network state has not started; answering not-ready rather than waiting for it');
      const notReady = messageHelper.createErrorMessage('Network state is not ready', 'ServiceUnavailable', 503);
      return res ? res.status(503).json(notReady) : notReady;
    }

    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    const entitled = authorized === true || await callerIsFluxnode(body);

    const ready = ids !== null;
    const {
      holding, notLookedAt, heldOut, volumeGone, published,
    } = ready ? folderStates.answer(ids) : {
      holding: {}, notLookedAt: [], heldOut: [], volumeGone: [], published: {},
    };
    const asked = entitled && authorized !== true ? await askedFolderAnswers(req, body) : undefined;
    const seal = peerIdentityService.answerSealer(peerIdentityService.AnswerPurpose.PROMOTED_FOLDERS, body, provenAsker(body, entitled && authorized !== true));
    const response = messageHelper.createDataMessage(await seal({
      ready,
      folders: ids === null ? [] : [...ids],
      notLookedAt,
      heldOut,
      volumeGone,
      ...(entitled ? {
        holding,
        published,
        seeding: Object.fromEntries(globalState.seedMarks),
      } : {}),
      ...(asked ? { asked } : {}),
    }));
    return res ? res.json(response) : response;
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res ? res.json(errorResponse) : errorResponse;
  }
}

module.exports = {
  holdingsAccount,
  installedAppSpecs,
  fileMountNames,
  replicates,
  installedApps,
  installedAppsListedAt,
  decryptEnterpriseApps,
  publicContainerView,
  listRunningApps,
  listRunningAppsApi,
  heldComponents,
  heldComponentsAnswer,
  holdsComponent,
  folderRecords,
  promotedFolders,
  promotedFolderHoldings,
  listAllApps,
  listAllAppsApi,
  getlatestApplicationSpecificationAPI,
  getApplicationOriginalOwner,
  getAppsInstallingLocations,
  getAppsMessagesCount,
};
