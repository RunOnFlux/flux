const fs = require('fs/promises');
const config = require('config');
const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');
const dbHelper = require('../dbHelper');
const dockerService = require('../dockerService');
const geolocationService = require('../geolocationService');
const { getChainParamsPriceUpdates } = require('./chainUtilities');
const mountParser = require('./mountParser');
const appConstants = require('./appConstants');
const fluxCaching = require('./cacheManager');

const globalAppsLocations = config.database.appsglobal.collections.appsLocations;


/**
 * Calculate app price per month
 * @param {object} dataForAppRegistration - App registration data
 * @param {number} height - Block height
 * @param {Array} suppliedPrices - Optional price data
 * @returns {Promise<number>} Monthly price
 */
async function appPricePerMonth(dataForAppRegistration, height, suppliedPrices) {
  if (!dataForAppRegistration) {
    return new Error('Application specification not provided');
  }
  // eslint-disable-next-line global-require
  const fluxNetworkHelper = require('../fluxNetworkHelper');
  const appPrices = suppliedPrices || await getChainParamsPriceUpdates();
  const intervals = appPrices.filter((i) => i.height < height);
  const priceSpecifications = intervals[intervals.length - 1]; // filter does not change order
  if (dataForAppRegistration.version <= 3) {
    if (dataForAppRegistration.tiered) {
      const cpuTotalCount = dataForAppRegistration.cpubasic + dataForAppRegistration.cpusuper + dataForAppRegistration.cpubamf;
      const cpuPrice = cpuTotalCount * priceSpecifications.cpu * 10;
      const cpuTotal = cpuPrice;
      const ramTotalCount = dataForAppRegistration.rambasic + dataForAppRegistration.ramsuper + dataForAppRegistration.rambamf;
      const ramPrice = (ramTotalCount * priceSpecifications.ram) / 100;
      const ramTotal = ramPrice;
      const hddTotalCount = dataForAppRegistration.hddbasic + dataForAppRegistration.hddsuper + dataForAppRegistration.hddbamf;
      const hddPrice = hddTotalCount * priceSpecifications.hdd;
      const hddTotal = hddPrice;
      let totalPrice = cpuTotal + ramTotal + hddTotal;
      if (dataForAppRegistration.port) {
        if (fluxNetworkHelper.isPortEnterprise(dataForAppRegistration.port)) {
          totalPrice += priceSpecifications.port;
        }
      } else if (dataForAppRegistration.ports) {
        const enterprisePorts = [];
        dataForAppRegistration.ports.forEach((port) => {
          if (fluxNetworkHelper.isPortEnterprise(port)) {
            enterprisePorts.push(port);
          }
        });
        totalPrice += enterprisePorts.length * priceSpecifications.port; // enterprise ports
      }
      if (priceSpecifications.minUSDPrice && height >= config.fluxapps.applyMinimumPriceOn3Instances && totalPrice < priceSpecifications.minUSDPrice) {
        totalPrice = Number(priceSpecifications.minUSDPrice).toFixed(2);
      }
      let appPrice = Number(Math.ceil(totalPrice * 100) / 100);
      if (appPrice < priceSpecifications.minPrice) {
        appPrice = priceSpecifications.minPrice;
      }
      return appPrice;
    }
    const cpuTotal = dataForAppRegistration.cpu * priceSpecifications.cpu * 10;
    const ramTotal = (dataForAppRegistration.ram * priceSpecifications.ram) / 100;
    const hddTotal = dataForAppRegistration.hdd * priceSpecifications.hdd;
    let totalPrice = cpuTotal + ramTotal + hddTotal;
    if (dataForAppRegistration.port) {
      if (fluxNetworkHelper.isPortEnterprise(dataForAppRegistration.port)) {
        totalPrice += priceSpecifications.port;
      }
    } else if (dataForAppRegistration.ports) {
      const enterprisePorts = [];
      dataForAppRegistration.ports.forEach((port) => {
        if (fluxNetworkHelper.isPortEnterprise(port)) {
          enterprisePorts.push(port);
        }
      });
      totalPrice += enterprisePorts.length * priceSpecifications.port; // enterprise ports
    }
    let appPrice = Number(Math.ceil(totalPrice * 100) / 100);
    if (appPrice < priceSpecifications.minPrice) {
      appPrice = priceSpecifications.minPrice;
    }
    return appPrice;
  }
  // v4+ compose
  let cpuTotalCount = 0;
  let ramTotalCount = 0;
  let hddTotalCount = 0;
  const enterprisePorts = [];
  dataForAppRegistration.compose.forEach((appComponent) => {
    if (appComponent.tiered) {
      cpuTotalCount += ((appComponent.cpubasic + appComponent.cpusuper + appComponent.cpubamf) / 3);
      ramTotalCount += ((appComponent.rambasic + appComponent.ramsuper + appComponent.rambamf) / 3);
      hddTotalCount += ((appComponent.hddbasic + appComponent.hddsuper + appComponent.hddbamf) / 3);
    } else {
      cpuTotalCount += appComponent.cpu;
      ramTotalCount += appComponent.ram;
      hddTotalCount += appComponent.hdd;
    }
    appComponent.ports.forEach((port) => {
      if (fluxNetworkHelper.isPortEnterprise(port)) {
        enterprisePorts.push(port);
      }
    });
  });
  const cpuPrice = cpuTotalCount * priceSpecifications.cpu * 10;
  const ramPrice = (ramTotalCount * priceSpecifications.ram) / 100;
  const hddPrice = hddTotalCount * priceSpecifications.hdd;
  let totalPrice = cpuPrice + ramPrice + hddPrice;
  if ((dataForAppRegistration.nodes && dataForAppRegistration.nodes.length) || dataForAppRegistration.enterprise) { // v7+ enterprise apps
    totalPrice += priceSpecifications.scope;
  }
  if (dataForAppRegistration.staticip) { // v7+ staticip option
    totalPrice += priceSpecifications.staticip;
  }
  totalPrice += enterprisePorts.length * priceSpecifications.port; // enterprise ports

  const pricePerInstance = totalPrice / 3;
  let appPrice = Number(Math.ceil(pricePerInstance * 100) / 100);
  const instancesAdditional = dataForAppRegistration.instances - 1;
  if (instancesAdditional > 0 && height >= config.fluxapps.applyMinimumForExtraInstances) {
    if (appPrice < 0.50 && instancesAdditional > 2) {
      appPrice += (instancesAdditional * 0.50);
    } else {
      const additionalPrice = appPrice * instancesAdditional;
      appPrice = (Math.ceil(additionalPrice * 100) + Math.ceil(appPrice * 100)) / 100;
    }
  }

  if (priceSpecifications.minUSDPrice && height >= config.fluxapps.applyMinimumPriceOn3Instances && appPrice < priceSpecifications.minUSDPrice) {
    appPrice = Number(priceSpecifications.minUSDPrice).toFixed(2);
  }

  return appPrice;
}

