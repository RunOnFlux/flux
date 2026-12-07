// Every test's start and duration, written into the suite's output as a TAP
// comment, which TAP readers skip:
//   # test-time <ms>ms <passed|failed|pending> <ISO start> <full title>
// Hooks and fleet boots between tests fall in the gaps between starts.

let startedAt = 0;

export const mochaHooks = {
  beforeEach() {
    startedAt = Date.now();
  },
  afterEach() {
    const { currentTest } = this;
    if (!currentTest) return;
    const ms = Date.now() - startedAt;
    const state = currentTest.state ?? (currentTest.pending ? 'pending' : 'unknown');
    console.log(`# test-time ${ms}ms ${state} ${new Date(startedAt).toISOString()} ${currentTest.fullTitle()}`);
  },
};
