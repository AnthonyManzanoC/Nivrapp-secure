// Opt-in media smoke test. Run from the repository root with a local LiveKit executable:
// node tools/check-group-media.cjs <path-to-livekit-server> <path-to-chrome>
// Uses a direct pair of WebRTC peers, then a loopback-only SFU and three separate SDK clients.
// No real account, TURN, microphone or camera. Key distribution is exercised separately.
const { spawn } = require('node:child_process');
const { createHmac, randomBytes } = require('node:crypto');
const { createServer } = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');

async function exercise(tokens) {
  const { Room, RoomEvent, Track } = window.LivekitClient;
  const clients = [], timers = [], workers = [], tracks = [];
  const ids = Object.keys(tokens);
  const keys = ids.map(() => crypto.getRandomValues(new Uint8Array(32)));
  const errors = [];
  const until = async (label, check, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(label + ' timed out ' + JSON.stringify(errors.slice(0, 3)));
  };
  const createCamera = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const context = canvas.getContext('2d');
    const timer = setInterval(() => {
      context.fillStyle = 'hsl(' + (Date.now() % 360) + ',80%,50%)';
      context.fillRect(0, 0, 320, 180);
    }, 80);
    return { timer, track: canvas.captureStream(12).getVideoTracks()[0] };
  };
  const direct = async () => {
    const pair = [new RTCPeerConnection({ iceServers: [] }), new RTCPeerConnection({ iceServers: [] })];
    const [caller, callee] = pair;
    const audio = new AudioContext();
    const cameras = [];
    const negotiate = async restart => {
      const ufrag = () => caller.localDescription?.sdp.match(/a=ice-ufrag:(\S+)/)?.[1];
      const old = ufrag();
      await caller.setLocalDescription(await caller.createOffer({ iceRestart: restart }));
      await until('caller candidates', () => caller.iceGatheringState === 'complete');
      if (restart && (!old || old === ufrag())) throw Error('ICE credentials did not change');
      await callee.setRemoteDescription(caller.localDescription);
      await callee.setLocalDescription(await callee.createAnswer());
      await until('callee candidates', () => callee.iceGatheringState === 'complete');
      await caller.setRemoteDescription(callee.localDescription);
      await until('direct connection', () => pair.every(peer => peer.connectionState === 'connected'));
    };
    const stats = async () => Promise.all(pair.map(async peer => {
      const report = [...(await peer.getStats()).values()];
      if (report.some(item => item.candidateType === 'relay')) throw Error('Unexpected relay');
      const inbound = report.filter(item => item.type === 'inbound-rtp');
      return {
        voice: inbound.find(item => item.kind === 'audio')?.packetsReceived || 0,
        frames: inbound.find(item => item.kind === 'video')?.framesDecoded || 0,
      };
    }));
    const progress = async (label, video) => {
      const before = await stats();
      await until(label, async () => (await stats()).every((item, index) =>
        item.voice > before[index].voice + 5 && (!video || item.frames > before[index].frames + 2)));
    };
    const camera = () => {
      const camera = createCamera();
      cameras.push(camera);
      return camera.track;
    };
    try {
      await audio.resume();
      for (const peer of pair) {
        const source = audio.createOscillator();
        const output = audio.createMediaStreamDestination();
        source.connect(output);
        source.start();
        peer.addTrack(output.stream.getAudioTracks()[0], output.stream);
      }
      await negotiate(false);
      await progress('direct voice', false);
      await negotiate(true);
      await progress('voice after ICE restart', false);
      const senders = pair.map(peer => peer.addTrack(camera()));
      await negotiate(false);
      await progress('direct video upgrade', true);
      await senders[0].replaceTrack(null);
      await progress('voice while camera is off', false);
      await senders[0].replaceTrack(camera());
      await negotiate(true);
      await progress('new camera and video after ICE restart', true);
      return { iceRestarts: 2, relay: false, received: await stats() };
    } finally {
      pair.forEach(peer => peer.close());
      cameras.forEach(({ timer, track }) => { clearInterval(timer); track.stop(); });
      await audio.close();
    }
  };
  const directResult = await direct();
  const totals = async () => {
    const counts = [];
    for (const { id, room } of clients) {
      for (const remote of room.remoteParticipants.values()) {
        for (const pub of remote.trackPublications.values()) {
          if (!pub.track) continue;
          const stats = await pub.track.getRTCStatsReport();
          stats?.forEach(item => {
            if (item.type === 'inbound-rtp' && item.kind && pub.isEncrypted) {
              counts.push({ path: id + '<-' + remote.identity, kind: item.kind,
                received: item.kind === 'audio' ? item.totalSamplesReceived : item.framesDecoded });
            }
          });
        }
      }
    }
    return counts;
  };
  const flowing = async label => {
    // A previously decoded frame is not proof the track survived a rejoin.
    const key = item => item.path + ':' + item.kind;
    const baseline = new Map((await totals()).map(item => [key(item), item.received || 0]));
    await until(label, async () => {
      const current = new Map((await totals()).map(item => [key(item), item.received]));
      return clients.every(receiver => clients.every(sender => receiver === sender ||
        ['audio', 'video'].every(kind => {
          const name = receiver.id + '<-' + sender.id + ':' + kind;
          return current.get(name) > (baseline.get(name) || 0);
        })));
    });
  };
  try {
    const join = async id => {
      const worker = new Worker('/nivra-e2ee.worker.js');
      workers.push(worker);
      const keyProvider = new window.TestProvider();
      for (let i = 0; i < ids.length; i++) await keyProvider.install(ids[i], keys[i]);
      const room = new Room({ encryption: { keyProvider, worker }, adaptiveStream: false, dynacast: true });
      clients.push({ id, room, worker });
      room.on(RoomEvent.EncryptionError, error => errors.push(error.name));
      room.on(RoomEvent.TrackSubscribed, track => {
        const element = track.attach();
        element.muted = true;
        element.autoplay = true;
        document.body.append(element);
        void element.play().catch(() => {});
      });
      await room.setE2EEEnabled(true);
      await room.connect('ws://127.0.0.1:57980', tokens[id], { rtcConfig: { iceServers: [] } });
      await room.setE2EEEnabled(true);
      // Match GroupCallCryptoService. The SDK worker can acknowledge encryption
      // after setE2EEEnabled resolves. Never publish before confirmation.
      await until('room encryption confirmation', () => room.isE2EEEnabled, 5000);
    };
    for (const id of ids) await join(id);
    await until('roster', () => clients.every(({ room }) => room.remoteParticipants.size === 2));
    const publishAudio = async ({ room }) => {
      const audio = new MediaStreamTrackGenerator({ kind: 'audio' });
      const writer = audio.writable.getWriter();
      let timestamp = 0;
      const data = Float32Array.from({ length: 960 }, (_, i) => Math.sin(i * Math.PI / 60) * 0.08);
      tracks.push(audio);
      timers.push(setInterval(() => {
        if (writer.desiredSize <= 0) return;
        const sample = new AudioData({ format:'f32', sampleRate:48000, numberOfFrames:960, numberOfChannels:1, timestamp, data });
        timestamp += 20000;
        void writer.write(sample).finally(() => sample.close()).catch(() => {});
      }, 20));
      await room.localParticipant.publishTrack(audio, { source: Track.Source.Microphone });
    };
    for (const client of clients) await publishAudio(client);
    const all = async kind => (await totals()).filter(item => item.kind === kind && item.received > 0).length === 6;
    await until('six encrypted audio streams', () => all('audio'));
    const publishVideo = async ({ room }) => {
      const { timer, track: camera } = createCamera();
      timers.push(timer);
      tracks.push(camera);
      await room.localParticipant.publishTrack(camera, { source: Track.Source.Camera, simulcast: false });
    };
    for (const client of clients) await publishVideo(client);
    await until('six encrypted video streams', () => all('video'));
    await flowing('initial media');
    const leaving = clients.pop();
    await leaving.room.disconnect();
    leaving.worker.terminate();
    await until('departed participant removed', () => clients.every(({ room }) =>
      room.remoteParticipants.size === 1 && !room.remoteParticipants.has(leaving.id)));
    await flowing('media while one participant is absent');
    await join(leaving.id);
    await until('rejoined roster', () => clients.every(({ room }) => room.remoteParticipants.size === 2));
    await publishAudio(clients.at(-1));
    await publishVideo(clients.at(-1));
    await flowing('all encrypted tracks after rejoin');
    if (!await all('audio') || errors.length || clients.some(({ room }) => !room.isE2EEEnabled)) throw new Error('media error');
    return { direct: directResult, clients: clients.length, rejoined: leaving.id, encryptedTracks: await totals(), errors };
  } finally {
    timers.forEach(clearInterval);
    tracks.forEach(track => track.stop());
    await Promise.allSettled(clients.map(({room}) => room.disconnect()));
    workers.forEach(worker => worker.terminate());
  }
}

