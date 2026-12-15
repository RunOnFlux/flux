const { expect } = require('chai');
const { ObjectId } = require('mongodb');
const {
  JSON_SUBPROTOCOL, browserMessage, formEncoded, selectSubprotocol,
} = require('../../ZelBack/src/lib/browserSocketMessage');

// Each expected string is qs 6.14's stringify of the same message, the form browsers parse.
describe('browserSocketMessage tests', () => {
  describe('formEncoded', () => {
    it('writes an error as qs did, leaving an undefined field out', () => {
      expect(formEncoded({ status: 'error', data: { name: 'myerrromessage', message: 'Unknown error', code: undefined } }))
        .to.equal('status=error&data%5Bname%5D=myerrromessage&data%5Bmessage%5D=Unknown%20error');
    });

    it('writes a login as qs did, percent-encoding a base64 signature', () => {
      expect(formEncoded({
        status: 'success',
        data: {
          message: 'Successfully logged in', zelid: '1zasdfg', loginPhrase: '12333345656', signature: 'a+b/c=', privilage: 'user', createdAt: '168450311', expireAt: '168460311',
        },
      })).to.equal('status=success&data%5Bmessage%5D=Successfully%20logged%20in&data%5Bzelid%5D=1zasdfg&data%5BloginPhrase%5D=12333345656&data%5Bsignature%5D=a%2Bb%2Fc%3D&data%5Bprivilage%5D=user&data%5BcreatedAt%5D=168450311&data%5BexpireAt%5D=168460311');
    });

    it('writes a stored signature record as qs did, dates as their ISO time', () => {
      expect(formEncoded({
        status: 'success',
        data: {
          _id: new ObjectId('65a1b2c3d4e5f6a7b8c9d0e1'), identifier: 'msg', signature: 'H+/x=', createdAt: new Date(1700000000000), expireAt: new Date(1700000900000),
        },
      })).to.equal([
        'status=success',
        'data%5B_id%5D%5Bi0%5D=6660530&data%5B_id%5D%5Bi1%5D=12834021&data%5B_id%5D%5Bi2%5D=16164792&data%5B_id%5D%5Bi3%5D=13226209',
        'data%5Bidentifier%5D=msg&data%5Bsignature%5D=H%2B%2Fx%3D',
        'data%5BcreatedAt%5D=2023-11-14T22%3A13%3A20.000Z&data%5BexpireAt%5D=2023-11-14T22%3A28%3A20.000Z',
      ].join('&'));
    });

    it('writes reserved and non-ASCII characters, numbers, booleans, null and arrays as qs did', () => {
      expect(formEncoded({
        status: 'success',
        data: {
          text: "!'()*~-_. é😀&=[]", n: 5, b: true, nul: null, arr: ['x', 'y'],
        },
      })).to.equal('status=success&data%5Btext%5D=%21%27%28%29%2A~-_.%20%C3%A9%F0%9F%98%80%26%3D%5B%5D&data%5Bn%5D=5&data%5Bb%5D=true&data%5Bnul%5D=&data%5Barr%5D%5B0%5D=x&data%5Barr%5D%5B1%5D=y');
    });
  });

  describe('browserMessage', () => {
    const message = { status: 'success', data: { txid: 'a b' } };

    it('is JSON for a socket that agreed flux-json', () => {
      expect(browserMessage({ protocol: JSON_SUBPROTOCOL }, message)).to.equal(JSON.stringify(message));
    });

    it('is the form encoding for a socket that agreed nothing', () => {
      expect(browserMessage({ protocol: '' }, message)).to.equal('status=success&data%5Btxid%5D=a%20b');
    });
  });

  describe('selectSubprotocol', () => {
    it('accepts flux-json when offered, otherwise the first offered', () => {
      expect(selectSubprotocol(new Set(['flux-xml', 'flux-json']))).to.equal('flux-json');
      expect(selectSubprotocol(new Set(['flux-xml', 'flux-yaml']))).to.equal('flux-xml');
      expect(selectSubprotocol(new Set())).to.equal(false);
    });
  });
});
