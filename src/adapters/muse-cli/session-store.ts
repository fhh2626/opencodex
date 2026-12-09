import { Database } from "bun:sqlite";
import { randomBytes, createHmac, randomUUID } from "node:crypto";
import { chmodSync, closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { hardenSecretPath, windowsSecretAclApplies } from "../../lib/windows-secret-acl";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";

export type MuseOwner = { caller: string; account: string; route: string; thread: string };
type Binding = { session: string | null; cursor: string | null; lease: string | null; candidate: string | null;
  command: string | null; payload: string | null };
const validIdentity = (text: string) => typeof text === "string" && !!text.trim() && Buffer.byteLength(text) <= 512;
export const newMuseLease = () => `${process.pid}:${randomUUID()}`;
function ownerExited(lease: string): boolean {
  const match = /^([1-9]\d{0,9}):[a-f0-9-]{36}$/.exec(lease);
  if (!match) return false;
  try { process.kill(Number(match[1]), 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  return false;
}
export const museUuid7 = () => {
  const stamp = Date.now().toString(16).padStart(12, "0");
  return `${stamp.slice(0, 8)}-${stamp.slice(8)}-7${randomUUID().slice(15)}`;
};
export const isMuseSessionId = (id: unknown): id is string => typeof id === "string"
  && /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);

/** The caller must supply a private OpenCodex state directory, not an HTTP-supplied path. */
export function openMuseSessionStore(home: string) {
  assertNotRealHomeUnderTest(home);
  const path = join(home, "muse-cli-sessions.sqlite");
  try { closeSync(openSync(path, "wx", 0o600)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!lstatSync(path).isFile()) throw new Error("Invalid Muse session store path");
  if (windowsSecretAclApplies()) {
    if (!hardenSecretPath(path, { required: true }).ok) throw new Error("Private Muse session store unavailable");
  } else chmodSync(path, 0o600);
  const db = new Database(path, { create: false, readwrite: true });
  let secret: Buffer;
  try {
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS muse_meta (slot INTEGER PRIMARY KEY CHECK (slot=1), secret TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS muse_bindings (
        key TEXT PRIMARY KEY, session TEXT, cursor TEXT, lease TEXT, candidate TEXT, command TEXT, payload TEXT,
        CHECK ((command IS NULL) = (payload IS NULL)), CHECK (command IS NULL OR candidate IS NOT NULL),
        CHECK (lease IS NOT NULL OR (candidate IS NULL AND command IS NULL))
      );
      CREATE TABLE IF NOT EXISTS muse_summary_receipts (proof TEXT PRIMARY KEY, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS muse_summary_pending (proof TEXT PRIMARY KEY, session TEXT NOT NULL, command TEXT NOT NULL);`);
    db.run("INSERT OR IGNORE INTO muse_meta VALUES (1, ?)", [randomBytes(32).toString("hex")]);
    const encoded = db.query<{ secret: string }, []>("SELECT secret FROM muse_meta WHERE slot=1").get()?.secret;
    if (!encoded || !/^[a-f0-9]{64}$/.test(encoded)) throw new Error("Invalid Muse session store secret");
    secret = Buffer.from(encoded, "hex");
  } catch (error) { db.close(); throw error; }
  const sign = (value: unknown) => createHmac("sha256", secret).update(JSON.stringify(value)).digest("hex");
  const select = db.query<Binding, [string]>("SELECT session,cursor,lease,candidate,command,payload FROM muse_bindings WHERE key=?");
  const take = db.transaction((key: string, lease: string) => {
    db.run("INSERT OR IGNORE INTO muse_bindings (key) VALUES (?)", [key]);
    const prior = select.get(key);
    if (prior?.lease && prior.command === null && ownerExited(prior.lease)) {
      db.run("UPDATE muse_bindings SET lease=NULL,candidate=NULL WHERE key=? AND lease=? AND command IS NULL", [key, prior.lease]);
    }
    if (db.run("UPDATE muse_bindings SET lease=? WHERE key=? AND lease IS NULL", [lease, key]).changes !== 1) return;
    return select.get(key) ?? undefined;
  });
  const turnProof = (payload: unknown) => sign(["muse-send/v1", payload]);
  const takeRecovery = db.transaction((key: string, lease: string, candidate: string, command: string, payload: unknown) => {
    const prior = select.get(key);
    const proof = turnProof(payload);
    if (!prior?.lease || prior.candidate !== candidate || prior.command !== command || prior.payload !== proof
      || (prior.lease !== "awaiting-readback" && !ownerExited(prior.lease))) return false;
    return db.run("UPDATE muse_bindings SET lease=? WHERE key=? AND lease=? AND candidate=? AND command=? AND payload=?",
      [lease, key, prior.lease, candidate, command, proof]).changes === 1;
  });
  const summaryRequest = (key: string, cursor: string | null, prompt: string) => sign(["muse-summary-send/v1", key, cursor, prompt]);
  const summaryProof = (key: string, cursor: string, summary: string) => sign(["muse-summary/v1", key, cursor, summary]);
  const reserveSummary = db.transaction((proof: string, session: string, command: string) => {
    const count = db.query<{ size: number }, []>("SELECT COUNT(*) AS size FROM muse_summary_pending").get();
    if (!count || count.size >= 2048) return false;
    return db.run("INSERT OR IGNORE INTO muse_summary_pending VALUES (?, ?, ?)", [proof, session, command]).changes === 1;
  });
  const settleSummary = db.transaction((proof: string, session: string, command: string, receipt: string | null) => {
    if (db.run("DELETE FROM muse_summary_pending WHERE proof=? AND session=? AND command=?", [proof, session, command]).changes !== 1) return false;
    if (receipt) {
      db.run("INSERT OR REPLACE INTO muse_summary_receipts VALUES (?, ?)", [receipt, Date.now()]);
      db.run("DELETE FROM muse_summary_receipts WHERE proof IN (SELECT proof FROM muse_summary_receipts ORDER BY created DESC, rowid DESC LIMIT -1 OFFSET 2048)");
    }
    return true;
  });
  return {
    close: () => { secret.fill(0); db.close(); },
    key(owner: MuseOwner): string | undefined {
      const parts = [owner.caller, owner.account, owner.route, owner.thread];
      if (parts.every(validIdentity)) return sign(["muse-binding/v1", ...parts]);
    },
    read: (key: string) => select.get(key),
    take: (key: string, lease: string) => take.immediate(key, lease),
    stage: (key: string, lease: string, id: string) => isMuseSessionId(id)
      && db.run("UPDATE muse_bindings SET candidate=? WHERE key=? AND lease=? AND candidate IS NULL", [id, key, lease]).changes === 1,
    // Overwriting the command is safe only when its predecessor is confirmed by the orchestrator.
    dispatch: (key: string, lease: string, previous: string | null, id: string, payload: unknown) => isMuseSessionId(id)
      && db.run("UPDATE muse_bindings SET command=?,payload=? WHERE key=? AND lease=? AND candidate IS NOT NULL AND command IS ?",
        [id, turnProof(payload), key, lease, previous]).changes === 1,
    takeRecovery: (key: string, lease: string, candidate: string, command: string, payload: unknown) =>
      takeRecovery.immediate(key, lease, candidate, command, payload),
    parkUncertain: (key: string, lease: string, command: string) => db.run(
      "UPDATE muse_bindings SET lease='awaiting-readback' WHERE key=? AND lease=? AND command=?", [key, lease, command]).changes === 1,
    releaseUnsent: (key: string, lease: string) => db.run(
      "UPDATE muse_bindings SET lease=NULL,candidate=NULL WHERE key=? AND lease=? AND command IS NULL", [key, lease]).changes === 1,
    settle: (key: string, lease: string, command: string, cursor: string) => db.run(
      "UPDATE muse_bindings SET session=candidate,cursor=?,lease=NULL,candidate=NULL,command=NULL,payload=NULL WHERE key=? AND lease=? AND command=?",
      [cursor, key, lease, command]).changes === 1,
    hasSummary: (key: string, cursor: string, summary: string) => !!db.query("SELECT proof FROM muse_summary_receipts WHERE proof=?").get(summaryProof(key, cursor, summary)),
    summaryInFlight: (key: string, cursor: string | null, prompt: string) =>
      !!db.query("SELECT proof FROM muse_summary_pending WHERE proof=?").get(summaryRequest(key, cursor, prompt)),
    dispatchSummary: (key: string, cursor: string | null, prompt: string, session: string, command: string) =>
      reserveSummary.immediate(summaryRequest(key, cursor, prompt), session, command),
    settleSummary: (key: string, cursor: string | null, prompt: string, session: string, command: string, answer: string) =>
      settleSummary.immediate(summaryRequest(key, cursor, prompt), session, command, cursor ? summaryProof(key, cursor, answer) : null),
  };
}

export type MuseStore = ReturnType<typeof openMuseSessionStore>;