async function main() {
  const [, , binary, chrome = process.env.CHROME_BIN] = process.argv;
  if (!binary || !chrome || !fs.existsSync(binary) || !fs.existsSync(chrome)) throw Error('Pass paths to LiveKit and Chrome.');
  const app = path.resolve(__dirname, '../nivra-app');
  const sdk = path.join(app, 'node_modules/livekit-client/dist');
  const ts = require(path.join(app, 'node_modules/typescript'));
  const src = fs.readFileSync(path.join(app, 'src/app/core/services/publisher-key-provider.ts'), 'utf8');
  const compiled = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nivra-local-media-'));
  const secret = randomBytes(32).toString('hex');
  const testId = randomBytes(20).toString('hex');
  const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url');
  const issue = id => {
    const now = Math.floor(Date.now() / 1000);
    const data = b64({ alg:'HS256', typ:'JWT' }) + '.' + b64({ iss:'localtest', sub:id, nbf:now-5, exp:now+180,
      video:{ roomJoin:true, room:'lab-'+testId, canPublish:true, canSubscribe:true } });
    return data + '.' + createHmac('sha256', secret).update(data).digest('base64url');
  };
  const tokens = Object.fromEntries(['one','two','three'].map(id => [id, issue(id)]));
  let sfu, browser, server, timer;
  try {
    fs.writeFileSync(path.join(dir,'loopback.yml'), [
      'port: 57980', 'bind_addresses: ["127.0.0.1"]','rtc:', '  node_ip: 127.0.0.1','  use_external_ip: false',
      '  enable_loopback_candidate: true', '  tcp_port: 0','  udp_port: 57982', '  ips:', '    includes: ["127.0.0.1/32"]',
      'turn:', '  enabled: false','keys:', '  localtest: "'+secret+'"',
    ].join('\n'), { mode: 0o600 });
    sfu = spawn(path.resolve(binary), ['--config','loopback.yml'], { cwd:dir, windowsHide:true });
    let diagnostics = '';
    for (const buffer of [sfu.stdout, sfu.stderr]) buffer.on('data', d => { diagnostics = (diagnostics + d).slice(-3000); });
    for (let i = 0; i < 100 && !diagnostics.includes('starting LiveKit server'); i++) {
      if (sfu.exitCode !== null) throw Error('Local SFU exited: ' + diagnostics.replaceAll(secret,'[test-key]'));
      await sleep(100);
    }
    if (!diagnostics.includes('starting LiveKit server')) throw Error('Local SFU did not start');
    const result = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Browser timeout')), 85000);
      server = createServer(async (req,res) => {
        const done = (type, body) => { res.setHeader('Content-Type', type); res.end(body); };
        if (req.method === 'POST' && req.url === '/'+testId) {
          let raw = '';
          for await (const data of req) raw += data;
          res.end('received');
          try { const value = JSON.parse(raw); value.error ? reject(Error(value.error)) : resolve(value); } catch(e) { reject(e); }
          return;
        }
        const scripts = {
          '/client.js':path.join(sdk,'livekit-client.umd.js'),
          '/livekit-client.e2ee.worker.js':path.join(sdk,'livekit-client.e2ee.worker.js'),
          '/nivra-e2ee.worker.js':path.join(app,'src/assets/crypto/nivra-e2ee.worker.js'),
        };
        if (Object.hasOwn(scripts, req.url)) return done('text/javascript',fs.readFileSync(scripts[req.url]));
        if (req.url !== '/'+testId) { res.writeHead(404); res.end(); return; }
        done('text/html','<!doctype html><body><script src="/client.js"></script><script>'+
          'const exports={},require=()=>LivekitClient;'+compiled+'\nwindow.TestProvider=exports.PublisherKeyProvider;'+
          '('+exercise+')('+JSON.stringify(tokens)+').catch(e=>({error:e.message})).then(v=>fetch(location.pathname,{method:"POST",body:JSON.stringify(v)}));</script>');
      });
      server.listen(0,'127.0.0.1');
    });
    await once(server,'listening');
    browser = spawn(chrome, ['--headless=new','--disable-background-networking','--disable-gpu','--no-first-run',
      '--autoplay-policy=no-user-gesture-required','--user-data-dir='+path.join(dir,'chrome'),
      'http://127.0.0.1:'+server.address().port+'/'+testId], { windowsHide:true, stdio:'ignore' });
    console.log('PASS encrypted loopback SFU', JSON.stringify(await result));
  } finally {
    clearTimeout(timer);
    server?.close();
    for (const child of [browser,sfu]) if (child?.pid && child.exitCode === null) {
      const exited = once(child,'exit');
      child.kill();
      await exited;
    }
    if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('nivra-local-media-'))
      fs.rmSync(dir,{ recursive:true, force:true, maxRetries:5, retryDelay:300 });
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
