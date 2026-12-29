// An app held by more nodes than it asks for, and the copy that leaves for it: the
// give-up passes are held on every holder while a suite sets up what the leaving copy
// finds, and the leaving copy's attempt can be held after its container has stopped and
// before its folder is scanned.
//
// The app is a seedable one of r: or s: components whose `instances` is below the number
// of holders. Which holder leaves is the product's choice (the newest), so a suite sets
// up every holder alike and asks which one it was.
import { installOnNodes } from './reconciler-suite.js';
import { listAppContainers } from './container.js';
import { waitFor } from './wait.js';
import { getFolderConfig } from './syncthing-real.js';

export const GIVEUP_BEFORE_PASS = 'giveUp:beforePass';
export const LEAVING_BEFORE_SCAN = 'leavingCopy:beforeScan';

/**
 * @param {function(): object} getEnv The suite's environment, once it is made. Real syncthing.
 * @param {object} fixture
 * @param {number[]} fixture.holders The nodes that hold each app, all of them.
 * @param {number} fixture.observer A node that holds none, whose view of the locations is read.
 * @returns {object}
 */
export function surplusCopies(getEnv, { holders, observer }) {
  const client = (node) => getEnv().clients[node];
  const folderOf = (name) => `flux${name}_${name}`;
  const running = async (node, name) => (await listAppContainers(client(node).container))
    .some((c) => c.name.includes(name) && c.status?.startsWith('Up'));
  const locationCount = async (name) => (await client(observer).getAppLocations(name)).data?.length;
  const eventOn = (node, event, afterId, matches) => client(node).getEventBuffer()
    .find((entry) => entry.event === event && entry.id > afterId && matches(entry.data));
  // A hold already taken is taken again without effect, and answers what is parked on it.
  const isParked = async (node, checkpoint, key) => (await client(node).holdCheckpoint(checkpoint, key)).parked
    .some((entry) => entry.name === checkpoint && (key === undefined || entry.key === key));
  const holdPasses = () => Promise.all(holders.map((node) => client(node).holdCheckpoint(GIVEUP_BEFORE_PASS)));

  /**
   * Installs the app on every holder and waits until each runs it, sends its folder and is
   * counted, with a give-up pass parked on each: none has decided anything about the app.
   * @param {object} app
   * @returns {Promise<string>} The app's volume, the same path on every holder.
   */
  async function place(app) {
    const { name } = app.spec;
    await holdPasses();
    await installOnNodes(getEnv(), app, holders);
    await waitFor(async () => (await Promise.all(holders.map((node) => running(node, name)))).every(Boolean), {
      timeout: 240000, interval: 3000, label: `${holders.length} copies of ${name} up`,
    });
    await waitFor(async () => (await Promise.all(holders.map((node) => getFolderConfig(client(node), folderOf(name)))))
      .every((folder) => folder?.type === 'sendreceive'), {
      timeout: 120000, interval: 3000, label: `every folder of ${name} sends`,
    });
    await waitFor(async () => (await locationCount(name)) === holders.length, {
      timeout: 120000, interval: 3000, label: `${holders.length} locations of ${name}`,
    });
    await waitFor(async () => (await Promise.all(holders.map((node) => isParked(node, GIVEUP_BEFORE_PASS)))).every(Boolean), {
      timeout: 180000, interval: 2000, label: 'a pass parked on every holder',
    });
    return (await getFolderConfig(client(holders[0]), folderOf(name))).path;
  }

  /**
   * Lets the held passes decide, and waits for the copy that leaves to be removed and no
   * longer counted.
   * @param {string} name
   * @returns {Promise<{leaver: number, staying: number[], mark: number}>} `mark`: the leaver's last event before its pass.
   */
  async function letOneLeave(name) {
    const marks = holders.map((node) => client(node).getLastEventId());
    await Promise.all(holders.map((node) => client(node).releaseAllCheckpoints()));
    const removedOn = (node, k) => eventOn(node, 'app:removed', marks[k], (d) => d.name === name);
    await waitFor(() => holders.some(removedOn), {
      timeout: 300000, interval: 1000, label: `a holder has removed its surplus copy of ${name}`,
    });
    await waitFor(async () => (await locationCount(name)) === holders.length - 1, {
      timeout: 120000, interval: 1000, label: `the surplus copy of ${name} is no longer counted`,
    });
    const at = holders.findIndex(removedOn);
    return { leaver: holders[at], staying: holders.filter((node) => node !== holders[at]), mark: marks[at] };
  }

  /**
   * Lets the held passes decide, and holds the leaving copy's attempt once its container
   * has stopped, before its folder is scanned. No later pass begins until it is let go.
   * @param {string} name
   * @returns {Promise<{leaver: number, staying: number[], mark: number, proceed: function(): Promise<void>}>}
   *   `proceed` lets the attempt go on to its scan.
   */
  async function stopOneBeforeItsScan(name) {
    const folder = folderOf(name);
    await Promise.all(holders.map((node) => client(node).holdCheckpoint(LEAVING_BEFORE_SCAN, folder)));
    const marks = holders.map((node) => client(node).getLastEventId());
    await Promise.all(holders.map((node) => client(node).releaseCheckpoint(GIVEUP_BEFORE_PASS)));
    let at = -1;
    await waitFor(async () => {
      at = (await Promise.all(holders.map((node) => isParked(node, LEAVING_BEFORE_SCAN, folder)))).indexOf(true);
      return at !== -1;
    }, { timeout: 180000, interval: 1000, label: `an attempt on ${name} held before its scan` });
    await holdPasses();
    return {
      leaver: holders[at],
      staying: holders.filter((node) => node !== holders[at]),
      mark: marks[at],
      proceed: () => client(holders[at]).releaseCheckpoint(LEAVING_BEFORE_SCAN, folder),
    };
  }

  /**
   * What an attempt to leave came to on a holder: { proven, code, reason, detail }.
   * @param {number} node
   * @param {string} name
   * @param {number} afterId
   * @returns {Promise<object>}
   */
  async function attemptEnded(node, name, afterId) {
    return (await client(node).waitForEvent('giveUp:attempt', (d) => d.appName === name, 120000, { afterId })).data;
  }

  // The safety gate's verdicts on the app since `afterId`, oldest first.
  const verdicts = (node, name, afterId) => client(node).getEventBuffer()
    .filter((entry) => entry.event === 'giveUp:safety' && entry.id > afterId && entry.data.appName === name)
    .map((entry) => entry.data);

  return {
    folderOf, running, place, letOneLeave, stopOneBeforeItsScan, attemptEnded, verdicts,
  };
}
