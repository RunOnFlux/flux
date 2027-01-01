const { expect } = require('chai');
const {
  GeolocationMode, parseGeolocationMode, geolocationModeOf, keepsCount,
} = require('../../ZelBack/src/services/appPlacement/geolocationMode');

describe('geolocationMode', () => {
  it('is strict when the description names no mode', () => {
    expect(parseGeolocationMode('A Valheim server')).to.equal(GeolocationMode.STRICT);
    expect(parseGeolocationMode('')).to.equal(GeolocationMode.STRICT);
    expect(parseGeolocationMode(undefined)).to.equal(GeolocationMode.STRICT);
  });

  it('reads keep and loose wherever the token sits, in any case', () => {
    expect(parseGeolocationMode('geolocationMode:keep')).to.equal(GeolocationMode.KEEP);
    expect(parseGeolocationMode('My game. geolocationMode: LOOSE networkWith:[db]')).to.equal(GeolocationMode.LOOSE);
    expect(parseGeolocationMode('GeolocationMode="keep"')).to.equal(GeolocationMode.KEEP);
  });

  it('is strict for a token that names no mode', () => {
    expect(parseGeolocationMode('geolocationMode:anywhere')).to.equal(GeolocationMode.STRICT);
    expect(parseGeolocationMode('geolocationMode:')).to.equal(GeolocationMode.STRICT);
  });

  it('takes the first token when a description names two', () => {
    expect(parseGeolocationMode('geolocationMode:loose geolocationMode:keep')).to.equal(GeolocationMode.LOOSE);
  });

  it('reads a specification by its description', () => {
    expect(geolocationModeOf({ description: 'geolocationMode:keep' })).to.equal(GeolocationMode.KEEP);
    expect(geolocationModeOf({})).to.equal(GeolocationMode.STRICT);
  });

  it('keeps the count in keep and loose, not in strict', () => {
    expect(keepsCount(GeolocationMode.STRICT)).to.equal(false);
    expect(keepsCount(GeolocationMode.KEEP)).to.equal(true);
    expect(keepsCount(GeolocationMode.LOOSE)).to.equal(true);
  });
});
