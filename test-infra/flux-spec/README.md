# flux-spec pairing for the test harness

flux-spec is not published to npm, so `package.json` consumes it as a path dependency (`file:../flux-spec/packages/*`). The runner signs grant-authenticated requests with `@runonflux/flux-spec-crypto` from the vendored copy (`test-infra/runner/package.json`, `file:../flux-spec/dist/packages/spec-crypto`), so `vendor.sh` runs before the runner's `npm install`. The node image needs a copy of it, and nothing about a copy says which commit it is. This directory declares the commit this branch pairs with, and the harness refuses to boot a fleet unless the host vendor and the node image both carry it.

All of it goes once flux-spec is published: `package.json` and `test-infra/runner/package.json` name registry versions, and this directory, the Dockerfile's `/flux-spec` lines, `framework/flux-spec-vendor.js` and its call in `createTestEnv` are removed together.

## Files

- `pin`: the full commit hash of the paired flux-spec. Bump it in the same commit that starts calling a newer flux-spec API or depends on changed flux-spec behaviour, then re-vendor and rebuild.
- `vendor.sh`: exports the pinned tree into `test-infra/flux-spec/dist` (gitignored) with `git archive`, stamps `dist/.vendored-ref`, and runs the workspace install. Skips when the vendor already matches the pin; `--force` re-vendors. The clone lives outside the repo (`~/.cache/flux-e2e/flux-spec`), so no `.git` enters the image build context.

## Workflow

```
bash test-infra/flux-spec/vendor.sh
FLUX_E2E_TAG=<tag> ./test-infra/build-images.sh fluxos-01
```

The default clone is over ssh (private repository); run with an agent forwarded, or set `FLUX_SPEC_REPO` to a local repository that holds the pinned commit. The rebuild is not optional: the image bakes its own copy.

## The guard

`createTestEnv` calls `assertFluxSpecVendorCurrent()` before the boot lock, the network or any container, and throws with the command to run unless `pin == dist/.vendored-ref ==` the same file inside the node image. The stamp rides inside the vendor directory, so the image's `COPY` carries it.

## Overrides

- `FLUX_SPEC_REPO`: clone URL (default `git@github.com:MorningLightMountain713/flux-spec.git`)
- `FLUX_SPEC_SRC`: checkout location (default `~/.cache/flux-e2e/flux-spec`)
