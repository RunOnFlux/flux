const { expect } = require('chai');
const fs = require('node:fs');
const path = require('node:path');

const containerLabels = require('../../ZelBack/src/services/utils/containerLabels');

const { KEY } = containerLabels;
const EVERY_KEY = Object.values(KEY).sort();

describe('containerLabels', () => {
  describe('the labels FluxOS writes', () => {
    it('writes every key it reads on an application container, empty where it has no value', () => {
      const labels = containerLabels.appLabels({
        app: 'web', component: 'front', owner: null, burstCores: null,
      });

      expect(Object.keys(labels).sort()).to.deep.equal(EVERY_KEY);
      expect(labels).to.deep.include({
        [KEY.ROLE]: 'app',
        [KEY.APP]: 'web',
        [KEY.COMPONENT]: 'front',
        [KEY.OWNER]: '',
        [KEY.TESTRUN]: '',
        [KEY.BURST_ELIGIBLE]: 'false',
        [KEY.BURST_CORES]: '',
      });
    });

    it('marks an application container for burst with the cores it is given', () => {
      const labels = containerLabels.appLabels({
        app: 'web', component: 'web', owner: '1Owner', burstCores: 2.5,
      });

      expect(labels[KEY.BURST_ELIGIBLE]).to.equal('true');
      expect(labels[KEY.BURST_CORES]).to.equal('2.5');
      expect(labels[KEY.OWNER]).to.equal('1Owner');
    });

    it('writes every key on a file-operation container and a test run', () => {
      const fileop = containerLabels.fileOperationLabels('front_web');
      const testrun = containerLabels.testRunLabels('run1');

      expect(Object.keys(fileop).sort()).to.deep.equal(EVERY_KEY);
      expect(Object.keys(testrun).sort()).to.deep.equal(EVERY_KEY);
      expect(fileop).to.deep.include({ [KEY.ROLE]: 'fileop', [KEY.APP]: 'front_web', [KEY.BURST_ELIGIBLE]: '' });
      expect(testrun).to.deep.include({ [KEY.ROLE]: 'testrun', [KEY.TESTRUN]: 'run1', [KEY.APP]: '' });
    });
  });

  describe('forCreate', () => {
    const own = containerLabels.appLabels({
      app: 'web', component: 'web', owner: '1Owner', burstCores: null,
    });

    it("holds every reserved key the image carries to FluxOS's value, or empty", () => {
      const { labels, overridden } = containerLabels.forCreate(own, {
        [KEY.BURST_ELIGIBLE]: 'true',
        [KEY.BURST_CORES]: '16',
        [KEY.APP]: 'victim',
        [KEY.ROLE]: 'fileop',
        'runonflux.anything': 'x',
        'flux.anything': 'y',
      });

      expect(labels[KEY.BURST_ELIGIBLE]).to.equal('false');
      expect(labels[KEY.BURST_CORES]).to.equal('');
      expect(labels[KEY.APP]).to.equal('web');
      expect(labels[KEY.ROLE]).to.equal('app');
      expect(labels['runonflux.anything']).to.equal('');
      expect(labels['flux.anything']).to.equal('');
      expect(overridden).to.deep.equal([
        KEY.BURST_CORES, KEY.BURST_ELIGIBLE, 'flux.anything', KEY.APP, 'runonflux.anything', KEY.ROLE,
      ].sort());
    });

    it('leaves an image label outside the namespace to the image', () => {
      const { labels, overridden } = containerLabels.forCreate(own, {
        'org.opencontainers.image.version': '1.0',
        'fluxapp.note': 'not ours',
        'com.runonflux.x': 'not ours',
      });

      expect(labels['org.opencontainers.image.version']).to.equal(undefined);
      expect(labels['fluxapp.note']).to.equal(undefined);
      expect(overridden).to.deep.equal([]);
    });

    it('keeps an unreserved label FluxOS passes', () => {
      const { labels } = containerLabels.forCreate({ ...own, app_name: 'web' }, null);

      expect(labels.app_name).to.equal('web');
    });

    it('refuses labels that leave a reserved key unwritten', () => {
      const partial = { [KEY.ROLE]: 'app', [KEY.APP]: 'web' };

      expect(() => containerLabels.forCreate(partial, {})).to.throw(/missing .*runonflux\.component/);
    });
  });

  describe('reading', () => {
    const listing = { Labels: { [KEY.ROLE]: 'app', [KEY.APP]: 'web', [KEY.TESTRUN]: '' } };
    const inspect = { Config: { Labels: { [KEY.ROLE]: 'testrun', [KEY.TESTRUN]: 'run1' } } };

    it('reads a container listing and an inspect alike', () => {
      expect(containerLabels.roleOf(listing)).to.equal('app');
      expect(containerLabels.appOf(listing)).to.equal('web');
      expect(containerLabels.roleOf(inspect)).to.equal('testrun');
      expect(containerLabels.testRunOf(inspect)).to.equal('run1');
    });

    it('reads an empty or absent label as absent', () => {
      expect(containerLabels.testRunOf(listing)).to.equal(null);
      expect(containerLabels.appOf(inspect)).to.equal(null);
      expect(containerLabels.roleOf({})).to.equal(null);
      expect(containerLabels.roleOf(null)).to.equal(null);
    });

    it('reads burst cores only when the container is marked eligible', () => {
      const of = (labels) => containerLabels.burstCoresOf({ Config: { Labels: labels } });

      expect(of({ [KEY.BURST_ELIGIBLE]: 'true', [KEY.BURST_CORES]: '2' })).to.equal(2);
      expect(of({ [KEY.BURST_ELIGIBLE]: 'false', [KEY.BURST_CORES]: '2' })).to.equal(null);
      expect(of({ [KEY.BURST_ELIGIBLE]: 'true', [KEY.BURST_CORES]: '' })).to.equal(null);
      expect(of({ [KEY.BURST_ELIGIBLE]: 'true', [KEY.BURST_CORES]: '0' })).to.equal(null);
    });
  });

  describe('where the reserved keys are named', () => {
    // Every reserved label is written and read here alone, so nothing else in
    // ZelBack can read one this module has not made FluxOS's own.
    const offendersIn = (text) => (text.match(/['"][a-z0-9.-]+['"]/g) || [])
      .map((quoted) => quoted.slice(1, -1))
      .filter((value) => EVERY_KEY.includes(value) || (value.startsWith('runonflux.') && !value.startsWith('runonflux.io')));

    it('names no reserved key outside this module', () => {
      const root = path.join(__dirname, '../../ZelBack/src');
      const self = path.join(root, 'services/utils/containerLabels.js');
      const offenders = [];
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js') && full !== self) {
          offendersIn(fs.readFileSync(full, 'utf8')).forEach((key) => offenders.push(`${path.relative(root, full)}: ${key}`));
        }
      });
      walk(root);

      expect(offenders).to.deep.equal([]);
    });

    it('finds a reserved key named outside this module', () => {
      expect(offendersIn("x['flux.burst.eligible'] && y === 'runonflux.custom' && 'flux.slice' && 'api.runonflux.io' && 'runonflux.io'"))
        .to.deep.equal(['flux.burst.eligible', 'runonflux.custom']);
    });
  });
});