/**
 * Get node full geolocation
 * @returns {Promise<string>} Full geolocation string
 */
async function nodeFullGeolocation() {
  const nodeGeo = await geolocationService.getNodeGeolocation();
  if (!nodeGeo) {
    throw new Error('Node Geolocation not set. Aborting.');
  }
  const myNodeLocationFull = `${nodeGeo.continentCode}_${nodeGeo.countryCode}_${nodeGeo.regionName}`;
  return myNodeLocationFull;
}

/**
 * Bytes used on the filesystem a mount source sits on, when that filesystem belongs to
 * the app. Each app volume is its own mounted image, so the filesystem's own accounting
 * answers this without walking the tree. An unmounted volume falls through to the node's
 * filesystem, where the same reading would report the whole node as the app's usage, so
 * identify the volume by device and leave anything sharing the apps folder's device to
 * the caller.
 * @param {string} source - Mount source path
 * @param {number} sharedDevice - Device of the filesystem the node shares, resolved by the caller
 * on a mount's first need; undefined for a source outside the apps folder, which returns before reading it
 * @returns {Promise<{device: number, used: number}|null>} Usage, or null when not a dedicated volume
 */
async function dedicatedVolumeUsage(source, sharedDevice) {
  // The whole-filesystem shortcut is only sound when the filesystem belongs to
  // THIS APP, and a differing device number does not establish that on its own.
  // It holds for an app's FLUXFSVOL image, which is mounted under the apps
  // folder and is the case this exists for. It does not hold for a mount docker
  // manages: an image that declares VOLUME on a path the spec does not bind gets
  // an anonymous volume under docker's data root, and where that root is a
  // separate filesystem from the apps folder, this would charge the app the
  // whole of it - every image and every other app's container included.
  //
  // Verified reachable: an image declaring two VOLUMEs with only one bound
  // reports the other as Type: 'volume' with a Source under
  // /var/lib/docker/volumes/<id>/_data. mongo declares /data/db AND
  // /data/configdb, so a spec that maps the data dir and not the config dir is
  // enough. On the node layouts checked (arcane with docker root on /dat,
  // legacy with everything on one disk) the two share a device and this returns
  // null anyway - but that is the layout being kind, not the test being right.
  //
  // So identify the app's own volume by WHERE IT IS, and leave everything else
  // to be walked, which is what the base did for every mount and was correct on
  // every layout.
  if (!source.startsWith(appConstants.appsFolder)) return null;

  const sourceStat = await fs.stat(source);

  if (sourceStat.dev === sharedDevice) return null;

  const { blocks, bfree, bsize } = await fs.statfs(source);
  return { device: sourceStat.dev, used: (blocks - bfree) * bsize };
}

/**
 * Bytes used beneath a path, counted by walking it.
 * @param {string} source - Mount source path
 * @returns {Promise<number>} Size in bytes
 */
async function walkedUsage(source) {
  // argv, never a shell string: the source is a path docker reports, and
  // interpolating it into `sudo du -sb ${source}` makes any metacharacter in it
  // part of the command.
  const { error, stdout } = await serviceHelper.runCommand('du', {
    runAsRoot: true,
    logError: false,
    params: ['-sb', source],
  });

  // du exits 1 at the first entry it cannot read - on a busy app that is an
  // ordinary temp file vanishing mid-walk, not an exceptional state - and still
  // prints the total for everything it did walk. Measured on Linux: over a
  // directory with one unreadable child it prints the running total AND exits 1.
  //
  // So a non-zero exit is not the same as no answer, and runCommand keeps stdout
  // on a failed exit precisely so the number survives. Treating the exit code
  // alone as failure would throw away a figure we already have, once a minute,
  // on exactly the apps that write the most.
  const reported = stdout ? serviceHelper.ensureNumber(stdout.split('\t')[0]) : NaN;
  if (Number.isNaN(reported)) {
    // Nothing usable came back. This is the genuine failure, and the caller has
    // to know the total it builds is short rather than serve it as complete.
    throw error || new Error(`du reported no size for ${source}`);
  }
  if (error) {
    log.warn(`Partial size for ${source}: du could not read every entry (${error.message.split('\n')[0]})`);
  }
  return reported;
}

/**
 * Get container storage usage
 * @param {string} appName - Application name
 * @returns {Promise<object>} Storage usage information
 */
