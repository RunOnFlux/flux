// Every test's start, end and duration, written into the suite's output as a
// TAP comment, which TAP readers skip; the line v9 writes:
//   # timing start=<ISO> end=<ISO> <ms>ms <passed|failed|pending> <full title>
// Hooks and fleet boots between tests fall in the gaps between one test's end
// and the next one's start.

let startedAt = 0;

export const mochaHooks = {
  beforeEach() {
    startedAt = Date.now();
  },
  afterEach() {
    const { currentTest } = this;
    if (!currentTest) return;
    const endedAt = Date.now();
    const state = currentTest.state ?? (currentTest.pending ? 'pending' : 'unknown');
    console.log(`# timing start=${new Date(startedAt).toISOString()} end=${new Date(endedAt).toISOString()} ${endedAt - startedAt}ms ${state} ${currentTest.fullTitle()}`);
  },
};
