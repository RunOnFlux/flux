/*
 * Once every holder keeps file mounts in the folder, a file mount replicates as
 * the file its volume's file-mounts folder holds and under no other name. What
 * the app writes to it, and what its owner replaces it with through the file API,
 * reaches the other holder; both holders read as in sync throughout, and the top
 * folder of the volume is fixed at rest on each.
 *
 * Real syncthing, because the claim is what crossed between two nodes. Two nodes
 * hold an `r:` app with a file mount, a directory mount and a local directory;
 * both have fileMountsInFolderFrom at their floor.
 */
import { describeFileMountReplication } from '../framework/file-mount-replication.js';

describeFileMountReplication('a file mount replicates as the folder\'s file once every holder keeps it there', { keptInFolder: true });