async function getContainerStorage(appName) {
  const cache = fluxCaching.default.containerStorageCache;
  const cached = cache.get(appName);
  if (cached) return cached;

  try {
    const containerInfo = await dockerService.dockerContainerInspect(appName, { size: true });
    let bindMountsSize = 0;
    let volumeMountsSize = 0;
    // Mount sources that could not be measured at all. Empty is the ordinary case
    // and the only one that may be called a success.
    const unmeasured = [];
    const containerRootFsSize = serviceHelper.ensureNumber(containerInfo.SizeRootFs) || 0;
    if (containerInfo?.Mounts?.length) {
      // Which filesystem the node shares is one fact about this call rather than
      // a step in the loop, so it is resolved once and remembered - but only
      // when a mount under the apps folder actually asks. Only those mounts are
      // classified against it, so only they can be failed by it: a container
      // whose mounts all live elsewhere never depends on this fact at all.
      let sharedDevicePromise = null;
      const sharedDevice = () => {
        sharedDevicePromise = sharedDevicePromise
          ?? fs.stat(appConstants.appsFolderPath).then((folder) => folder.dev);
        return sharedDevicePromise;
      };

      // Collect all mount sources and filter out nested mounts to avoid double-counting
      const allMounts = dockerService.hostMountsOf(containerInfo).filter((m) => m?.Source);
      const mountsToCount = [];

      // For each mount, check if it's a child of another mount
      // eslint-disable-next-line no-restricted-syntax
      for (const mount of allMounts) {
        const source = mount.Source;
        const isNested = allMounts.some((otherMount) => {
          if (otherMount === mount) return false; // Skip self
          const otherSource = otherMount.Source;
          // Check if this mount is a child of another mount
          return source.startsWith(`${otherSource}/`);
        });

        if (!isNested) {
          mountsToCount.push(mount);
        }
      }

      // Sibling mounts of the same app share one volume, so a whole-filesystem reading
      // counts for all of them together.
      const countedDevices = new Set();

      // eslint-disable-next-line no-restricted-syntax
      for (const mount of mountsToCount) {
        const source = mount.Source;
        const mountType = mount.Type;
        if (mountType !== 'bind' && mountType !== 'volume') {
          log.warn(`Unsupported mount type or source: Type: ${mountType}, Source: ${source}`);
          // eslint-disable-next-line no-continue
          continue;
        }
        // Resolved OUTSIDE the try, and only on need: a mount under the apps
        // folder that cannot be classified must fail the whole reading -
        // sizing it at zero would report a working node as using almost no
        // disk, and nothing under the apps folder can do better - while a
        // mount living anywhere else never asks and is simply walked.
        // eslint-disable-next-line no-await-in-loop
        const shared = source.startsWith(appConstants.appsFolder) ? await sharedDevice() : undefined;
        let size = 0;
        try {
          // eslint-disable-next-line no-await-in-loop
          const volume = await dedicatedVolumeUsage(source, shared);
          if (volume) {
            if (countedDevices.has(volume.device)) {
              // eslint-disable-next-line no-continue
              continue;
            }
            countedDevices.add(volume.device);
            size = volume.used;
          } else {
            // eslint-disable-next-line no-await-in-loop
            size = await walkedUsage(source);
          }
        } catch (error) {
          // The mount contributes nothing, so the total below is SHORT. Recorded
          // rather than swallowed: the reading is still worth serving - a disk bar
          // showing most of the truth beats one showing none of it - but it must
          // not go out labelled as a complete measurement, and it must not be
          // cached, or one transient failure is served as fact for the whole
          // window.
          log.warn(`Failed to get size for ${mountType} mount ${source}: ${error.message}`);
          unmeasured.push(source);
          // eslint-disable-next-line no-continue
          continue;
        }
        if (mountType === 'bind') {
          bindMountsSize += size;
        } else {
          volumeMountsSize += size;
        }
      }
    }
    const usedSize = bindMountsSize + volumeMountsSize + containerRootFsSize;
    const storage = {
      bind: bindMountsSize,
      volume: volumeMountsSize,
      rootfs: containerRootFsSize,
      used: usedSize,
      status: unmeasured.length ? 'partial' : 'success',
    };
    if (unmeasured.length) storage.unmeasured = unmeasured;
    // Only a complete reading is cached. A short one is recomputed next tick,
    // which is where it gets the chance to come good.
    if (!unmeasured.length) cache.set(appName, storage);
    return storage;
  } catch (error) {
    log.error(`Error fetching container storage: ${error.message}`);
    return {
      bind: 0,
      volume: 0,
      rootfs: 0,
      used: 0,
      status: 'error',
      message: error.message,
    };
  }
}

/**
 * The host ports an application specification declares, across every version.
 *
 * The one place this is derived. A second extraction living somewhere else is
 * two answers to one question that nothing keeps in agreement, and whichever is
 * fixed the other stays wrong.
 *
 * A field the shape does not have yields nothing rather than throwing or a NaN.
 * A missing `ports` used to throw and a version-1 spec with no `port` used to
 * produce `[NaN]` - and NaN is worse than an exception here, because it is a
 * number that compares unequal to everything and fails a long way from home.
 *
 * @param {object} appSpecs - Application specifications
 * @returns {Array<number>} Array of port numbers
 */
function getAppPorts(appSpecs) {
  if (!appSpecs) return [];

  if (appSpecs.version === 1) {
    return appSpecs.port ? [Number(appSpecs.port)] : [];
  }

  if (appSpecs.version <= 3) {
    return (appSpecs.ports || []).map(Number);
  }

  return (appSpecs.compose || [])
    .flatMap((component) => (component.ports || []).map(Number));
}

/**
 * Format app specifications to standard format
 * @param {object} appSpecification - Raw app specifications
 * @returns {object} Formatted app specifications
 */
