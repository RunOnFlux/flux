const js = require('@eslint/js');
const globals = require('globals');
const { createNodeResolver, importX } = require('eslint-plugin-import-x');

// Names the packages list for Node that Node 24, the oldest FluxOS runs on, does not define.
const notInNode24 = Object.fromEntries([
  'ErrorEvent', 'QuotaExceededError', 'Storage', 'Temporal', 'localStorage', 'sessionStorage',
].map((name) => [name, 'off']));

const nodeGlobals = { ...globals.node, ...notInNode24 };

module.exports = [
  {
    ignores: [
      '**/.*',
      '**/*.cjs',
      '**/*.mjs',
      'CloudUI/',
      'config/userconfig.js',
      'lib/daemonrpc/',
      'tests/e2e/',
      'ZelApps/',
      'docs/',
      'dev/',
    ],
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
  },
  {
    files: ['**/*.js'],
    // test-infra has a block of its own: these rules are written for the CommonJS
    // backend, and an ESM import must carry the .js extension import/extensions forbids.
    ignores: ['test-infra/**'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...nodeGlobals,
        ...globals.mocha,
        userconfig: 'writable',
      },
    },
    // Registered as `import`, the name the rules and the files' disable comments use.
    plugins: { import: importX },
    settings: {
      'import-x/resolver-next': [createNodeResolver({ extensions: ['.js'] })],
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-constant-binary-expression': 'off',
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
      'no-constant-condition': ['error', { checkLoops: 'all' }],
      'no-extra-semi': 'error',
      'no-inner-declarations': ['error', 'functions', { blockScopedFunctions: 'disallow' }],
      'no-mixed-spaces-and-tabs': 'error',
      'no-unused-vars': ['error', { caughtErrors: 'none' }],
      'max-len': [
        'error',
        {
          code: 300,
          ignoreUrls: true,
          ignoreTrailingComments: true,
        },
      ],
      indent: ['error', 2, { SwitchCase: 1 }],
      'linebreak-style': ['error', 'unix'],
      'prefer-destructuring': ['error', { object: true, array: false }],
      camelcase: ['error', { properties: 'never', ignoreDestructuring: true, ignoreImports: true }],
      'import/no-extraneous-dependencies': ['error', {
        devDependencies: true, optionalDependencies: true, peerDependencies: false,
      }],
      'import/extensions': ['error', 'ignorePackages', { js: 'never' }],
    },
  },
  {
    files: ['test-infra/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: nodeGlobals,
    },
    // Syntax checks say nothing about scope: no-undef is what catches a variable
    // read outside the function that declared it.
    rules: { 'no-undef': 'error' },
  },
  {
    files: ['test-infra/fixtures/mongo-init.js'],
    languageOptions: {
      globals: { ...globals.mongo, db: 'readonly', print: 'readonly' },
    },
  },
];
