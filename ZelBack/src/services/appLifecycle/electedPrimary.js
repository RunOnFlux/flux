/**
 * Who FDM names the primary of a g: app, as this node's election last read it.
 *
 * NOBODY and UNKNOWN are different facts. NOBODY is FDM's own answer: it asked the
 * app's holders and none serves the app at the address it is listed at, so a holder
 * free to start it may. UNKNOWN is no current answer - FDM could not be reached, or
 * the election has not run - and says nothing about any holder.
 */
const ElectedPrimary = Object.freeze({
  HERE: 'here',
  ELSEWHERE: 'elsewhere',
  NOBODY: 'nobody',
  UNKNOWN: 'unknown',
});

module.exports = { ElectedPrimary };
