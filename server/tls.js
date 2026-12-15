'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Minimal ASN.1 DER encoders for generating a valid X.509 v3 self-signed certificate
function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(buf) {
  let b = Buffer.isBuffer(buf) ? buf : Buffer.from([buf]);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derTag(0x02, b);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOctetString(buf) {
  return derTag(0x04, buf);
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    const tmp = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      tmp.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derUtcTime(date) {
  const pad = n => String(n).padStart(2, '0');
  const s =
    String(date.getUTCFullYear()).slice(-2) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

function derContext(num, content, constructed = true) {
  return derTag((constructed ? 0xa0 : 0x80) | num, content);
}

function createSelfSignedCert(lanIps = []) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f; // positive integer

  // sha256WithRSAEncryption: 1.2.840.113549.1.1.11
  const sigAlg = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));

  // CN=101-okey-local
  const name = derSeq(
    derSet(derSeq(derOid('2.5.4.3'), derUtf8('101-okey-local')))
  );

  const notBefore = new Date(Date.now() - 60 * 1000);
  const notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const validity = derSeq(derUtcTime(notBefore), derUtcTime(notAfter));

  // Subject Alternative Names (SAN): localhost + 127.0.0.1 + LAN IPv4s
  const sanEntries = [derContext(2, Buffer.from('localhost', 'ascii'), false)];
  const uniqueIps = Array.from(new Set(['127.0.0.1', ...lanIps]));
  for (const ip of uniqueIps) {
    const octets = ip.split('.').map(Number);
    if (octets.length === 4 && octets.every(n => n >= 0 && n <= 255)) {
      sanEntries.push(derContext(7, Buffer.from(octets), false));
    }
  }
  const sanExtValue = derOctetString(derSeq(...sanEntries));
  const sanExt = derSeq(derOid('2.5.29.17'), sanExtValue);
  const extensions = derContext(3, derSeq(sanExt), true);

  const tbsCert = derSeq(
    derContext(0, derInt(2), true), // v3
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    extensions
  );

  const signature = crypto.sign('sha256', tbsCert, privateKey);
  const fullCertDer = derSeq(tbsCert, sigAlg, derBitString(signature));

  const b64 = fullCertDer.toString('base64').match(/.{1,64}/g).join('\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  return { key: keyPem, cert: certPem };
}

function getOrCreateTlsCredentials(certsDir, lanIps = []) {
  const keyPath = path.join(certsDir, 'key.pem');
  const certPath = path.join(certsDir, 'cert.pem');

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return {
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8')
    };
  }

  fs.mkdirSync(certsDir, { recursive: true });
  const creds = createSelfSignedCert(lanIps);
  fs.writeFileSync(keyPath, creds.key, 'utf8');
  fs.writeFileSync(certPath, creds.cert, 'utf8');
  return creds;
}

module.exports = { getOrCreateTlsCredentials, createSelfSignedCert };
