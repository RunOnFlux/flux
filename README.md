# FluxOS

![Flux](flux_banner.png)

[![codecov](https://codecov.io/gh/RunOnFlux/flux/branch/development/graph/badge.svg?token=N31OUPUWZJ)](https://codecov.io/gh/RunOnFlux/flux)

FluxOS is the software every Flux node runs. It talks to the node's Flux daemon (fluxd) and benchmark daemon (fluxbenchd), exchanges messages with the other nodes, runs the network's applications in Docker, and serves the node's API and web interface.

- Flux Cloud: [cloud.runonflux.com](https://cloud.runonflux.com)
- Network API: [api.runonflux.io](https://api.runonflux.io)
- API documentation: [docs.runonflux.io](https://docs.runonflux.io)
- Source documentation: [source.runonflux.io](https://source.runonflux.io)

FluxOS is distributed under the GNU AGPLv3 licence.

## What FluxOS does

- Serves the node's public API, the API its operator uses after logging in with their FluxID, and the Flux team API.
- Signs the messages the node sends and verifies the ones it receives.
- Places, installs, runs and removes applications according to their specifications on the chain, and keeps their data in step across nodes with Syncthing.
- Indexes the chain for the explorer and the application registry.
- Serves the node's web interface (CloudUI), built from [fluxos-frontend](https://github.com/RunOnFlux/fluxos-frontend) and installed by `npm run update:cloudui`.

## Running a node

A production node is installed either as ArcaneOS, or on Ubuntu with [fluxnode-multitool](https://github.com/RunOnFlux/fluxnode-multitool). Both install and configure fluxd, fluxbenchd, MongoDB, Docker, Syncthing and FluxOS; nothing below is needed to run one.

## Requirements

- Ubuntu 22.04 or later, or Debian 12 or later
- Node.js 24.14.1 or later (`engines` in `package.json`)
- MongoDB 8.0.20 or later
- Docker
- Syncthing
- fluxd and fluxbenchd, running on the same machine

On a node that is not ArcaneOS, FluxOS installs or updates `ca-certificates`, `netcat-openbsd`, `syncthing` and `chrony` itself.

## Ports

A node's API port is 16127 by default; one of 16137, 16147 … 16197 lets several nodes share one public address. Every other port follows from it:

| Port | Default | Use |
| --- | --- | --- |
| API port − 1 | 16126 | Web interface |
| API port | 16127 | API |
| API port + 1 | 16128 | API over TLS |
| API port + 2 | 16129 | Syncthing |

FluxOS opens the web interface, API, TLS and Syncthing ports in UFW itself.

## Development

```bash
git clone https://github.com/RunOnFlux/flux
cd flux
npm install
npm run dev
```

FluxOS reads the node's IP address, the operator's FluxID and its network from `config/userconfig.js`; copy `sampleUserConfig.js` there and fill it in before the first start. `npm run dev` restarts FluxOS on every change; `npm start` installs production dependencies and runs it as a node does.

Pull requests go to `development`; [RELEASING.md](RELEASING.md) describes how a release reaches `master`.

### Lint and tests

```bash
npm run lint
npm run test:zelback:unit:compose   # the unit suite, in containers that mirror CI
```

The end-to-end harness, which boots fleets of nodes in containers, is in `test-infra/`.
