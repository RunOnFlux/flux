const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

const geolocationMode = require('../../ZelBack/src/services/appPlacement/geolocationMode');
const appEvacuationSafety = require('../../ZelBack/src/services/appLifecycle/appEvacuationSafety');

describe('placementRule', () => {
  let decrypt;
  let placementRule;

  beforeEach(() => {
    decrypt = sinon.stub().callsFake(async (spec) => spec);
    placementRule = proxyquire('../../ZelBack/src/services/appPlacement/placementRule', {
      '../utils/enterpriseHelper': { checkAndDecryptAppSpecs: decrypt },
      './geolocationMode': geolocationMode,
      '../appLifecycle/appEvacuationSafety': appEvacuationSafety,
    });
  });

  const spec = (fields) => ({
    name: 'Game', version: 8, hash: `h-${Math.random()}`, geolocation: ['acEU'], compose: [{ name: 'world', containerData: '/data' }], ...fields,
  });

  it('counts an app with synced data in its region, in every mode', async () => {
    const rule = await placementRule.placementRuleOf(spec({ compose: [{ name: 'world', containerData: 'g:/data' }] }));
    expect(rule).to.include({ synced: true, restricted: true, regionCounting: true, mode: 'strict' });
  });

  it('counts a keep or loose app in its region, synced or not', async () => {
    expect((await placementRule.placementRuleOf(spec({ description: 'geolocationMode:keep' }))).regionCounting).to.equal(true);
    expect((await placementRule.placementRuleOf(spec({ description: 'geolocationMode:loose' }))).regionCounting).to.equal(true);
  });

  it('counts every copy of a strict app with no synced data, and of an app with no geolocation', async () => {
    expect((await placementRule.placementRuleOf(spec({}))).regionCounting).to.equal(false);
    expect((await placementRule.placementRuleOf(spec({ geolocation: [], description: 'geolocationMode:keep' }))).regionCounting).to.equal(false);
  });

  it('reads an enterprise app from its decrypted specification', async () => {
    decrypt.callsFake(async (stored) => ({ ...stored, compose: [{ name: 'world', containerData: 's:/data' }], description: 'geolocationMode:loose' }));

    const rule = await placementRule.placementRuleOf(spec({ enterprise: 'sealed', compose: [] }));

    expect(rule).to.include({ synced: true, mode: 'loose', regionCounting: true });
    expect(rule.readable.compose[0].name).to.equal('world');
  });

  it('reads a specification once per hash, and answers what it has read', async () => {
    const one = spec({ hash: 'fixed' });
    await placementRule.placementRuleOf(one);
    await placementRule.placementRuleOf(one);

    sinon.assert.calledOnce(decrypt);
    expect(placementRule.knownRule('fixed')).to.include({ regionCounting: false });
    expect(placementRule.knownRule('other')).to.equal(null);
  });

  it('rejects when an enterprise specification cannot be read', async () => {
    decrypt.rejects(new Error('Application Specifications can only be validated on a node running Arcane OS.'));

    const error = await placementRule.placementRuleOf(spec({ enterprise: 'sealed' })).catch((caught) => caught);

    expect(error).to.be.an('error');
  });
});
