# flux-upnpd for the test harness

FluxOS and flux-upnpd ship together in the ArcaneOS image, so the harness runs them as a pair: a
node createTestEnv gives `upnpdNodes` runs the real flux-upnpd under its own systemd units, and
the fleet's router is routersim, the router emulator in flux-upnpd's repository, playing one
surveyed model (`ROUTER_MODEL` in `runner/framework/test-env.js`).

## Files

- `pin`: the flux-upnpd commit this branch pairs with, the release flux_iso pins. Moving it is a
  pairing change, made like a flux_iso pin bump: build, then run the suites with `upnpdNodes`.
- `build.sh`: builds flux-upnpd and routersim at the pin in a dockerized Rust toolchain into
  `dist/` (gitignored), with flux-upnpd's units and tmpfiles drop-in and routersim's profiles and
  captures. Skips when `dist/.built-ref` matches the pin; `--force` rebuilds.

```
bash test-infra/flux-upnpd/build.sh
```

The repository is private: run with your agent forwarded, or push the pinned commit into
`$HOME/.cache/flux-e2e/flux-upnpd` first.

## On a node

The entrypoint installs the binary at `/usr/libexec/flux/flux-upnpd` with its units, writes
`/flux/config/flux-upnpd.toml` (the node's collateral and API port) as configd does, and routes
the node through routersim at `subnet.router`: flux-upnpd takes the default gateway for the
router. `createTestEnv` refuses a `dist/` that is missing or built from another commit.

`runner/framework/upnpd-control.js` drives flux-upnpd as the node does (systemd, its config and
`PUT /upnp`) and the router through routersim's control port (another machine's mapping on a port,
a mapping dropped, answering stopped).
