// Zero-dependency transcript signing & verification using built-in node:crypto Ed25519.
// Keys live strictly outside the repo (under DATA_DIR/keys/ or ephemeral in-memory for tests).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "../../../kernel/validate.js";

let ephemeralKeyPair = null;

function keyIdOf(publicKeyPem) {
  return createHash("sha256").update(publicKeyPem).digest("hex").slice(0, 16);
}

export function generateEd25519KeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return Object.freeze({
    privateKeyPem,
    publicKeyPem,
    keyId: keyIdOf(publicKeyPem),
  });
}

export function loadOrCreateSignerKey(dataDir = null) {
  if (!dataDir) {
    if (!ephemeralKeyPair) ephemeralKeyPair = generateEd25519KeyPair();
    return ephemeralKeyPair;
  }
  const keyDir = path.join(dataDir, "keys");
  const privPath = path.join(keyDir, "ed25519.private.pem");
  const pubPath = path.join(keyDir, "ed25519.public.pem");
  if (fs.existsSync(privPath) && fs.existsSync(pubPath)) {
    const privateKeyPem = fs.readFileSync(privPath, "utf8");
    const publicKeyPem = fs.readFileSync(pubPath, "utf8");
    return Object.freeze({ privateKeyPem, publicKeyPem, keyId: keyIdOf(publicKeyPem) });
  }
  const pair = generateEd25519KeyPair();
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(privPath, pair.privateKeyPem, { mode: 0o600 });
  fs.writeFileSync(pubPath, pair.publicKeyPem, { mode: 0o644 });
  return pair;
}

export function signTranscriptPayload(payload, keyPair = loadOrCreateSignerKey()) {
  const body = Buffer.from(canonicalJson(payload), "utf8");
  const privateKey = createPrivateKey(keyPair.privateKeyPem);
  const signature = sign(null, body, privateKey).toString("base64url");
  return Object.freeze({
    algorithm: "Ed25519",
    keyId: keyPair.keyId,
    payload,
    signature,
  });
}

export function verifyTranscriptSignature(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== "object") return false;
  if (envelope.algorithm !== "Ed25519" || typeof envelope.signature !== "string") return false;
  const body = Buffer.from(canonicalJson(envelope.payload), "utf8");
  const sig = Buffer.from(envelope.signature, "base64url");
  const publicKey = createPublicKey(publicKeyPem);
  return verify(null, body, publicKey, sig);
}
