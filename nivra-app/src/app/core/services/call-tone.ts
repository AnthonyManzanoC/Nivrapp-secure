export type TonePhase = 'calling' | 'ringing' | 'connecting';

// Matches CallPushOutbox.InvitationLifetime. A late event never buys another full ring.
export function callRingDeadline(startedAt: string): number {
  const start = Date.parse(startedAt);
  return Number.isFinite(start) ? Math.min(start, Date.now()) + 45_000 : 0;
}

const RATE = 24_000;
const cues = {
  ringing:    { period: 2.65, pulses: [0, .36], duration: .31, frequency: 735, sweep: 48, volume: .088 },
  calling:    { period: 3.05, pulses: [0, .58], duration: .43, frequency: 425, sweep: 0, volume: .054 },
  connecting: { period: 3.8,  pulses: [0],      duration: .23, frequency: 510, sweep: 95, volume: .032 },
};

// Render one period of a local UI sound. Smooth edges and silence at the loop
// boundary prevent clicks. One source avoids accumulating oscillators in a frozen tab.
export function renderCallCue(phase: TonePhase): Float32Array<ArrayBuffer> {
  const cue = cues[phase];
  const samples = new Float32Array(Math.round(RATE * cue.period));
  for (const offset of cue.pulses) {
    for (let i = 0; i < Math.round(RATE * cue.duration); i++) {
      const t = i / RATE;
      const angle = 2 * Math.PI * t * (cue.frequency + cue.sweep * t / (2 * cue.duration));
      const edge = Math.min(1, t / .022, (cue.duration - t) / .095);
      const envelope = (.5 - .5 * Math.cos(Math.PI * edge)) * Math.exp(-1.8 * t);
      samples[Math.round(offset * RATE) + i] = cue.volume * envelope *
        (.84 * Math.sin(angle) + .16 * Math.sin(angle * 2));
    }
  }
  return samples;
}

export function playLocalCue(phase: TonePhase, deadline: number, onStop: () => void) {
  const Audio = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Audio || deadline <= Date.now()) return null;
  const context = new Audio();
  let output: MediaStreamAudioDestinationNode | undefined;
  let source: AudioBufferSourceNode | undefined;
  let stopped = false;
  const resume = () => {
    if (stopped) return;
    const remaining = (deadline - Date.now()) / 1000;
    if (remaining <= 0) { stop(); return; }
    // Audio time stops during suspension. Re-arm against the original wall clock.
    source?.stop(context.currentTime + remaining);
    if (context.state !== 'running') void context.resume().catch(() => undefined);
  };
  function stop() {
    if (stopped) return;
    stopped = true;
    document.removeEventListener('pointerdown', resume);
    document.removeEventListener('keydown', resume);
    document.removeEventListener('visibilitychange', resume);
    if (source) {
      source.onended = null;
      source.disconnect();
    }
    output?.stream.getTracks().forEach(track => track.stop());
    void context.close().catch(() => undefined);
    onStop();
  }
  try {
    const cue = renderCallCue(phase);
    const buffer = context.createBuffer(1, cue.length, RATE);
    buffer.copyToChannel(cue, 0);
    output = context.createMediaStreamDestination();
    source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(output);
    source.onended = stop;
    source.start();
    document.addEventListener('pointerdown', resume);
    document.addEventListener('keydown', resume);
    document.addEventListener('visibilitychange', resume);
    resume();
    return stopped ? null : { stream: output.stream, stop };
  } catch {
    stop();
    return null;
  }
}
