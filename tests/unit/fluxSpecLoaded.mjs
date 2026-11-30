// Importing flux-spec takes most of a second. Loaded here, before any test runs,
// no test's hook pays for it within its timeout.
import fluxSpecCjs from '@runonflux/flux-spec-cjs';

await fluxSpecCjs.load();
