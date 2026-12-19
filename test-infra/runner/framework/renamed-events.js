// Events a release publishes under a name the current tree has changed, read as the
// current name, so a suite that boots a node on that release (`// upgrades-from:`) waits
// on current names only.
//
// Each row names the last release that publishes its old name. A row is kept only while
// a suite upgrades from that release or one before it: once none does, loading the
// client refuses, naming the row to delete.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { latestRelease, upgradesFrom } from './upgrade-base.js';

const TESTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tests');

const gateEdge = (gate, open) => `${gate}:${open ? 'back' : 'lost'}`;

/** @type {Array<{name: string, lastIn: string, as: function(object): string}>} */
export const RENAMED_EVENTS = [
  { name: 'confirmation:changed', lastIn: 'v8.26.0', as: (data) => gateEdge('confirmed', data?.confirmed === true) },
  { name: 'messageCapability:changed', lastIn: 'v8.26.0', as: (data) => gateEdge('heard', data?.capable === true) },
  { name: 'ownAddress:known', lastIn: 'v8.26.0', as: () => 'address:back' },
  { name: 'ownAddress:lost', lastIn: 'v8.26.0', as: () => 'address:lost' },
];

const BY_NAME = new Map(RENAMED_EVENTS.map((row) => [row.name, row]));

/**
 * The current name of an event, as `name` with `data` reads.
 * @param {string} name
 * @param {object} data
 * @returns {string}
 */
export function currentName(name, data) {
  return BY_NAME.get(name)?.as(data) ?? name;
}

function versionParts(tag) {
  return tag.replace(/^v/, '').split('.').map(Number);
}

function atOrBefore(tag, other) {
  const [a, b] = [versionParts(tag), versionParts(other)];
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i];
  return true;
}

/**
 * Refuses rows no suite can meet: every release a suite upgrades from is past the row's.
 * @returns {void}
 * @throws {Error} Naming each row to delete.
 */
export function refuseUnusedRows() {
  const bases = new Set();
  readdirSync(TESTS).filter((file) => file.endsWith('.js')).forEach((file) => {
    const declared = upgradesFrom(path.join(TESTS, file));
    if (declared) bases.add(declared === 'release' ? latestRelease() : declared);
  });
  const unused = RENAMED_EVENTS.filter((row) => ![...bases].some((base) => atOrBefore(base, row.lastIn)));
  if (unused.length) {
    throw new Error('renamed-events: no suite upgrades from a release that publishes '
      + `${unused.map((row) => `${row.name} (last in ${row.lastIn})`).join(', ')}: delete those rows`);
  }
}
