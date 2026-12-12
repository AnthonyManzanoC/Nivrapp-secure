import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';

import http from 'node:http';

// Run against a disposable local API with local storage and push disabled.
const port = process.argv[2] ?? '55157';
assert.match(port, /^[1-9][0-9]{3,4}$/);
const base = 'http://127.0.0.1:' + port;
const origin = 'http://127.0.0.1:8100';
const json = { 'Content-Type': 'application/json', Origin: origin };
const request = (path, options) => fetch(base + path, { ...options, signal: AbortSignal.timeout(15_000) });
const check = (label) => console.log('PASS ' + label);
const healthResponse = await request('/health/ready');
assert.equal(healthResponse.status, 200);
const health = await healthResponse.json();
assert.equal(health.status, 'ok');
assert.equal(health.pushFcmReady, false);
assert.equal(health.pushWebReady, false);
assert.equal(health.sharedStorageReady, false);

const create = await request('/auth/register-private', {
  method: 'POST', headers: json, body: JSON.stringify({ password: randomBytes(24).toString('hex'), deviceName: 'Fixture', keyBundle: {} })
});
assert.equal(create.status, 201);
const { tokens, user } = await create.json();
const headers = { ...json, Authorization: 'Bearer ' + tokens.accessToken };
const privateReading = await request('/messages/pending', { headers });
assert.equal(privateReading.status, 200);
assert.equal(privateReading.headers.get('cache-control'), 'no-store');
assert.equal(privateReading.headers.get('x-content-type-options'), 'nosniff');
assert.equal((await request('/messages/pending')).status, 401);
check('Se exige sesión para consultar mensajes y la respuesta privada no se puede almacenar en caché.');

const longString = 'A'.repeat(9 * 1024 * 1024);
for (const path of ['/conversations/nonexistent/messages', '/conversations/nonexistent/messages/']) {
  const status = await new Promise((resolve, reject) => {
    const probe = http.request(base + path, { method: 'POST', headers: { ...headers, 'Content-Length': longString.length, Expect: '100-continue' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    probe.on('continue', () => { probe.destroy(new Error('HTTP body should have been rejected before reading')); });
    probe.on('error', reject);
    probe.setTimeout(5000, () => probe.destroy(new Error('timeout')));
    probe.flushHeaders();
  });
  assert.equal(status, 413, path);
}
check('El límite HTTP de JSON se aplica también con barra final.');

const batch = await request('/account/history-sync', {
  method: 'POST', headers, body: JSON.stringify({ messages: [{messageId: 'fixture'}], testFiller: longString })
});
assert.equal(batch.status, 409);
assert.equal((await batch.json()).code, 'account_identity_required');
check('Una solicitud de historial mayor a 8 MiB llega a la validación de identidad.');

const data = Buffer.alloc(9 * 1024 * 1024, 0x5a);
const reservation = await request('/files', { method: 'POST', headers, body: JSON.stringify({
  encryptedSize: data.length, clientSha256: createHash('sha256').update(data).digest('hex'), allowedUserIds: [user.id]
}) });
assert.equal(reservation.status, 201);
const file = await reservation.json();
const upload = await request('/files/' + file.id + '/blob', {
  method: 'PUT', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: data
});
assert.equal(upload.status, 200, await upload.text());
check('Un adjunto de 9 MiB atraviesa su límite específico y se guarda completo.');

let limited;
for (let i = 0; i < 22; i++) {
  const response = await request('/auth/refresh', {
    method: 'POST', headers,
    body: JSON.stringify({ refreshToken: 'fixture-inactive-session' }),
  });
  if (response.status === 429) { limited = response; break; }
  assert.equal(response.status, 401);
}
assert(limited);
assert(Number(limited.headers.get('retry-after')) > 0);
assert.match(limited.headers.get('access-control-expose-headers'), /Retry-After/i);
assert.equal((await limited.json()).code, 'too_many_requests');
check('La API devuelve 429, Retry-After y un código legible por el cliente.');
