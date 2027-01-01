/*
 * While a node on an earlier release can hold an app, a file mount replicates
 * under both of its names: the file in the volume's file-mounts folder, and the
 * name at the volume's top that an earlier release reads. What the app writes to
 * it, and what its owner replaces it with through the file API, reaches the other
 * holder under both, and both holders read as in sync throughout.
 *
 * Real syncthing, because the claim is what crossed between two nodes. Two nodes
 * hold an `r:` app with a file mount, a directory mount and a local directory;
 * both run this release with the floor below fileMountsInFolderFrom, so the top
 * folder of the volume is open at rest and fixed for each start.
 *
 * Not established here: a holder that IS on an earlier release (1813).
 */
import { describeFileMountReplication } from '../framework/file-mount-replication.js';

describeFileMountReplication('a file mount replicates under both names while an earlier release can hold the app', { keptInFolder: false });
