# flux-cpuverifyd for the test harness

The program that checks a node's CPUs. The ArcaneOS image carries it and FluxOS runs it
(`ZelBack/src/services/cpuVerifyService.js`). A harness node has none unless a suite gives it one
(`runner/framework/cpu-verify.js`): the real one uses every CPU of the box for two seconds, and
every node of every fleet would run it at boot.

- `pin`: the flux-cpuverifyd commit this branch pairs with, the release flux_iso pins.
- `build.sh`: builds it at the pin in a dockerized Rust toolchain into `dist/` (gitignored).
  Skips when `dist/.built-ref` matches the pin; `--force` rebuilds.

The repository is private: run `build.sh` with your agent forwarded, or push the pinned commit into
`$HOME/.cache/flux-e2e/flux-cpuverifyd` first.
