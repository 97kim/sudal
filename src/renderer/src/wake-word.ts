import { WAKE_EDGES as edges, WAKE_MAX_FRAMES as maxFrames, WAKE_MIN_FRAMES as minFrames, type Phrase } from "@shared/wake-profile";

// 16 kHz, 512점 FFT. 주파수가 높아질수록 넓은 대역으로 묶는다.
export const WAKE_FRAME_MS = 20;
export const WAKE_FFT_SIZE = 512;
export const WAKE_PAUSE = 16;
const bands = edges.length - 1;

// 발음마다 고정된 마이크 특성을 덜어 내고 각 프레임의 음량 차이를 없앤다.
function normalize(frames: Phrase): Phrase | null {
  const mean = Array<number>(bands).fill(0);
  for (const frame of frames) for (let i = 0; i < bands; i++) mean[i] += frame[i] / frames.length;
  let variation = 0;
  for (const frame of frames) {
    let energy = 0;
    for (let i = 0; i < bands; i++) {
      frame[i] -= mean[i];
      energy += frame[i] ** 2;
    }
    const norm = Math.sqrt(energy);
    variation += norm;
    for (let i = 0; i < bands; i++) frame[i] = Math.round(100 * frame[i] / Math.max(1, norm));
  }
  // 일정한 기계음이나 길게 울리는 단일 음은 호출어로 등록하지 않는다.
  return variation / frames.length > 13 ? frames : null;
}

// 짧은 발화만 모은다. 긴 대화는 도중에 잘라서 검사하지 않고 다음 쉼까지 버린다.
export class WakeDetector {
  private floor = -70;
  private frames: Phrase = [];
  private quiet = 0;
  private tooLong = false;

  push(spectrum: Float32Array): Phrase | null {
    const frame: number[] = [];
    let power = 0;
    for (let b = 0; b < bands; b++) {
      let sum = 0;
      for (let i = edges[b]; i < edges[b + 1]; i++) sum += 10 ** (spectrum[i] / 10);
      power += sum;
      frame.push(10 * Math.log10(Math.max(1e-12, sum / (edges[b + 1] - edges[b]))));
    }
    const db = 10 * Math.log10(Math.max(1e-12, power));
    const active = db > Math.max(-54, this.floor + 10);
    if (!active || this.tooLong) this.floor += (Math.max(-80, db) - this.floor) * (db < this.floor ? 0.15 : 0.02);
    if (!active && !this.tooLong && !this.frames.length) return null;
    this.quiet = active ? 0 : this.quiet + 1;
    if (this.quiet >= WAKE_PAUSE) {
      const frames = this.frames.slice(0, this.frames.length - WAKE_PAUSE + 1);
      this.frames = [];
      this.tooLong = false;
      this.quiet = 0;
      return frames.length >= minFrames ? normalize(frames) : null;
    }
    if (this.tooLong) return null;
    // 주변 소음이 섞인 아주 약한 대역은 무시한다.
    const low = Math.max(-90, Math.max(...frame) - 48);
    for (let i = 0; i < bands; i++) frame[i] = Math.max(low, frame[i]);
    const avg = frame.reduce((s, v) => s + v, 0) / bands;
    this.frames.push(frame.map(v => v - avg));
    if (this.frames.length - this.quiet > maxFrames) {
      this.tooLong = true;
      this.frames = [];
    }
    return null;
  }
}

// 말하는 속도 차이는 DTW로 맞춘다. 발화 길이와 정렬 범위를 제한한다.
export function phraseDistance(a: Phrase, b: Phrase): number {
  const n = a.length, m = b.length;
  if (Math.max(n, m) > Math.min(n, m) * 1.6) return Infinity;
  let prev = new Float64Array(m + 1).fill(Infinity);
  let row = new Float64Array(m + 1);
  prev[0] = 0;
  for (let i = 1; i <= n; i++) {
    row.fill(Infinity);
    for (let j = 1; j <= m; j++) {
      if (Math.abs(i / n - j / m) > 0.22) continue;
      let dot = 0;
      for (let k = 0; k < bands; k++) dot += a[i - 1][k] * b[j - 1][k];
      const cost = 1 - dot / 10_000;
      row[j] = cost + Math.min(prev[j - 1] + cost, prev[j] + 0.06, row[j - 1] + 0.06);
    }
    [prev, row] = [row, prev];
  }
  return prev[m] / (n + m);
}

// 등록할 때 세 번의 발음 차이를 보고 허용 범위를 정한다. 한 번만 비슷한 소리는 거른다.
export function wakeMatcher(samples: Phrase[]) {
  const [a, b, c] = samples;
  const distances = [phraseDistance(a, b), phraseDistance(a, c), phraseDistance(b, c)].sort((x, y) => x - y);
  const limit = Math.min(0.28, Math.max(0.115, distances[1] * 1.25 + 0.035));
  return (phrase: Phrase) => samples.filter(sample => phraseDistance(sample, phrase) <= limit).length >= 2;
}
