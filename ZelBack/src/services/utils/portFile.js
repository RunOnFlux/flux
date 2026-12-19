/**
 * The port file: where FluxOS publishes the ports it is serving on.
 *
 * Once its listeners are bound FluxOS writes /run/fluxos/fluxos.json,
 *
 *   {"apiPort": 16127, "apiPortHttps": 16128, "uiPort": 16126, "pid": 12345}
 *
 * holding the ports the servers report after listening and FluxOS's process
 * id, and removes it on a clean stop, so the file means "FluxOS is serving
 * here". A crash leaves the file until the next start rewrites it; a reader
 * that needs to know the file is current checks that the process exists.
 *
 * Behind the front proxy the file says where and systemd says whether: it holds
 * apiPort and apiPortHttps, and stays when FluxOS stops.
 *
 * fluxd and fluxbench read it, as other users. It is written as every file in
 * /run/fluxos is (runFile.js).
 *
 * Neither writing nor removing ever throws: FluxOS serves without the file.
 */

const path = require('node:path');

const log = require('../../lib/log');
const { socketPath } = require('./apiSocket');
const { RUN_DIRECTORY, removeRunFile, writeRunFile } = require('./runFile');

const PORT_FILE_DIR = RUN_DIRECTORY;
const PORT_FILE_NAME = 'fluxos.json';

/**
 * Write the port file, with this process's id. Never rejects.
 * @param {{apiPort: number, apiPortHttps: number, uiPort?: number}} ports - the ports served on
 * @param {{dir?: string}} [options] - the directory the file is written in
 * @returns {Promise<boolean>} True when the file was written.
 */
async function writePortFile(ports, { dir = PORT_FILE_DIR } = {}) {
  const content = JSON.stringify(socketPath() ? {
    apiPort: ports.apiPort,
    apiPortHttps: ports.apiPortHttps,
  } : {
    apiPort: ports.apiPort,
    apiPortHttps: ports.apiPortHttps,
    uiPort: ports.uiPort,
    pid: process.pid,
  });
  if (!await writeRunFile(PORT_FILE_NAME, content, { dir })) return false;
  log.info(`Port file ${path.join(dir, PORT_FILE_NAME)} written: ${content}`);
  return true;
}

/**
 * Remove the port file. Synchronous, so it completes before a process.exit
 * that follows it; an unlink is a single system call and does not hold the
 * stop. Never throws.
 * @param {{dir?: string}} [options] - the directory the file is in
 * @returns {boolean} True when a file was removed.
 */
function removePortFile({ dir = PORT_FILE_DIR } = {}) {
  if (socketPath()) return false;
  if (!removeRunFile(PORT_FILE_NAME, { dir })) return false;
  log.info(`Port file ${path.join(dir, PORT_FILE_NAME)} removed`);
  return true;
}

module.exports = {
  PORT_FILE_DIR,
  PORT_FILE_NAME,
  removePortFile,
  writePortFile,
};