function specificationFormatter(appSpecification) {
  let {
    version,
    name,
    description,
    owner,
    port, // version 1 deprecated
    containerPort, // version 1 deprecated
    compose,
    repotag,
    ports,
    domains,
    enviromentParameters,
    commands,
    containerPorts,
    containerData,
    instances,
    cpu,
    ram,
    hdd,
    tiered,
    contacts,
    geolocation,
    expire,
    nodes,
    staticip,
    datacenter,
    enterprise,
  } = appSpecification;

  if (!version) {
    throw new Error('Missing Flux App specification parameter version');
  }
  version = serviceHelper.ensureNumber(version);

  // commons
  if (!name || !description || !owner) {
    throw new Error('Missing Flux App specification parameter name and/or description and/or owner');
  }
  name = serviceHelper.ensureString(name);
  description = serviceHelper.ensureString(description);
  owner = serviceHelper.ensureString(owner);

  // finalised parameters that will get stored in global database
  const appSpecFormatted = {
    version, // integer
    name, // string
    description, // string
    owner, // zelid string
  };

  const correctCompose = [];

  if (version === 1) {
    if (!repotag || !port || !enviromentParameters || !commands || !containerPort || !containerData || !cpu || !ram || !hdd) {
      throw new Error('Missing Flux App specification parameter repotag and/or port and/or enviromentParameters and/or commands and/or containerData and/or cpu and/or ram and/or hdd');
    }

    repotag = serviceHelper.ensureString(repotag);
    port = serviceHelper.ensureNumber(port);
    containerPort = serviceHelper.ensureNumber(containerPort);
    enviromentParameters = serviceHelper.ensureObject(enviromentParameters);
    const envParamsCorrected = [];
    if (Array.isArray(enviromentParameters)) {
      enviromentParameters.forEach((parameter) => {
        const param = serviceHelper.ensureString(parameter);
        envParamsCorrected.push(param);
      });
    } else {
      throw new Error('Environmental parameters for Flux App are invalid');
    }
    commands = serviceHelper.ensureObject(commands);
    const commandsCorrected = [];
    if (Array.isArray(commands)) {
      commands.forEach((command) => {
        const cmm = serviceHelper.ensureString(command);
        commandsCorrected.push(cmm);
      });
    } else {
      throw new Error('Flux App commands are invalid');
    }
    containerData = serviceHelper.ensureString(containerData);
    cpu = serviceHelper.ensureNumber(cpu);
    ram = serviceHelper.ensureNumber(ram);
    hdd = serviceHelper.ensureNumber(hdd);
    tiered = serviceHelper.ensureBoolean(tiered);
    if (typeof tiered !== 'boolean') {
      throw new Error('Invalid tiered value obtained. Only boolean as true or false allowed.');
    }
    // finalised parameters
    appSpecFormatted.repotag = repotag; // string
    appSpecFormatted.port = port; // integer
    appSpecFormatted.enviromentParameters = envParamsCorrected; // array of strings
    appSpecFormatted.commands = commandsCorrected; // array of strings
    appSpecFormatted.containerPort = containerPort; // integer
    appSpecFormatted.containerData = containerData; // string
    appSpecFormatted.cpu = cpu; // float 0.1 step
    appSpecFormatted.ram = ram; // integer 100 step (mb)
    appSpecFormatted.hdd = hdd; // integer 1 step
    appSpecFormatted.tiered = tiered; // boolean

    if (tiered) {
      let {
        cpubasic,
        cpusuper,
        cpubamf,
        rambasic,
        ramsuper,
        rambamf,
        hddbasic,
        hddsuper,
        hddbamf,
      } = appSpecification;
      if (!cpubasic || !cpusuper || !cpubamf || !rambasic || !ramsuper || !rambamf || !hddbasic || !hddsuper || !hddbamf) {
        throw new Error('Flux App was requested as tiered setup but specifications are missing');
      }
      cpubasic = serviceHelper.ensureNumber(cpubasic);
      cpusuper = serviceHelper.ensureNumber(cpusuper);
      cpubamf = serviceHelper.ensureNumber(cpubamf);
      rambasic = serviceHelper.ensureNumber(rambasic);
      ramsuper = serviceHelper.ensureNumber(ramsuper);
      rambamf = serviceHelper.ensureNumber(rambamf);
      hddbasic = serviceHelper.ensureNumber(hddbasic);
      hddsuper = serviceHelper.ensureNumber(hddsuper);
      hddbamf = serviceHelper.ensureNumber(hddbamf);

      appSpecFormatted.cpubasic = cpubasic;
      appSpecFormatted.cpusuper = cpusuper;
      appSpecFormatted.cpubamf = cpubamf;
      appSpecFormatted.rambasic = rambasic;
      appSpecFormatted.ramsuper = ramsuper;
      appSpecFormatted.rambamf = rambamf;
      appSpecFormatted.hddbasic = hddbasic;
      appSpecFormatted.hddsuper = hddsuper;
      appSpecFormatted.hddbamf = hddbamf;
    }
  } else if (version <= 3) {
    if (!repotag || !ports || !domains || !enviromentParameters || !commands || !containerPorts || !containerData || !cpu || !ram || !hdd) {
      throw new Error('Missing Flux App specification parameter repotag and/or port and/or domains and/or enviromentParameters and/or commands and/or containerData and/or cpu and/or ram and/or hdd');
    }

    repotag = serviceHelper.ensureString(repotag);
    ports = serviceHelper.ensureObject(ports);
    const portsCorrect = [];
    if (Array.isArray(ports)) {
      ports.forEach((parameter) => {
        const param = serviceHelper.ensureString(parameter); // v2 and v3 have string
        portsCorrect.push(param);
      });
    } else {
      throw new Error('Ports for Flux App are invalid');
    }
    domains = serviceHelper.ensureObject(domains);
    const domainsCorrect = [];
    if (Array.isArray(domains)) {
      domains.forEach((parameter) => {
        const param = serviceHelper.ensureString(parameter);
        domainsCorrect.push(param);
      });
    } else {
      throw new Error('Domains for Flux App are invalid');
    }
    enviromentParameters = serviceHelper.ensureObject(enviromentParameters);
    const envParamsCorrected = [];
    if (Array.isArray(enviromentParameters)) {
      enviromentParameters.forEach((parameter) => {
        const param = serviceHelper.ensureString(parameter);
        envParamsCorrected.push(param);
      });
    } else {
      throw new Error('Environmental parameters for Flux App are invalid');
    }
    commands = serviceHelper.ensureObject(commands);
    const commandsCorrected = [];
    if (Array.isArray(commands)) {
      commands.forEach((command) => {
        const cmm = serviceHelper.ensureString(command);
        commandsCorrected.push(cmm);
      });
    } else {
      throw new Error('Flux App commands are invalid');
    }
    containerPorts = serviceHelper.ensureObject(containerPorts);
    const containerportsCorrect = [];
    if (Array.isArray(containerPorts)) {
      containerPorts.forEach((parameter) => {
        const param = serviceHelper.ensureString(parameter); // next specification fork here we want to do ensureNumber
        containerportsCorrect.push(param);
      });
    } else {
      throw new Error('Container Ports for Flux App are invalid');
    }
    containerData = serviceHelper.ensureString(containerData);
    cpu = serviceHelper.ensureNumber(cpu);
    ram = serviceHelper.ensureNumber(ram);
    hdd = serviceHelper.ensureNumber(hdd);
    tiered = serviceHelper.ensureBoolean(tiered);
    if (typeof tiered !== 'boolean') {
      throw new Error('Invalid tiered value obtained. Only boolean as true or false allowed.');
    }

    // finalised parameters.
    appSpecFormatted.repotag = repotag; // string
    appSpecFormatted.ports = portsCorrect; // array of integers
    appSpecFormatted.domains = domainsCorrect;
    appSpecFormatted.enviromentParameters = envParamsCorrected; // array of strings
    appSpecFormatted.commands = commandsCorrected; // array of strings
    appSpecFormatted.containerPorts = containerportsCorrect; // array of integers
    appSpecFormatted.containerData = containerData; // string
    appSpecFormatted.cpu = cpu; // float 0.1 step
    appSpecFormatted.ram = ram; // integer 100 step (mb)
    appSpecFormatted.hdd = hdd; // integer 1 step
    appSpecFormatted.tiered = tiered; // boolean

    if (tiered) {
      let {
        cpubasic,
        cpusuper,
        cpubamf,
        rambasic,
        ramsuper,
        rambamf,
        hddbasic,
        hddsuper,
        hddbamf,
      } = appSpecification;
      if (!cpubasic || !cpusuper || !cpubamf || !rambasic || !ramsuper || !rambamf || !hddbasic || !hddsuper || !hddbamf) {
        throw new Error('Flux App was requested as tiered setup but specifications are missing');
      }
      cpubasic = serviceHelper.ensureNumber(cpubasic);
      cpusuper = serviceHelper.ensureNumber(cpusuper);
      cpubamf = serviceHelper.ensureNumber(cpubamf);
      rambasic = serviceHelper.ensureNumber(rambasic);
      ramsuper = serviceHelper.ensureNumber(ramsuper);
      rambamf = serviceHelper.ensureNumber(rambamf);
      hddbasic = serviceHelper.ensureNumber(hddbasic);
      hddsuper = serviceHelper.ensureNumber(hddsuper);
      hddbamf = serviceHelper.ensureNumber(hddbamf);

      appSpecFormatted.cpubasic = cpubasic;
      appSpecFormatted.cpusuper = cpusuper;
      appSpecFormatted.cpubamf = cpubamf;
      appSpecFormatted.rambasic = rambasic;
      appSpecFormatted.ramsuper = ramsuper;
      appSpecFormatted.rambamf = rambamf;
      appSpecFormatted.hddbasic = hddbasic;
      appSpecFormatted.hddsuper = hddsuper;
      appSpecFormatted.hddbamf = hddbamf;
    }
  } else { // v4+
    if (!compose) {
      throw new Error('Missing Flux App specification parameter compose');
    }
    compose = serviceHelper.ensureObject(compose);
    if (!Array.isArray(compose)) {
      throw new Error('Flux App compose parameter is not valid');
    }
    compose.forEach((appComponent) => {
      const appComponentCorrect = {};
      appComponentCorrect.name = serviceHelper.ensureString(appComponent.name);
      appComponentCorrect.description = serviceHelper.ensureString(appComponent.description);
      appComponentCorrect.repotag = serviceHelper.ensureString(appComponent.repotag);
      appComponentCorrect.ports = serviceHelper.ensureObject(appComponent.ports);
      const portsCorrect = [];
      if (Array.isArray(appComponentCorrect.ports)) {
        appComponentCorrect.ports.forEach((parameter) => {
          const param = serviceHelper.ensureNumber(parameter);
          portsCorrect.push(param);
        });
        appComponentCorrect.ports = portsCorrect;
      } else {
        throw new Error(`Ports for Flux App component ${appComponent.name} are invalid`);
      }
      appComponentCorrect.domains = serviceHelper.ensureObject(appComponent.domains);
      const domainsCorect = [];
      if (Array.isArray(appComponentCorrect.domains)) {
        appComponentCorrect.domains.forEach((parameter) => {
          const param = serviceHelper.ensureString(parameter);
          domainsCorect.push(param);
        });
        appComponentCorrect.domains = domainsCorect;
      } else {
        throw new Error(`Domains for Flux App component ${appComponent.name} are invalid`);
      }
      appComponentCorrect.environmentParameters = serviceHelper.ensureObject(appComponent.environmentParameters);
      const envParamsCorrected = [];
      if (Array.isArray(appComponentCorrect.environmentParameters)) {
        appComponentCorrect.environmentParameters.forEach((parameter) => {
          const param = serviceHelper.ensureString(parameter);
          envParamsCorrected.push(param);
        });
        appComponentCorrect.environmentParameters = envParamsCorrected;
      } else {
        throw new Error(`Environmental parameters for Flux App component ${appComponent.name} are invalid`);
      }
      appComponentCorrect.commands = serviceHelper.ensureObject(appComponent.commands);
      const commandsCorrected = [];
      if (Array.isArray(appComponentCorrect.commands)) {
        appComponentCorrect.commands.forEach((command) => {
          const cmm = serviceHelper.ensureString(command);
          commandsCorrected.push(cmm);
        });
        appComponentCorrect.commands = commandsCorrected;
      } else {
        throw new Error(`Flux App component ${appComponent.name} commands are invalid`);
      }
      appComponentCorrect.containerPorts = serviceHelper.ensureObject(appComponent.containerPorts);
      const containerportsCorrect = [];
      if (Array.isArray(appComponentCorrect.containerPorts)) {
        appComponentCorrect.containerPorts.forEach((parameter) => {
          const param = serviceHelper.ensureNumber(parameter);
          containerportsCorrect.push(param);
        });
      } else {
        throw new Error(`Container Ports for Flux App component ${appComponent.name} are invalid`);
      }
      appComponentCorrect.containerData = serviceHelper.ensureString(appComponent.containerData);
      appComponentCorrect.cpu = serviceHelper.ensureNumber(appComponent.cpu);
      appComponentCorrect.ram = serviceHelper.ensureNumber(appComponent.ram);
      appComponentCorrect.hdd = serviceHelper.ensureNumber(appComponent.hdd);

      if (version <= 7) {
        appComponentCorrect.tiered = appComponent.tiered;
        if (typeof appComponentCorrect.tiered !== 'boolean') {
          throw new Error('Invalid tiered value obtained. Only boolean as true or false allowed.');
        }
        if (appComponentCorrect.tiered) {
          let {
            cpubasic,
            cpusuper,
            cpubamf,
            rambasic,
            ramsuper,
            rambamf,
            hddbasic,
            hddsuper,
            hddbamf,
          } = appComponent;
          if (!cpubasic || !cpusuper || !cpubamf || !rambasic || !ramsuper || !rambamf || !hddbasic || !hddsuper || !hddbamf) {
            throw new Error(`Flux App component ${appComponent.name} was requested as tiered setup but specifications are missing`);
          }
          cpubasic = serviceHelper.ensureNumber(cpubasic);
          cpusuper = serviceHelper.ensureNumber(cpusuper);
          cpubamf = serviceHelper.ensureNumber(cpubamf);
          rambasic = serviceHelper.ensureNumber(rambasic);
          ramsuper = serviceHelper.ensureNumber(ramsuper);
          rambamf = serviceHelper.ensureNumber(rambamf);
          hddbasic = serviceHelper.ensureNumber(hddbasic);
          hddsuper = serviceHelper.ensureNumber(hddsuper);
          hddbamf = serviceHelper.ensureNumber(hddbamf);

          appComponentCorrect.cpubasic = cpubasic;
          appComponentCorrect.cpusuper = cpusuper;
          appComponentCorrect.cpubamf = cpubamf;
          appComponentCorrect.rambasic = rambasic;
          appComponentCorrect.ramsuper = ramsuper;
          appComponentCorrect.rambamf = rambamf;
          appComponentCorrect.hddbasic = hddbasic;
          appComponentCorrect.hddsuper = hddsuper;
          appComponentCorrect.hddbamf = hddbamf;
        }
      }

      if (version >= 7) {
        appComponentCorrect.repoauth = serviceHelper.ensureString(appComponent.repoauth);
        if (version === 7) {
          appComponentCorrect.secrets = serviceHelper.ensureString(appComponent.secrets);
        }
      }
      correctCompose.push(appComponentCorrect);
    });
    appSpecFormatted.compose = correctCompose;
  }

  if (version >= 3) {
    if (!instances) {
      throw new Error('Missing Flux App specification parameter instances');
    }
    instances = serviceHelper.ensureNumber(instances);
    if (typeof instances !== 'number') {
      throw new Error('Invalid instances specification');
    }
    if (Number.isInteger(instances) !== true) {
      throw new Error('Invalid instances specified');
    }
    const minInstances = version >= 8
      ? config.fluxapps.minimumInstancesV8
      : config.fluxapps.minimumInstances;
    if (instances < minInstances) {
      throw new Error(`Minimum number of instances is ${minInstances}`);
    }
    if (instances > config.fluxapps.maximumInstances) {
      throw new Error(`Maximum number of instances is ${config.fluxapps.maximumInstances}`);
    }
    appSpecFormatted.instances = instances;
  }

  if (version >= 5) {
    if (!contacts || !geolocation) { // can be empty array for no contact or no geolocation requirements
      throw new Error('Missing Flux App specification parameter contacts and/or geolocation');
    }
    contacts = serviceHelper.ensureObject(contacts);
    const contactsCorrect = [];
    if (Array.isArray(contacts)) {
      contacts.forEach((parameter) => {
        const param = serviceHelper.ensureString(parameter); // string
        contactsCorrect.push(param);
      });
    } else {
      throw new Error('Contacts for Flux App are invalid');
    }
    appSpecFormatted.contacts = contactsCorrect;

    geolocation = serviceHelper.ensureObject(geolocation);
    const geolocationCorrect = [];
    if (Array.isArray(geolocation)) {
      geolocation.forEach((parameter) => {
        const param = serviceHelper.ensureString(parameter); // string
        geolocationCorrect.push(param);
      });
    } else {
      throw new Error('Geolocation for Flux App is invalid');
    }
    appSpecFormatted.geolocation = geolocationCorrect;
  }

  if (version >= 6) {
    if (!expire) {
      throw new Error('Missing Flux App specification parameter expire');
    }
    expire = serviceHelper.ensureNumber(expire);
    if (typeof expire !== 'number') {
      throw new Error('Invalid instances specification');
    }
    if (Number.isInteger(expire) !== true) {
      throw new Error('Invalid instances specified');
    }
    appSpecFormatted.expire = expire;
  }

  if (version >= 7) {
    if (!nodes) { // can be empty array for no nodes set
      throw new Error('Missing Flux App specification parameter nodes');
    }
    nodes = serviceHelper.ensureObject(nodes);
    const nodesCorrect = [];
    if (Array.isArray(nodes)) {
      nodes.forEach((parameter) => {
        const param = serviceHelper.ensureString(parameter); // string
        nodesCorrect.push(param);
      });
    } else {
      throw new Error('Nodes for Flux App are invalid');
    }
    appSpecFormatted.nodes = nodesCorrect;

    staticip = serviceHelper.ensureBoolean(staticip);
    if (typeof staticip !== 'boolean') {
      throw new Error('Invalid staticip specification. Only boolean as true or false allowed.');
    }
    appSpecFormatted.staticip = staticip;
  }

  if (version >= 8) {
    // datacenter can be undefined (omitted) or boolean
    if (datacenter !== undefined) {
      appSpecFormatted.datacenter = serviceHelper.ensureBoolean(datacenter);
    }

    if (enterprise) {
      enterprise = serviceHelper.ensureString(enterprise);
    }

    appSpecFormatted.enterprise = enterprise;
  }

  return appSpecFormatted;
}

