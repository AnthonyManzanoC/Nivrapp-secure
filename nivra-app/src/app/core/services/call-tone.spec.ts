import { callRingDeadline, playLocalCue, renderCallCue } from './call-tone';

describe('local call audio', () => {
  it('bounds ringing by the original invitation even after a delayed delivery', () => {
    const now = Date.now();
    expect(callRingDeadline(new Date(now - 37_000).toISOString())).toBe(now + 8000);
    expect(callRingDeadline(new Date(now - 46_000).toISOString())).toBeLessThan(now);
    expect(callRingDeadline('invalid')).toBe(0);
    expect(playLocalCue('ringing', now - 1, fail)).toBeNull();
  });

  it('generates distinct, bounded, click-free cues with a quiet gap', () => {
    const peaks = (['ringing', 'calling', 'connecting'] as const).map(phase => {
      const pcm = renderCallCue(phase);
      expect(pcm[0]).toBe(0);
      expect(pcm.slice(-24_000).every(sample => sample === 0)).toBeTrue();
      expect(pcm.every(Number.isFinite)).toBeTrue();
      const peak = pcm.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
      expect(peak).toBeGreaterThan(.01);
      expect(peak).toBeLessThan(.1);
      return peak;
    });
    expect(peaks[0]).toBeGreaterThan(peaks[1]);
    expect(peaks[1]).toBeGreaterThan(peaks[2]);
  });

  it('keeps the ringtone off the microphone and releases its audio track exactly once', () => {
    const stopped = jasmine.createSpy();
    const player = playLocalCue('ringing', Date.now() + 10_000, stopped)!;
    expect(player.stream.getAudioTracks().length).toBe(1);
    expect(player.stream.getVideoTracks().length).toBe(0);
    const track = player.stream.getAudioTracks()[0];
    expect(track.readyState).toBe('live');
    player.stop();
    player.stop();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(track.readyState).toBe('ended');
  });
});
