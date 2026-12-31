// Zero-dependency transcript signing & verification using built-in node:crypto Ed25519.
// Keys live strictly outside the repo (under DATA_DIR/keys/ or explicit ephemeral mode for tests).
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "../../../kernel/validate.js";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ED25519_SIG_BYTES = 64;
let ephemeralKeyPair = null;

function keyIdOf(publicKeyPem) {
  return createHash("sha256").update(publicKeyPem).digest("hex").slice(0, 16);
}

function validateEd25519Pair(privateKeyPem, publicKeyPem) {
  if (typeof privateKeyPem !== "string" || privateKeyPem.trim().length === 0) {
    throw new Error("Ed25519 private key PEM must be a non-empty string");
  }
  if (typeof publicKeyPem !== "string" || publicKeyPem.trim().length === 0) {
    throw new Error("Ed25519 public key PEM must be a non-empty string");
  }
  const priv = createPrivateKey(privateKeyPem);
  const pub = createPublicKey(publicKeyPem);
  if (priv.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected Ed25519 private key, got "${priv.asymmetricKeyType}"`);
  }
  if (pub.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected Ed25519 public key, got "${pub.asymmetricKeyType}"`);
  }
  const derivedPem = createPublicKey(priv).export({ type: "spki", format: "pem" }).toString();
  const normalizedPub = pub.export({ type: "spki", format: "pem" }).toString();
  if (derivedPem !== normalizedPub) {
    throw new Error("Ed25519 key pair mismatch: private key does not match public key");
  }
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

export function loadOrCreateSignerKey(dataDir = null, { ephemeral = false } = {}) {
  if (!dataDir) {
    if (!ephemeral) {
      throw new Error("Refusing silent ephemeral Ed25519 key fallback without dataDir (pass { ephemeral: true } for tests)");
    }
    if (!ephemeralKeyPair) ephemeralKeyPair = generateEd25519KeyPair();
    return ephemeralKeyPair;
  }
  const keyDir = path.join(dataDir, "keys");
  const privPath = path.join(keyDir, "ed25519.private.pem");
  const pubPath = path.join(keyDir, "ed25519.public.pem");
  const hasPriv = fs.existsSync(privPath);
  const hasPub = fs.existsSync(pubPath);
  if (hasPriv !== hasPub) {
    throw new Error(
      `Incomplete Ed25519 key pair in ${keyDir} (private=${hasPriv}, public=${hasPub}); refusing to overwrite existing key`,
    );
  }
  if (hasPriv && hasPub) {
    const privateKeyPem = fs.readFileSync(privPath, "utf8");
    const publicKeyPem = fs.readFileSync(pubPath, "utf8");
    validateEd25519Pair(privateKeyPem, publicKeyPem);
    return Object.freeze({ privateKeyPem, publicKeyPem, keyId: keyIdOf(publicKeyPem) });
  }
  const pair = generateEd25519KeyPair();
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(privPath, pair.privateKeyPem, { mode: 0o600, flag: "wx" });
  fs.writeFileSync(pubPath, pair.publicKeyPem, { mode: 0o644, flag: "wx" });
  return pair;
}

export function signTranscriptPayload(
  payload,
  keyPair = loadOrCreateSignerKey(null, { ephemeral: true }),
  { issuedAt = new Date().toISOString(), nonce = randomBytes(16).toString("hex") } = {},
) {
  if (payload === undefined || payload === null || typeof payload !== "object") {
    throw new Error("Transcript signing payload must be a non-null object");
  }
  validateEd25519Pair(keyPair.privateKeyPem, keyPair.publicKeyPem);
  const signedMessage = { payload, issuedAt, nonce };
  const body = Buffer.from(canonicalJson(signedMessage), "utf8");
  const privateKey = createPrivateKey(keyPair.privateKeyPem);
  const signature = sign(null, body, privateKey).toString("base64url");
  return Object.freeze({
    algorithm: "Ed25519",
    keyId: keyPair.keyId,
    issuedAt,
    nonce,
    payload,
    signature,
  });
}

export function verifyTranscriptSignature(envelope, publicKeyPem) {
  try {
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return false;
    if (envelope.algorithm !== "Ed25519") return false;
    if (!envelope.payload || typeof envelope.payload !== "object") return false;
    if (typeof envelope.issuedAt !== "string" || envelope.issuedAt.length === 0) return false;
    if (typeof envelope.nonce !== "string" || envelope.nonce.length === 0) return false;
    if (typeof envelope.signature !== "string" || !BASE64URL_RE.test(envelope.signature)) return false;
    if (typeof publicKeyPem !== "string" || publicKeyPem.trim().length === 0) return false;

    const publicKey = createPublicKey(publicKeyPem);
    if (publicKey.asymmetricKeyType !== "ed25519") return false;
    const normalizedPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    if (typeof envelope.keyId !== "string" || envelope.keyId !== keyIdOf(normalizedPem)) return false;

    const sig = Buffer.from(envelope.signature, "base64url");
    if (sig.length !== ED25519_SIG_BYTES || sig.toString("base64url") !== envelope.signature) return false;

    const signedMessage = { payload: envelope.payload, issuedAt: envelope.issuedAt, nonce: envelope.nonce };
    const body = Buffer.from(canonicalJson(signedMessage), "utf8");
    return verify(null, body, publicKey, sig);
  } catch {
    return false;
  }
}
