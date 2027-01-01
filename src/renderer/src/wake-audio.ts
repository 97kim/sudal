import { DICTATION_HZ, WAKE_HISTORY_SAMPLES } from "@shared/dictation";
import type { Phrase } from "@shared/wake-profile";
import { WAKE_FFT_SIZE as N, WAKE_FRAME_MS, WAKE_PAUSE, WakeDetector } from "./wake-word";

const STEP = DICTATION_HZ * WAKE_FRAME_MS / 1000;
const cosine = Float64Array.from({ length: N }, (_, i) => Math.cos(2 * Math.PI * i / N));
const sine = Float64Array.from({ length: N }, (_, i) => -Math.sin(2 * Math.PI * i / N));
// 기존 AnalyserNode와 같은 Blackman 창과 FFT 크기를 사용해 등록된 발음을 유지한다.
const taper = cosine.map((v, i) => (0.42 - 0.5 * v + 0.08 * cosine[(2 * i) % N]) / N);
const reversed = Uint16Array.from({ length: N }, (_, i) => {
  let index = 0;
  for (let size = N; size > 1; size >>= 1, i >>= 1) index = 2 * index + (i & 1);
  return index;
});

export type WakeClip = { phrase: Phrase; pcm?: ArrayBuffer };

// 오디오 스레드에서 정확히 320샘플마다 한 프레임을 분석한다. UI가 늦어져도 구간이 밀리지 않는다.
export class WakeAudio {
  private readonly detector = new WakeDetector();
  private readonly real = new Float64Array(N);
  private readonly imag = new Float64Array(N);
  private readonly db = new Float32Array(N / 2);
  private readonly history: Float32Array;
  private count = 0;

  constructor(private readonly speaker: boolean) {
    this.history = new Float32Array(speaker ? WAKE_HISTORY_SAMPLES : N);
  }

  push(input: Float32Array, emit: (clip: WakeClip) => void) {
    const { history } = this;
    for (const sample of input) {
      history[this.count++ % history.length] = sample;
      if (this.count % STEP) continue;
      const phrase = this.detector.push(this.spectrum());
      if (!phrase) continue;
      if (!this.speaker) {
        emit({ phrase });
        continue;
      }
      // 마지막 활성 프레임 뒤의 휴지기를 제외하고 앞 80ms와 뒤 60ms를 남긴다.
      const end = this.count - (WAKE_PAUSE - 3) * STEP;
      const start = Math.max(0, end - (phrase.length + 7) * STEP);
      const pcm = new Float32Array(end - start);
      for (let i = start; i < end; i++) pcm[i - start] = history[i % history.length];
      emit({ phrase, pcm: pcm.buffer });
    }
  }

  private spectrum() {
    const { real, imag, history, count, db } = this;
    for (let i = 0; i < N; i++) real[reversed[i]] = history[(count + history.length - N + i) % history.length] * taper[i];
    imag.fill(0);
    for (let half = 1; half < N; half *= 2) {
      const stride = N / (2 * half);
      for (let i = 0; i < half; i++) {
        const c = cosine[i * stride], s = sine[i * stride];
        for (let j = i; j < N; j += 2 * half) {
          const k = j + half;
          const x = c * real[k] - s * imag[k], y = s * real[k] + c * imag[k];
          real[k] = real[j] - x;
          imag[k] = imag[j] - y;
          real[j] += x;
          imag[j] += y;
        }
      }
    }
    for (let i = 0; i < db.length; i++) db[i] = 10 * Math.log10(real[i] ** 2 + imag[i] ** 2);
    return db;
  }
}
