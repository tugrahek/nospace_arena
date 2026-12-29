import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { connect, createServer } from "node:tls";
import type { ConnectionOptions, SecureVersion, TLSSocket } from "node:tls";
import { metrics } from "../src/relational/connection.js";
import { validateNeonTransport } from "../src/neon/transport.js";
import { connectedNeon, rawNeonConfig } from "./neon_fixtures.js";

/** Real TLS, synthetic certificates and mock SQL only; never resolve a provider host or start a database. */
async function tlsPeer(t: TestContext, version: SecureVersion = "TLSv1.3") {
  const directory = process.env.NOSPACE_NEON_TLS_TEST_DIR; assert.ok(directory);
  const cert = readFileSync(join(directory, "tls-test.crt"));
  const key = readFileSync(join(directory, "tls-test.key"));
  const sockets = new Set<Socket>();
  const server = createServer({ key, cert, minVersion: version, maxVersion: version });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.on("secureConnection", socket => socket.on("error", () => {}));
  server.on("tlsClientError", () => {});
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const negotiate = (overrides: ConnectionOptions = {}) => new Promise<TLSSocket>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port,
      servername: rawNeonConfig().host, ca: cert, rejectUnauthorized: true, minVersion: "TLSv1.2", ...overrides },
    () => { socket.setTimeout(0); resolve(socket); });
    socket.on("error", reject); socket.setTimeout(1500, () => socket.destroy(new Error("local-test-timeout")));
    t.after(() => socket.destroy());
  });
  return { negotiate };
}

function fixture(t: TestContext) {
  const f = connectedNeon(); t.after(() => f.db.close()); return f;
}

function replace(f: ReturnType<typeof connectedNeon>, stream: unknown): void {
  Object.defineProperty(f.client.connection, "stream", { value: stream, writable: true, configurable: true });
}

for (const version of ["TLSv1.2", "TLSv1.3"] as const) {
  test(`real ${version} exact-host CA-verified checkout admits backend ssl=false diagnostic`, async t => {
    const peer = await tlsPeer(t, version), f = fixture(t);
    const socket = await peer.negotiate(); replace(f, socket); f.state.session.tls = false;
    assert.equal(socket.getProtocol(), version); assert.equal(socket.authorized, true);
    assert.equal(await f.db.connect(metrics()), f.client); f.client.release();
    assert.equal(f.calls.length, 2); assert.equal(f.state.session.tls, false);
  });
}

for (const failure of ["untrusted-ca", "wrong-hostname", "tls-below-1.2"] as const) {
  test(`real TLS handshake rejects ${failure} before SQL admission`, async t => {
    const peer = await tlsPeer(t, failure === "tls-below-1.2" ? "TLSv1.1" : "TLSv1.3"), f = fixture(t);
    f.state.beforeConnect = async () => replace(f, await peer.negotiate(failure === "untrusted-ca" ? { ca: [] } :
      failure === "wrong-hostname" ? { servername: "wrong.invalid" } : {}));
    await assert.rejects(f.db.connect(metrics())); assert.equal(f.calls.length, 0);
    assert.equal(f.connects(), 1); assert.deepEqual(f.releases, []);
  });
}

test("actual encrypted but unauthorized TLS socket cannot substitute for a verified chain", async t => {
  const peer = await tlsPeer(t), f = fixture(t);
  const socket = await peer.negotiate({ ca: [], rejectUnauthorized: false }); replace(f, socket);
  assert.equal(socket.encrypted, true); assert.equal(socket.authorized, false);
  await assert.rejects(f.db.connect(metrics())); assert.equal(f.calls.length, 0); assert.deepEqual(f.releases, [true]);
});

test("independently authorized socket must match the exact configured hostname", async t => {
  const peer = await tlsPeer(t), f = fixture(t); replace(f, await peer.negotiate());
  assert.throws(() => validateNeonTransport("different.invalid", f.client)); assert.equal(f.calls.length, 0);
});

test("missing, plaintext and boolean-forged transport are rejected before SQL", async t => {
  const plain = new Socket(); t.after(() => plain.destroy());
  for (const stream of [undefined, plain, { encrypted: true, authorized: true, getProtocol: () => "TLSv1.3" }]) {
    const f = fixture(t); replace(f, stream);
    await assert.rejects(f.db.connect(metrics())); assert.equal(f.calls.length, 0); assert.deepEqual(f.releases, [true]);
  }
});

test("every checkout rechecks actual socket state despite a previous valid checkout", async t => {
  const peer = await tlsPeer(t), f = fixture(t); const socket = await peer.negotiate(); replace(f, socket);
  assert.equal(await f.db.connect(metrics()), f.client); f.client.release(); socket.destroy();
  await assert.rejects(f.db.connect(metrics())); assert.equal(f.calls.length, 2); assert.deepEqual(f.releases, [false, true]);
});

for (const failure of ["destroy", "replace"] as const) {
  test(`socket ${failure} during session inspection fails before marker and transaction work`, async t => {
    const peer = await tlsPeer(t), f = fixture(t); const socket = await peer.negotiate();
    const other = failure === "replace" ? await peer.negotiate() : undefined; replace(f, socket);
    f.state.beforeQuery = () => { if (other) replace(f, other); else socket.destroy(); };
    await assert.rejects(f.db.connect(metrics())); assert.equal(f.calls.length, 1); assert.deepEqual(f.releases, [true]);
  });
}

test("verified TLS does not override failed SQL admission or diagnostic evidence", async t => {
  const peer = await tlsPeer(t);
  for (const failure of ["missing-diagnostic", "privileged-role", "wrong-marker"]) {
    const f = fixture(t); replace(f, await peer.negotiate()); f.state.session.tls = false;
    if (failure === "missing-diagnostic") f.state.session.tls = null;
    if (failure === "privileged-role") f.state.session.elevated = true;
    if (failure === "wrong-marker") f.state.marker.identity = "b".repeat(64);
    await assert.rejects(f.db.connect(metrics())); assert.deepEqual(f.releases, [true]);
    assert.equal(f.calls.length, failure === "wrong-marker" ? 2 : 1);
  }
});