/**
 * Update app specifications to latest version (v8)
 * @param {object} appSpec - Application specifications
 * @returns {object} Updated app specifications
 */
function updateToLatestAppSpecifications(appSpec) {
  // current latest version is 8
  if (appSpec.version === 1) {
    const component = {
      name: appSpec.name,
      description: appSpec.description,
      repotag: appSpec.repotag,
      ports: [appSpec.port],
      containerPorts: [appSpec.containerPort],
      environmentParameters: appSpec.enviromentParameters,
      commands: appSpec.commands,
      containerData: appSpec.containerData,
      cpu: appSpec.cpu || 0,
      ram: appSpec.ram || 0,
      hdd: appSpec.hdd || 0,
      repoauth: '',
    };
    const newAppSpec = {
      version: 8,
      name: appSpec.name,
      description: appSpec.description,
      contacts: [],
      expire: 22000,
      geolocation: [],
      istances: 3,
      nodes: [],
      owner: appSpec.owner,
      staticip: false,
      compose: [component],
      enterprise: '',
      hash: appSpec.hash,
      height: appSpec.height,
    };
    return newAppSpec;
  } if (appSpec.version === 2) {
    const component = {
      name: appSpec.name,
      description: appSpec.description,
      repotag: appSpec.repotag,
      ports: appSpec.ports,
      containerPorts: appSpec.containerPorts,
      environmentParameters: appSpec.enviromentParameters,
      commands: appSpec.commands,
      domains: appSpec.domains,
      containerData: appSpec.containerData,
      cpu: appSpec.cpu || 0,
      ram: appSpec.ram || 0,
      hdd: appSpec.hdd || 0,
      repoauth: '',
    };
    const newAppSpec = {
      version: 8,
      name: appSpec.name,
      description: appSpec.description,
      contacts: [],
      expire: 22000,
      geolocation: [],
      istances: 3,
      nodes: [],
      owner: appSpec.owner,
      staticip: false,
      compose: [component],
      enterprise: '',
      hash: appSpec.hash,
      height: appSpec.height,
    };
    return newAppSpec;
  } if (appSpec.version === 3) {
    const component = {
      name: appSpec.name,
      description: appSpec.description,
      repotag: appSpec.repotag,
      ports: appSpec.ports,
      containerPorts: appSpec.containerPorts,
      environmentParameters: appSpec.enviromentParameters,
      commands: appSpec.commands,
      domains: appSpec.domains,
      containerData: appSpec.containerData,
      cpu: appSpec.cpu || 0,
      ram: appSpec.ram || 0,
      hdd: appSpec.hdd || 0,
      repoauth: '',
    };
    const newAppSpec = {
      version: 8,
      name: appSpec.name,
      description: appSpec.description,
      contacts: [],
      expire: 22000,
      geolocation: [],
      istances: appSpec.instances,
      nodes: [],
      owner: appSpec.owner,
      staticip: false,
      compose: [component],
      enterprise: '',
      hash: appSpec.hash,
      height: appSpec.height,
    };
    return newAppSpec;
  } if (appSpec.version === 4) {
    const newAppSpec = {
      version: 8,
      name: appSpec.name,
      description: appSpec.description,
      contacts: [],
      expire: 22000,
      geolocation: [],
      istances: appSpec.instances,
      nodes: [],
      staticip: false,
      enterprise: '',
      hash: appSpec.hash,
      height: appSpec.height,
    };
    const components = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const component of appSpec.compose) {
      const newComponent = {
        name: component.name,
        description: component.description,
        repotag: component.repotag,
        ports: component.ports,
        containerPorts: component.containerPorts,
        environmentParameters: component.environmentParameters,
        commands: component.commands,
        domains: component.domains,
        containerData: component.containerData,
        cpu: component.cpu || 0,
        ram: component.ram || 0,
        hdd: component.hdd || 0,
        repoauth: '',
      };
      components.push(newComponent);
    }
    newAppSpec.compose = components;
    return newAppSpec;
  } if (appSpec.version === 5) {
    const newAppSpec = {
      version: 8,
      name: appSpec.name,
      description: appSpec.description,
      contacts: appSpec.contacts,
      expire: 22000,
      geolocation: appSpec.geolocation,
      istances: appSpec.instances,
      nodes: [],
      staticip: false,
      enterprise: '',
      hash: appSpec.hash,
      height: appSpec.height,
    };
    const components = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const component of appSpec.compose) {
      const newComponent = {
        name: component.name,
        description: component.description,
        repotag: component.repotag,
        ports: component.ports,
        containerPorts: component.containerPorts,
        environmentParameters: component.environmentParameters,
        commands: component.commands,
        domains: component.domains,
        containerData: component.containerData,
        cpu: component.cpu || 0,
        ram: component.ram || 0,
        hdd: component.hdd || 0,
        repoauth: '',
      };
      components.push(newComponent);
    }
    newAppSpec.compose = components;
    return newAppSpec;
  } if (appSpec.version === 6) {
    const newAppSpec = {
      version: 8,
      name: appSpec.name,
      description: appSpec.description,
      contacts: appSpec.contacts,
      expire: appSpec.expire,
      geolocation: appSpec.geolocation,
      istances: appSpec.instances,
      nodes: [],
      staticip: false,
      enterprise: '',
      hash: appSpec.hash,
      height: appSpec.height,
    };
    const components = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const component of appSpec.compose) {
      const newComponent = {
        name: component.name,
        description: component.description,
        repotag: component.repotag,
        ports: component.ports,
        containerPorts: component.containerPorts,
        environmentParameters: component.environmentParameters,
        commands: component.commands,
        domains: component.domains,
        containerData: component.containerData,
        cpu: component.cpu || 0,
        ram: component.ram || 0,
        hdd: component.hdd || 0,
        repoauth: '',
      };
      components.push(newComponent);
    }
    newAppSpec.compose = components;
    return newAppSpec;
  } if (appSpec.version === 7) {
    const newAppSpec = {
      version: 8,
      name: appSpec.name,
      description: appSpec.description,
      contacts: appSpec.contacts,
      expire: appSpec.expire,
      geolocation: appSpec.geolocation,
      istances: appSpec.instances,
      nodes: [], // we don't fill the nodes as they were used for different thing.
      staticip: appSpec.staticip,
      enterprise: '',
      hash: appSpec.hash,
      height: appSpec.height,
    };
    const components = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const component of appSpec.compose) {
      const newComponent = {
        name: component.name,
        description: component.description,
        repotag: component.repotag,
        ports: component.ports,
        containerPorts: component.containerPorts,
        environmentParameters: component.environmentParameters,
        commands: component.commands,
        domains: component.domains,
        containerData: component.containerData,
        cpu: component.cpu || 0,
        ram: component.ram || 0,
        hdd: component.hdd || 0,
        repoauth: component.repoauth,
      };
      components.push(newComponent);
    }
    newAppSpec.compose = components;
    return newAppSpec;
  } if (appSpec.version === 8) {
    return appSpec;
  }
  throw new Error('Original application version not recognized');
}

