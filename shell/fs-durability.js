// Shared zero-dependency filesystem durability & cross-process lock helpers.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

let tmpCounter = 0;

function sleepMsSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

export function fsyncDir(dirPath) {
  let fd;
  try {
    fd = fs.openSync(dirPath, "r");
    fs.fsyncSync(fd);
  } catch (err) {
    if (!err || !["EINVAL", "EPERM", "EISDIR", "EBADF", "ENOENT"].includes(err.code)) {
      throw err;
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function ensureDirDurable(dirPath) {
  const existed = fs.existsSync(dirPath);
  fs.mkdirSync(dirPath, { recursive: true });
  if (!existed) {
    fsyncDir(path.dirname(dirPath));
    fsyncDir(dirPath);
  }
}

export function writeFileAtomic(targetPath, contents) {
  const dir = path.dirname(targetPath);
  ensureDirDurable(dir);
  const nonce = randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.${process.pid}.${++tmpCounter}.${nonce}.tmp`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
  fsyncDir(dir);
}

export function appendLineDurable(targetPath, line) {
  const dir = path.dirname(targetPath);
  ensureDirDurable(dir);
  const existed = fs.existsSync(targetPath);
  const fd = fs.openSync(targetPath, "a");
  try {
    fs.writeFileSync(fd, line, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!existed) fsyncDir(dir);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function tryClearStaleLock(lockPath, staleMs) {
  try {
    const stat = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, "utf8");
    let info = null;
    try {
      info = JSON.parse(raw);
    } catch {
      info = null;
    }
    const ageMs = Date.now() - (typeof info?.createdAt === "number" ? info.createdAt : stat.mtimeMs);
    const dead = info !== null && !isPidAlive(info.pid);
    if (dead || ageMs > staleMs) {
      fs.unlinkSync(lockPath);
      fsyncDir(path.dirname(lockPath));
      return true;
    }
  } catch (err) {
    if (err?.code === "ENOENT") return true;
  }
  return false;
}

export function withFileLock(
  lockPath,
  fn,
  { staleMs = DEFAULT_STALE_LOCK_MS, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {},
) {
  const dir = path.dirname(lockPath);
  ensureDirDurable(dir);
  const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, payload, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fsyncDir(dir);
      acquired = true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      if (tryClearStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock file: ${lockPath}`);
      }
      sleepMsSync(10);
    }
  }

  try {
    return fn();
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (cur?.token === token) {
        fs.unlinkSync(lockPath);
        fsyncDir(dir);
      }
    } catch {
      // Lock already removed or replaced.
    }
  }
}
