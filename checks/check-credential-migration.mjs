// Run only against a disposable loopback API with a fresh database and disabled push.
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';

const [port, mode] = process.argv.slice(2);
assert.equal(mode, '--disposable-db');
assert.match(port, /^[1-9][0-9]{3,4}$/);
const url = 'http://127.0.0.1:' + port;
const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(30_000) });
const ready = await (await fetch(url + '/health/ready', options())).json();
assert.equal(ready.status, 'ok');
for (const flag of ['pushFcmReady', 'pushWebReady', 'sharedStorageReady']) assert.equal(ready[flag], false);

async function post(path, body) {
  const res = await fetch(url + '/auth/' + path, {
    ...options(), method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.ok(res.ok, path + ' HTTP ' + res.status);
  return res.json();
}
function proof(pass, salt) {
  const input = Buffer.concat([Buffer.from('nivra-auth-v1\0'), Buffer.from(salt, 'base64')]);
  const key = pbkdf2Sync(pass, input, 600000, 32, 'sha256');
  return { authKey: key.toString('base64'), authSalt: salt, password: '' };
}
const base = { deviceName: 'Local migration test', keyBundle: {} };
for (const legacy of [true, false]) {
  const password = randomBytes(20).toString('hex');
  let salt = randomBytes(16).toString('base64');
  const registration = legacy ? { password } : proof(password, salt);
  const { user } = await post('register-private', { ...base, ...registration });
  if (legacy) {
    const details = await post('credential', { purpose: 'login', alias: user.alias });
    assert.equal(details.salt, null);
    const migrated = await post('login', { ...base, alias: user.alias, password, resolveOnly: true, upgradeCredential: true });
    assert.ok(migrated.authSalt);
    salt = migrated.authSalt;
  }
  const credential = proof(password, salt);
  for (const alias of ['@' + user.alias, user.nivraNumber, user.alias]) {
    assert.ok(alias);
    const challenge = await post('credential', { purpose: 'login', alias });
    assert.equal(challenge.salt, salt);
    const again = await post('login', { ...base, ...credential, alias, resolveOnly: true });
    assert.equal(again.userId, user.id);
  }
  const next = await post('login', { ...base, ...credential, alias: user.alias, deviceName: 'Another laboratory device' });
  assert.equal(next.user.id, user.id);
  assert.ok(next.tokens.accessToken);
  console.log('PASS', legacy ? 'migrated' : 'new', 'private account via ID, alias, @alias and a new session');
}