/**
 * Find common architectures across all app components
 * @param {Array<{name: string, architectures: string[]}>} componentArchitectures - Array of component architecture info
 * @returns {string[]} Array of architecture strings common to all components
 */
function findCommonArchitectures(componentArchitectures) {
  if (componentArchitectures.length === 0) return [];
  if (componentArchitectures.length === 1) return componentArchitectures[0].architectures;

  return componentArchitectures[0].architectures.filter((arch) =>
    componentArchitectures.every((comp) => comp.architectures.includes(arch)),
  );
}

function appUsesGSyncthingMode(appSpec) {
  if (!appSpec) {
    return false;
  }
  if (appSpec.compose && appSpec.compose.length > 0) {
    return appSpec.compose.some((comp) => comp.containerData && mountParser.isGComponent(comp.containerData));
  }
  if (appSpec.containerData) {
    return mountParser.isGComponent(appSpec.containerData);
  }
  return false;
}

function getNonGComponentIdentifiers(appSpec, appName) {
  if (!appSpec) {
    return [];
  }
  const resolvedName = appSpec.name || appName;
  if (appSpec.compose && appSpec.compose.length > 0) {
    return appSpec.compose
      .filter((comp) => !(comp.containerData && mountParser.isGComponent(comp.containerData)))
      .map((comp) => `${comp.name}_${resolvedName}`);
  }
  if (appSpec.containerData && mountParser.isGComponent(appSpec.containerData)) {
    return [];
  }
  return [resolvedName];
}

