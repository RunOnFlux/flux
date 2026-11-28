// flux-spec is consumed as a VENDORED tree (`file:../flux-spec/packages/*`)
// until it publishes to npm: test-infra/flux-spec/dist on the host for the runner, and
// a copy baked into the node image at build time. Nothing about that tree
// declares which commit it is, so a vendor lagging the branch fails as a
// product mystery — the reconciler spams "<X> is not a function", defers every
// cycle, and containers sit Created forever. Suites that install nothing pass
// straight through it, so a green regression run proves nothing.
//
// `test-infra/flux-spec/pin` makes the pairing an explicit fact and this guard
// enforces it across both copies before any suite spends minutes on a fleet:
//
//   pin (committed)  ==  test-infra/flux-spec/dist/.vendored-ref  ==  the same file in the image
//
// Vendor drift means someone bumped the pin without re-vendoring; image drift
// means someone re-vendored without rebuilding (the second half of the fix
// that is easy to forget, because the host runner keeps working).
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..', '..', '..');

const PIN_PATH = join(repoRoot, 'test-infra', 'flux-spec', 'pin');
const VENDOR_REF_PATH = join(repoRoot, 'test-infra', 'flux-spec', 'dist', '.vendored-ref');
const VENDOR_CMD = 'bash test-infra/flux-spec/vendor.sh';
const imageCmd = () => `FLUX_E2E_TAG=${process.env.FLUX_E2E_TAG || 'latest'} ./test-infra/build-images.sh fluxos-01`;

const readRef = (path) => (existsSync(path) ? readFileSync(path, 'utf-8').trim() : null);

function imageVendorRef(image) {
  // The stamp rides inside the vendor directory, so the image's COPY of it
  // carries it into the image with no build-arg or label to remember.
  try {
    return execFileSync(
      'docker',
      ['run', '--rm', '--entrypoint', 'cat', image, '/flux-spec/.vendored-ref'],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  } catch {
    // Absent image, or an image built before this machinery / from an unstamped
    // vendor. Unknowable either way — and an unknown bake is exactly what this
    // guard refuses to run on.
    return null;
  }
}

let checked = false;

/**
 * Throws unless the pin, the host vendor, and the node image all agree.
 * Memoized: the image read costs a container spawn, and the answer cannot
 * change while a suite runs.
 * @param {string} image The node image the suite boots, tag included.
 */
export function assertFluxSpecVendorCurrent(image) {
  if (checked) return;

  const pin = readRef(PIN_PATH);
  if (!pin) throw new Error(`flux-spec pin missing at ${PIN_PATH}`);
  const short = pin.slice(0, 12);

  const vendor = readRef(VENDOR_REF_PATH);
  if (!vendor) {
    throw new Error(
      `flux-spec vendor missing or unstamped (${VENDOR_REF_PATH}); pin requires ${short}.\n`
      + `  run: ${VENDOR_CMD}\n  then: ${imageCmd()}`,
    );
  }
  if (vendor !== pin) {
    throw new Error(
      `flux-spec vendor is ${vendor.slice(0, 12)}, pin requires ${short}.\n`
      + `  run: ${VENDOR_CMD}\n  then: ${imageCmd()}`,
    );
  }

  const baked = imageVendorRef(image);
  if (baked !== pin) {
    throw new Error(
      `node image ${image} baked flux-spec ${baked ? baked.slice(0, 12) : '(unknown)'}, `
      + `pin requires ${short}.\n  run: ${imageCmd()}`,
    );
  }

  checked = true;
}
