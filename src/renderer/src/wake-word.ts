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
  private levels: number[] = [];
  private tooLong = false;

  // 시작 부분은 일단 보존한다. 발화 뒤의 320ms가 일정한 저음량 배경음이면
  // 앞에서도 같은 배경만 덜어낸다. 끝 시점은 일반 무음과 같아 PCM 구간도 일치한다.
  private backgroundStart() {
    const end = this.frames.length - WAKE_PAUSE;
    if (end < 0) return null;
    const ref = this.frames[end];
    // 저주파가 강한 팬 소리는 허용하되 한 프레임이라도 단일 음이 두드러지면 보존한다.
    const similar = (i: number) => {
      if (this.levels[i] >= -38 || Math.abs(this.levels[i] - this.levels[end]) >= 3) return false;
      let total = 0;
      for (let j = 0; j < bands; j++) {
        const delta = Math.abs(this.frames[i][j] - ref[j]);
        if (this.frames[i][j] > 30 || delta > 16) return false;
        total += delta;
      }
      return total < 5 * bands;
    };
    for (let i = end; i < this.frames.length; i++) if (!similar(i)) return null;
    this.floor = Math.min(...this.levels.slice(end));
    let start = 0;
    while (start < end && similar(start)) start++;
    return start;
  }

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
    if (this.tooLong) {
      if (this.quiet >= WAKE_PAUSE) {
        this.tooLong = false;
        this.quiet = 0;
      }
      return null;
    }
    // 주변 소음이 섞인 아주 약한 대역은 무시한다.
    const low = Math.max(-90, Math.max(...frame) - 48);
    for (let i = 0; i < bands; i++) frame[i] = Math.max(low, frame[i]);
    const avg = frame.reduce((s, v) => s + v, 0) / bands;
    this.frames.push(frame.map(v => v - avg));
    this.levels.push(db);
    const start = this.quiet >= WAKE_PAUSE ? 0 : this.backgroundStart();
    if (start !== null) {
      const frames = this.frames.slice(start, -WAKE_PAUSE);
      this.frames = [];
      this.levels = [];
      this.quiet = 0;
      return frames.length >= minFrames && frames.length <= maxFrames ? normalize(frames) : null;
    }
    // 발화 앞뒤에 배경음이 붙은 경우에도 전체 발화 길이로 판정한다.
    if (this.frames.length >= maxFrames + 2 * WAKE_PAUSE) {
      this.tooLong = true;
      this.frames = [];
      this.levels = [];
    }
    return null;
  }
}

// 말하는 속도 차이는 DTW로 맞춘다. 발화 길이와 정렬 범위를 제한한다.
export function phraseDistance(a: Phrase, b: Phrase, mode: "standard" | "personal" | "smoothed" = "standard"): number {
  const smooth = mode === "smoothed";
  const n = a.length, m = b.length;
  if (Math.max(n, m) > Math.min(n, m) * (mode === "standard" ? 1.6 : 1.85)) return Infinity;
  const step = smooth ? 0.02 : 0.06;
  let prev = new Float64Array(m + 1).fill(Infinity);
  let row = new Float64Array(m + 1);
  prev[0] = 0;
  for (let i = 1; i <= n; i++) {
    row.fill(Infinity);
    for (let j = 1; j <= m; j++) {
      if (Math.abs(i / n - j / m) > 0.22) continue;
      let dot = 0;
      for (let k = 0; k < bands; k++) dot += a[i - 1][k] * b[j - 1][k];
      const delta = 1 - dot / 10_000;
      // 평활화로 비슷해진 다른 문구를 거르기 위해 일부 구간의 큰 차이에 더 큰 비용을 준다.
      const cost = smooth ? delta * delta : delta;
      row[j] = cost + Math.min(prev[j - 1] + cost, prev[j] + step, row[j - 1] + step);
    }
    [prev, row] = [row, prev];
  }
  const mean = prev[m] / (n + m);
  return smooth ? Math.sqrt(mean) : mean;
}

// 인접 대역과 앞뒤 20ms를 1:2:1로 섞어 음높이와 짧은 잔향의 영향을 줄인다.
// 저장된 발음은 건드리지 않고 비교할 때만 같은 변환을 적용한다.
function smoothPhrase(phrase: Phrase): Phrase {
  const freq = phrase.map(frame => frame.map((v, i) => (frame[i - 1] ?? v) + 2 * v + (frame[i + 1] ?? v)));
  return freq.map((frame, j) => {
    const values = frame.map((v, i) => (freq[j - 1]?.[i] ?? v) + 2 * v + (freq[j + 1]?.[i] ?? v));
    const scale = 100 / Math.max(1, Math.hypot(...values));
    return values.map(v => v * scale);
  });
}

// 등록 샘플은 세 개다. 두 번째로 가까운 거리를 기준으로 한 번만 비슷한 소리를 거른다.
function median(values: number[]) {
  return values.sort((x, y) => x - y)[1];
}

// 등록할 때 세 번의 발음 차이를 보고 허용 범위를 정한다.
export function wakeMatcher(samples: Phrase[], personal = false) {
  const typical = ([a, b, c]: Phrase[], mode: "standard" | "smoothed") =>
    median([phraseDistance(a, b, mode), phraseDistance(a, c, mode), phraseDistance(b, c, mode)]);
  const limit = Math.min(0.28, Math.max(0.115, typical(samples, "standard") * 1.25 + 0.035));
  const smoothed = personal ? samples.map(smoothPhrase) : null;
  const smoothLimit = smoothed ? Math.min(0.18, 0.13 + typical(smoothed, "smoothed") * 0.4) : 0;
  return (phrase: Phrase) => {
    const raw = samples.map(sample => phraseDistance(sample, phrase, personal ? "personal" : "standard"));
    if (raw.filter(d => d <= limit).length >= 2) return true;
    // 평활화로 다른 문구가 비슷해 보여도 원래 발음이 등록 허용 범위를 벗어나면 거절한다.
    if (!smoothed || raw.filter(d => d <= 0.30).length < 2) return false;
    const candidate = smoothPhrase(phrase);
    // 같은 비용 함수로 비교해 평활화가 거리 자체를 뚜렷이 줄일 때만 보완한다.
    // 같은 사람이 다른 문구를 말하면 화자 확인만으로는 걸러낼 수 없다.
    const distance = median(smoothed.map((sample, i) =>
      raw[i] <= 0.30 ? phraseDistance(sample, candidate, "smoothed") : Infinity));
    if (distance > smoothLimit) return false;
    const original = median(samples.map(sample => phraseDistance(sample, phrase, "smoothed")));
    return distance <= 0.7 * original;
  };
}
