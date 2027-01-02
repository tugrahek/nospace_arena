import { test } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { localServer } from './p3_local.mjs';

test('verified loopback TLS, owner isolation and no financial writers', async () => {
  const cert = readFileSync(process.env.P3_LOCAL_CERT);
  const server = localServer(readFileSync(process.env.P3_LOCAL_KEY), cert);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const request = (token, path, method = 'GET', body = '', ca = cert) => new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', servername: 'localhost', port, ca,
      path, method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks)) }));
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    const a = await request('p3-local-alpha-token', '/v1/account-binding', 'POST', '{}');
    const b = await request('p3-local-beta-token', '/v1/account-binding', 'POST', '{}');
    assert.equal(a.status, 200);
    assert.match(a.body.accountBinding, /^[a-f0-9]{64}$/);
    assert.notEqual(a.body.accountBinding, b.body.accountBinding);
    assert.equal(a.headers['cache-control'], 'no-store');
    assert.equal((await request('p3-local-alpha-token', '/v1/paid-wallet')).body.paidBalance, 0);
    assert.equal((await request('p3-local-expired-token', '/v1/paid-wallet')).status, 401);
    assert.equal((await request('p3-local-alpha-token', '/v1/checkout-intents', 'POST', '{"sku":"coins_500"}')).status, 503);
    await assert.rejects(request('p3-local-alpha-token', '/v1/paid-wallet', 'GET', '', null));
  } finally { await new Promise(resolve => server.close(resolve)); }
});
