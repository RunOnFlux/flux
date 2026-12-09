const { expect } = require('chai');
const unrunnableSpecifications = require('../../ZelBack/src/services/appLifecycle/unrunnableSpecifications');

describe('unrunnableSpecifications', () => {
  const image = (digest) => ({ component: 'web', repotag: 'org/web:2', digest });

  afterEach(() => unrunnableSpecifications.clear());

  it('answers the image a specification was found unrunnable for, at that specification only', () => {
    unrunnableSpecifications.record('appone', 'h1', 'no build', image('sha256:a'));

    expect(unrunnableSpecifications.imageFor('appone', 'h1')).to.deep.equal(image('sha256:a'));
    expect(unrunnableSpecifications.imageFor('appone', 'h2')).to.equal(null);
  });

  it('forgets a finding about the digest it was made about', () => {
    unrunnableSpecifications.record('appone', 'h1', 'no build', image('sha256:a'));

    unrunnableSpecifications.forgetDigest('appone', 'h1', 'sha256:a');

    expect(unrunnableSpecifications.reasonFor('appone', 'h1')).to.equal(null);
  });

  it('keeps a finding made since about another digest', () => {
    unrunnableSpecifications.record('appone', 'h1', 'no build', image('sha256:b'));

    unrunnableSpecifications.forgetDigest('appone', 'h1', 'sha256:a');

    expect(unrunnableSpecifications.reasonFor('appone', 'h1')).to.equal('no build');
  });

  it('keeps a finding about another specification', () => {
    unrunnableSpecifications.record('appone', 'h2', 'no build', image('sha256:a'));

    unrunnableSpecifications.forgetDigest('appone', 'h1', 'sha256:a');

    expect(unrunnableSpecifications.reasonFor('appone', 'h2')).to.equal('no build');
  });
});