function parseContainerName(containerName) {
  const name = containerName.replace(/^\//, '');
  let cleanName = name;
  if (name.startsWith('flux')) {
    cleanName = name.substring(4);
  } else if (name.startsWith('zel')) {
    cleanName = name.substring(3);
  }
  const underscoreIndex = cleanName.indexOf('_');
  if (underscoreIndex > 0) {
    return {
      componentName: cleanName.substring(0, underscoreIndex),
      appName: cleanName.substring(underscoreIndex + 1),
    };
  }
  return {
    componentName: cleanName,
    appName: cleanName,
  };
}

/**
 * When this node's location record for an app lapses: the latest expiry among its
 * records at this address.
 * @param {string} appName
 * @param {string} localSocketAddr
 * @returns {Promise<number|null>} Epoch ms; 0 when no record of it here is unexpired;
 *   null when the records cannot be read, which is neither a valid nor an expired one.
 */
async function appLocationLapsesAt(appName, localSocketAddr) {
  try {
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);
    const query = { name: appName, ip: localSocketAddr };
    const projection = { _id: 0, expireAt: 1 };
    const records = await dbHelper.findInDatabase(database, globalAppsLocations, query, projection);
    const now = Date.now();
    return (records || []).reduce((latest, record) => {
      const at = record.expireAt ? new Date(record.expireAt).getTime() : 0;
      return at > now && at > latest ? at : latest;
    }, 0);
  } catch (error) {
    log.error(`Error checking app location for ${appName}: ${error.message}`);
    return null;
  }
}

module.exports = {
  appLocationLapsesAt,
  appPricePerMonth,
  appUsesGSyncthingMode,
  findCommonArchitectures,
  getAppPorts,
  getContainerStorage,
  getNonGComponentIdentifiers,
  nodeFullGeolocation,
  parseContainerName,
  specificationFormatter,
  updateToLatestAppSpecifications,
};
