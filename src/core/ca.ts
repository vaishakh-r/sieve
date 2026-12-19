import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import forge from 'node-forge';

const pki = forge.pki;

export interface CAFiles {
  certPem: string;
  keyPem: string;
}

function randomSerial(): string {
  // Positive 16-byte serial.
  const b = crypto.randomBytes(16);
  b[0] &= 0x7f;
  return b.toString('hex');
}

function generateRsaKeyPair(): forge.pki.rsa.KeyPair {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    privateKey: pki.privateKeyFromPem(privateKey) as forge.pki.rsa.PrivateKey,
    publicKey: pki.publicKeyFromPem(publicKey) as forge.pki.rsa.PublicKey,
  };
}

export function generateCA(commonName = 'Sieve Proxy CA'): CAFiles {
  const keys = generateRsaKeyPair();
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  cert.validity.notAfter = new Date(now.getTime() + 10 * 365 * 24 * 3600 * 1000);
  const host = os.hostname().split('.')[0] || 'local';
  const attrs = [
    { name: 'commonName', value: `${commonName} (${host})` },
    { name: 'organizationName', value: 'Sieve' },
    { shortName: 'OU', value: 'Local debugging proxy' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { certPem: pki.certificateToPem(cert), keyPem: pki.privateKeyToPem(keys.privateKey) };
}

/**
 * OpenSSL `subject_hash_old` of a certificate: Android expects the system CA file to be named `<hash>.0`.
 */
export function subjectHashOld(certPem: string): string {
  const cert = pki.certificateFromPem(certPem);
  const der = forge.asn1.toDer(pki.distinguishedNameToAsn1(cert.subject)).getBytes();
  const md5 = crypto.createHash('md5').update(Buffer.from(der, 'binary')).digest();
  return md5.readUInt32LE(0).toString(16).padStart(8, '0');
}

export function certFingerprintSha256(certPem: string): string {
  const der = Buffer.from(
    forge.asn1.toDer(pki.certificateToAsn1(pki.certificateFromPem(certPem))).getBytes(),
    'binary',
  );
  return crypto
    .createHash('sha256')
    .update(der)
    .digest('hex')
    .toUpperCase()
    .match(/.{2}/g)!
    .join(':');
}

export class CertificateAuthority {
  readonly certPem: string;
  private readonly caCert: forge.pki.Certificate;
  private readonly caKey: forge.pki.rsa.PrivateKey;
  private readonly leafKeys: forge.pki.rsa.KeyPair;
  private readonly leafKeyPem: string;
  private readonly cache = new Map<string, tls.SecureContext>();

  constructor(files: CAFiles) {
    this.certPem = files.certPem;
    this.caCert = pki.certificateFromPem(files.certPem);
    this.caKey = pki.privateKeyFromPem(files.keyPem) as forge.pki.rsa.PrivateKey;
    // One key pair shared by all leaf certs keeps certificate generation fast.
    this.leafKeys = generateRsaKeyPair();
    this.leafKeyPem = pki.privateKeyToPem(this.leafKeys.privateKey);
  }

  static loadOrCreate(dir: string): CertificateAuthority {
    const certPath = path.join(dir, 'sieve-ca.pem');
    const keyPath = path.join(dir, 'sieve-ca.key');
    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
      return new CertificateAuthority({
        certPem: fs.readFileSync(certPath, 'utf8'),
        keyPem: fs.readFileSync(keyPath, 'utf8'),
      });
    }
    fs.mkdirSync(dir, { recursive: true });
    const files = generateCA();
    fs.writeFileSync(certPath, files.certPem);
    fs.writeFileSync(keyPath, files.keyPem, { mode: 0o600 });
    return new CertificateAuthority(files);
  }

  static certPath(dir: string): string {
    return path.join(dir, 'sieve-ca.pem');
  }

  /** PEM cert + key for a hostname, signed by this CA. */
  issue(hostname: string): { certPem: string; keyPem: string } {
    const cert = pki.createCertificate();
    cert.publicKey = this.leafKeys.publicKey;
    cert.serialNumber = randomSerial();
    const now = Date.now();
    cert.validity.notBefore = new Date(now - 24 * 3600 * 1000);
    // Apple platforms reject TLS server certs valid for more than 398 days.
    cert.validity.notAfter = new Date(now + 365 * 24 * 3600 * 1000);
    cert.setSubject([
      { name: 'commonName', value: hostname.slice(0, 64) },
      { name: 'organizationName', value: 'Sieve' },
    ]);
    cert.setIssuer(this.caCert.subject.attributes);
    const isIp = /^[\d.]+$/.test(hostname) || hostname.includes(':');
    cert.setExtensions([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [isIp ? { type: 7, ip: hostname } : { type: 2, value: hostname }] },
      { name: 'authorityKeyIdentifier', keyIdentifier: this.caCert.generateSubjectKeyIdentifier().getBytes() },
    ]);
    cert.sign(this.caKey, forge.md.sha256.create());
    return { certPem: pki.certificateToPem(cert), keyPem: this.leafKeyPem };
  }

  secureContext(hostname: string): tls.SecureContext {
    const key = hostname.toLowerCase();
    let ctx = this.cache.get(key);
    if (!ctx) {
      const { certPem, keyPem } = this.issue(key);
      ctx = tls.createSecureContext({ cert: certPem, key: keyPem });
      if (this.cache.size > 2000) this.cache.clear();
      this.cache.set(key, ctx);
    }
    return ctx;
  }
}
