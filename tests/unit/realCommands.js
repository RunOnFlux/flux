const childProcess = require('child_process');
const path = require('path');
const util = require('util');

// Root hooks for the unit suite. The first mocha --require: the other hooks load
// FluxOS modules, which keep the child_process functions they find.
//
// A unit test runs no program on the host. Every way FluxOS starts one (its own
// runCommand, node-cmd, child_process used directly) ends in child_process, so
// each of its functions is replaced here, before any module under test loads
// and keeps a reference to it. A call runs nothing, in a test or while the test
// files load: it throws, as a program that could not be started does, and the
// test, the command and where it was asked for are recorded. The run fails at
// the end naming every one. A test stubs the function that would run the program.
//
// A test file whose subject is a program (a helper script, the node entry point)
// or that builds a fixture with one names those programs with runsPrograms;
// they run for that file and no other. sudo is never one of them, and exec and
// execSync run for no file: they take a shell line, which names no one program.

const RUNNERS = ['exec', 'execFile', 'spawn', 'fork', 'execSync', 'execFileSync', 'spawnSync'];
const SHELL_LINES = new Set(['exec', 'execSync']);

let currentTest = null;
let currentFile = null;
const allowed = new Map(); // test file -> Set of program names
const ran = [];

/**
 * Lets the tests of `file` run `programs`, named as the command names them or by
 * their base name.
 * @param {string} file The test file, __filename.
 * @param {string[]} programs
 */
function runsPrograms(file, programs) {
  if (programs.includes('sudo')) throw new Error('realCommands: no test runs sudo');
  allowed.set(path.resolve(file), new Set(programs));
}

function callerStack() {
  const holder = {};
  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = 40;
  Error.captureStackTrace(holder, callerStack);
  Error.stackTraceLimit = stackTraceLimit;
  // past the error's own line and the guard's frame: the first is who asked
  return holder.stack.split('\n').slice(2)
    .map((line) => line.trim().replace(/^at /, ''))
    .filter((frame) => !frame.startsWith('node:'));
}

// The test file asking: the nearest test file on the stack, else the running test's.
function askingFile(frames) {
  const frame = frames.find((f) => /tests\/unit\/[^/]+\.test\.js/.test(f));
  if (frame) return path.resolve(frame.replace(/^.*\(/, '').replace(/:\d+:\d+\)?$/, ''));
  return currentFile;
}

function isAllowed(name, program, frames) {
  if (SHELL_LINES.has(name)) return false;
  const programs = allowed.get(askingFile(frames));
  return Boolean(programs) && (programs.has(program) || programs.has(path.basename(program)));
}

// Records a command asked for, and the error it gets instead.
function refuse(name, args, frames) {
  const command = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(' ');
  const site = frames.slice(0, 6).map((frame) => frame.replace(`${process.cwd()}/`, '')).join(' <- ');
  ran.push(`${currentTest ?? 'outside a test'}: ${name} ${command}\n    asked from ${site}`);
  const error = new Error(`a unit test ran a real command: ${command}`);
  error.code = 'ENOENT';
  return error;
}

function guarded(name, runner) {
  function refuseUnlessAllowed(...args) {
    const frames = callerStack();
    if (isAllowed(name, String(args[0]), frames)) return runner.apply(this, args);
    throw refuse(name, args, frames);
  }
  // execFile and exec carry their own promisified form, which calls the original.
  const promised = runner[util.promisify.custom];
  const own = Object.getOwnPropertyDescriptors(runner);
  delete own[util.promisify.custom];
  Object.defineProperties(refuseUnlessAllowed, own);
  if (promised) {
    Object.defineProperty(refuseUnlessAllowed, util.promisify.custom, {
      value: function refusePromisedUnlessAllowed(...args) {
        const frames = callerStack();
        if (isAllowed(name, String(args[0]), frames)) return promised.apply(this, args);
        return Promise.reject(refuse(name, args, frames));
      },
    });
  }
  return refuseUnlessAllowed;
}

RUNNERS.forEach((name) => {
  childProcess[name] = guarded(name, childProcess[name]);
});

exports.runsPrograms = runsPrograms;

exports.mochaHooks = {
  beforeEach() {
    currentTest = this.currentTest.fullTitle();
    currentFile = this.currentTest.file ? path.resolve(this.currentTest.file) : null;
  },
  afterEach() {
    currentTest = null;
  },
  afterAll() {
    if (ran.length) {
      throw new Error(`these tests ran real commands (stub what runs them):\n${ran.join('\n')}`);
    }
  },
};
