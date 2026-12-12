import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const [psql, apiPort = '55155', pgPort = '55439', expectedRows = '100'] = process.argv.slice(2);
for (const port of [apiPort, pgPort]) assert.match(port, /^[1-9][0-9]{3,4}$/);
assert(psql, 'Specify the path to psql for an isolated local NIVRAPP database.');
assert.match(expectedRows, /^[1-9][0-9]{0,3}$/);

const base = `http://127.0.0.1:${apiPort}`;
const sampleSize = 1200;
const parallelism = 16;
const requests = 160;

async function request(path, { body, token } = {}) {
  const headers = { ...(token && { Authorization: `Bearer ${token}` }) };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers,
    signal: AbortSignal.timeout(30_000),
  });
  assert(response.ok, `${path} HTTP ${response.status}`);
  assert.match(response.headers.get('cache-control') ?? '', /no-store/);
  const data = await response.text();
  return { json: JSON.parse(data), bytes: Buffer.byteLength(data) };
}

// All traffic stays on loopback. Use a throwaway database named nivra_api_load,
// and disable remote push/storage on the local API before running this fixture.
const readiness = (await request('/health/ready')).json;
assert.equal(readiness.status, 'ok');
assert.equal(readiness.pushFcmReady, false);
assert.equal(readiness.pushWebReady, false);
assert.equal(readiness.sharedStorageReady, false);

const accounts = [];
for (let i = 0; i < 8; i++) {
  const account = (await request('/auth/register-private', {
    body: { password: randomBytes(24).toString('hex'), deviceName: 'Carga local', keyBundle: {} },
  })).json;
  accounts.push(account);
}
const testGroup = (await request('/conversations', {
  token: accounts[0].tokens.accessToken,
  body: { type: 'Group', participantUserIds: accounts.slice(1).map(({ user }) => user.id), groupName: 'Prueba local' },
})).json;

// Seed opaque fixture bytes directly to isolate synchronization performance
// from setup and client cryptography. IDs are verified before embedding in SQL.
function sqlId(value) {
  assert.match(value, /^[a-z0-9_]+$/);
  return `'${value}'`;
}

const sender = accounts[0];
const namespace = `load_${randomBytes(12).toString('hex')}`;
const recipients = accounts.map(({ user, device }) => `(${sqlId(user.id)}, ${sqlId(device.id)})`).join(', ');
const seeded = spawnSync(psql, ['-h', '127.0.0.1', '-p', pgPort, '-U', 'postgres',
  '-d', 'nivra_api_load', '-v', 'ON_ERROR_STOP=1', '-X'], {
  input: [
    'BEGIN;',
    `INSERT INTO messages ("Id", "ConversationId", "ClientMessageId", "SenderUserId", "SenderDeviceId", "Kind", "ServerReceivedAt", "DeleteAfterRead")
     SELECT '${namespace}_' || lpad(n::text, 4, '0'), ${sqlId(testGroup.id)}, '${namespace}_' || n,
     ${sqlId(sender.user.id)}, ${sqlId(sender.device.id)}, 'Text', NOW(), false FROM generate_series(1, ${sampleSize}) AS n;`,
    `INSERT INTO message_recipients (user_id, device_id, message_id, ciphertext, header)
     SELECT users.user_id, users.device_id, '${namespace}_' || lpad(n::text, 4, '0'), repeat('A', 384), '{}'
     FROM generate_series(1, ${sampleSize}) AS n CROSS JOIN (VALUES ${recipients}) AS users(user_id, device_id);`,
    `INSERT INTO message_receipts (user_id, device_id, message_id)
     SELECT users.user_id, users.device_id, '${namespace}_' || lpad(n::text, 4, '0')
     FROM generate_series(1, ${sampleSize}) AS n CROSS JOIN (VALUES ${recipients}) AS users(user_id, device_id);`,
    'COMMIT;',
  ].join('\n'),
  encoding: 'utf8',
  timeout: 15_000,
});
assert.equal(seeded.status, 0, seeded.error?.message ?? seeded.stderr);

async function sample(account) {
  const { json, bytes } = await request('/messages/pending', { token: account.tokens.accessToken });
  assert.equal(json.length, Number(expectedRows));
  assert.equal(new Set(json.map(({ id }) => id)).size, json.length);
  for (const message of json) {
    assert.match(message.id, new RegExp('^' + namespace + '_'));
    assert.equal(message.recipients.length, 1);
    assert(message.recipients.every(({ userId, deviceId }) => userId === account.user.id && deviceId === account.device.id));
  }
  return bytes;
}

await Promise.all(accounts.map(sample));
const times = [];
let next = 0;
let totalBytes = 0;
const start = performance.now();
await Promise.all(Array.from({ length: parallelism }, async () => {
  for (let index = next++; index < requests; index = next++) {
    const before = performance.now();
    const bytes = await sample(accounts[index % accounts.length]);
    totalBytes += bytes;
    times.push(performance.now() - before);
  }
}));
const elapsed = performance.now() - start;
times.sort((a, b) => a - b);
const percentile = (percentage) => Number(times[Math.ceil(times.length * percentage) - 1].toFixed(1));
console.log(JSON.stringify({ sampleSize, requests, parallelism, pageSize: Number(expectedRows),
  responsesPerSecond: Number((requests * 1000 / elapsed).toFixed(1)),
  p50Ms: percentile(0.50), p95Ms: percentile(0.95), p99Ms: percentile(0.99),
  averageBytes: Math.round(totalBytes / requests) }, null, 2));
