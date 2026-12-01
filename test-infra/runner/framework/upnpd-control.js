// The flux-upnpd stand-in on a node createTestEnv gives `upnpdNodes` (test-infra/upnpd-stub):
// what FluxOS asked of it, and the faults a suite gives it.
import { controlJson } from './control-fetch.js';

const CONTROL_PORT = 16259;
const base = (nodeIp) => `http://${nodeIp}:${CONTROL_PORT}/control`;
const post = (url, body) => controlJson(url, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
});

/**
 * Every set FluxOS sent (PUT /desired) and every map it asked (POST /map), in order, each with
 * `seq`, numbered from one sequence across both; restarts; open event streams.
 * @param {string} nodeIp
 * @returns {Promise<{desired: Array<{seq: number, ports: object[]}>, maps: Array<{seq: number}>, restarts: number, streams: number}>}
 */
export function upnpdState(nodeIp) {
  return controlJson(base(nodeIp));
}

/**
 * A mapping fails from now on, the map that asks for it included, as flux-upnpd reports it:
 * failing for `forSeconds` already, as a failure that began while FluxOS was down.
 * @param {string} nodeIp
 * @param {{port: number, protocol: string, failure: string, reason?: string, holder?: string, forSeconds?: number}} failure
 */
export function failUpnpdMapping(nodeIp, failure) {
  return post(`${base(nodeIp)}/fail`, failure);
}

/** The mapping maps again. */
export function healUpnpdMapping(nodeIp, { port, protocol }) {
  return post(`${base(nodeIp)}/heal`, { port, protocol });
}

/** UPnP is turned on or off, as configd turns it while flux-upnpd runs. */
export function setUpnpdUpnp(nodeIp, on) {
  return post(`${base(nodeIp)}/upnp`, { on });
}

/** flux-upnpd restarts: every stream ends and its set is forgotten; its socket stays open. */
export function restartUpnpd(nodeIp) {
  return post(`${base(nodeIp)}/restart`);
}

/** flux-upnpd stops, its socket left open: what is asked of it waits for its start. */
export function stopUpnpd(nodeIp) {
  return post(`${base(nodeIp)}/stop`);
}

/** flux-upnpd starts again, answering what was asked while it was stopped. */
export function startUpnpd(nodeIp) {
  return post(`${base(nodeIp)}/start`);
}
