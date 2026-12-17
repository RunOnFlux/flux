// A router that cuts a TCP port's open connections when a mapping it holds for the port is
// added again (external-http stub, `cutsOnReadd`). The fleet has no NAT to cut them in, so
// they are cut on the node: each one open at that moment has its packets dropped in both
// directions from then on, with nothing said to either end. A connection made afterwards is
// another one, and passes.
import { execInContainer } from './container.js';
import { upnpCutsPending, upnpCutDone } from './external-http-control.js';
import { getSubnetConfig } from './subnet-config.js';

const CHAIN = 'FLUXTEST_ROUTER_CUT';
const POLL_MS = 100;

/**
 * Cut every fleet connection open to one port of a node. The runner reaches the node from
 * the gateway address, so its own requests and event stream are left out.
 * @param {object} container
 * @param {number} port
 * @returns {Promise<number>} how many were cut
 */
export async function cutConnections(container, port) {
  const runner = getSubnetConfig().gateway;
  const r = await execInContainer(container, [
    `iptables -N ${CHAIN} 2>/dev/null && iptables -I INPUT -j ${CHAIN} && iptables -I OUTPUT -j ${CHAIN};`,
    `n=0; for peer in $(ss -tnH state established "sport = :${port}" | awk '{print $NF}' | sed 's/^\\[::ffff://; s/\\]:/:/' | grep -v '^${runner}:'); do`,
    'ip=${peer%:*}; p=${peer##*:};',
    `iptables -A ${CHAIN} -p tcp -s $ip --sport $p --dport ${port} -j DROP && iptables -A ${CHAIN} -p tcp -d $ip --dport $p --sport ${port} -j DROP && n=$((n+1));`,
    'done; echo cut=$n',
  ].join(' '));
  const cut = /cut=(\d+)/.exec(r.stdout ?? r.output);
  if (!cut) throw new Error(`cutConnections: ${r.output}`);
  return Number(cut[1]);
}

/**
 * Stand in for the node's router from now on: each time it cuts a port's connections, cut
 * them on the node and have it answer.
 * @param {object} container
 * @param {string} ip the node's address
 * @param {function(object, number): Promise<number>} [cut] what is done to the node, by its
 *   container and the port, before the router answers; cutConnections unless given
 * @returns {{cuts: Array<{port: number, connections: number}>, stop: function(): Promise<void>}}
 *   cuts: each one made so far; stop rejects with what stopped it early, if anything did
 */
export function followRouterCuts(container, ip, cut = cutConnections) {
  const cuts = [];
  let stopped = false;
  const running = (async () => {
    while (!stopped) {
      // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
      for (const port of await upnpCutsPending(ip)) {
        // eslint-disable-next-line no-await-in-loop
        cuts.push({ port, connections: await cut(container, port) });
        // eslint-disable-next-line no-await-in-loop
        await upnpCutDone(ip, port);
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
    }
  })();
  running.catch(() => {});
  return { cuts, stop: () => { stopped = true; return running; } };
}
