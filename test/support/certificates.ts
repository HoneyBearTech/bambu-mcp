import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { webcrypto } from "node:crypto";

// Certificates made fresh for every test run, so no private key is ever in the
// repository.

x509.cryptoProvider.set(webcrypto as any);

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface TestAuthority {
  pem: string;
  issue(
    commonName: string,
    options?: { expired?: boolean },
  ): Promise<{ cert: string; key: string }>;
}

function newKeys(): Promise<webcrypto.CryptoKeyPair> {
  return webcrypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]) as any;
}

let serialNumber = 1;
const nextSerial = () => (serialNumber++).toString(16).padStart(4, "0");

export async function createAuthority(name: string): Promise<TestAuthority> {
  const caKeys = await newKeys();
  const ca = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: nextSerial(),
    name: `CN=${name}`,
    notBefore: new Date(Date.now() - 10 * DAY_MS),
    notAfter: new Date(Date.now() + DAY_MS),
    signingAlgorithm: ALGORITHM,
    keys: caKeys as any,
    extensions: [new x509.BasicConstraintsExtension(true, undefined, true)],
  });
  return {
    pem: ca.toString("pem"),
    // Like a real printer's: the serial number as the name, and no address in it.
    async issue(commonName, { expired = false } = {}) {
      const keys = await newKeys();
      const cert = await x509.X509CertificateGenerator.create({
        serialNumber: nextSerial(),
        subject: `CN=${commonName}`,
        issuer: ca.subject,
        notBefore: new Date(Date.now() - 5 * DAY_MS),
        notAfter: new Date(Date.now() + (expired ? -DAY_MS : DAY_MS)),
        signingAlgorithm: ALGORITHM,
        publicKey: keys.publicKey as any,
        signingKey: caKeys.privateKey as any,
      });
      const pkcs8 = await webcrypto.subtle.exportKey("pkcs8", keys.privateKey);
      const key = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString("base64")}\n-----END PRIVATE KEY-----\n`;
      return { cert: cert.toString("pem"), key };
    },
  };
}
