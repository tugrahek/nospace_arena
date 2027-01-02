/** Loopback-only synthetic composition of the existing API, never a deployment entry. */
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createBackendApi } from '../dist/src/api.js';
import { ApiError, MAX_BODY_BYTES } from '../dist/src/api_contracts.js';

export const PORT = 18443;
const tokens = new Map(['alpha', 'beta'].map(id => [`p3-local-${id}-token`, `p3-local-${id}`]));

/** Fixed fixture credentials cannot authenticate against Firebase or a real wallet. */
export function localApi() {
  const auth = { async verifyIdToken(token) {
    const uid = tokens.get(token);
    if (!uid) throw new Error('fixture-token-rejected');
    return { uid, firebase: { sign_in_provider: 'google.com' } };
  } };
  const backend = { async execute(principal, call) {
    if (call.operation === 'binding') return {
      accountBinding: createHash('sha256').update(`p3-local:${principal.uid}`).digest('hex'),
    };
    if (call.operation === 'wallet') return { paidBalance: 0, version: 0, status: 'active', updatedAt: null };
    throw new ApiError(503, 'service-not-configured');
  } };
  return createBackendApi(auth, backend, async () => {});
}

/** Bounded HTTPS adapter; no cloud clients, persistence or financial writers exist here. */
export function localServer(key, cert) {
  const api = localApi();
  const server = https.createServer({ key, cert, minVersion: 'TLSv1.2', maxHeaderSize: 16384 }, async (req, res) => {
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const result = await api({ method: req.method, path: req.url, headers: req.headers, rawBody: Buffer.concat(chunks) });
      res.writeHead(result.status, result.headers).end(JSON.stringify(result.body));
    } catch { if (!res.headersSent) res.writeHead(400); res.end(); }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [keyPath, certPath] = process.argv.slice(2);
  if (!keyPath || !certPath) throw new Error('usage: node backend/tools/p3_local.mjs key.pem cert.crt');
  localServer(readFileSync(keyPath), readFileSync(certPath)).listen(PORT, '127.0.0.1', () => {
    console.log(`P3 synthetic API: https://localhost:${PORT}; loopback only; Ctrl+C to stop`);
  });
}
