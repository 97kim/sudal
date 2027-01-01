import { test } from "node:test";
import assert from "node:assert/strict";
import { WAKE_FFT_SIZE, WakeDetector, wakeMatcher } from "./wake-word";
import { readWakeProfile, type Phrase } from "@shared/wake-profile";

const silence = new Float32Array(WAKE_FFT_SIZE / 2).fill(-Infinity);
const notes = [10, 64, 23, 118, 40];
function play(detector: WakeDetector, bins = notes, frames = 8, db = -28, gap = 20) {
  const result: Phrase[] = [];
  for (const bin of bins) {
    const spectrum = silence.slice();
    spectrum[bin] = db;
    for (let i = 0; i < frames; i++) {
      const phrase = detector.push(spectrum);
      if (phrase) result.push(phrase);
    }
  }
  for (let i = 0; i < gap; i++) {
    const phrase = detector.push(silence);
    if (phrase) result.push(phrase);
  }
  return result;
}

test("호출 대기는 한 마디 뒤에 쉼이 있을 때만 한 건을 내준다", () => {
  const detector = new WakeDetector();
  assert.deepEqual(play(detector, notes, 8, -28, 6), []);
  assert.equal(play(detector, []).length, 1);
  assert.deepEqual(play(detector, []), []);
});

test("짧은 소음, 단일 음, 너무 작은 소리, 긴 대화를 무시하고 다음 호출을 듣는다", () => {
  const detector = new WakeDetector();
  assert.deepEqual(play(detector, notes, 2), []);
  assert.deepEqual(play(detector, [10], 45), []);
  assert.deepEqual(play(detector, notes, 8, -80), []);
  assert.deepEqual(play(detector, notes, 26), []);
  assert.equal(play(detector).length, 1);
});

test("속도와 음량이 달라도 순서가 비슷한 등록 발음 두 개 이상과 일치해야 한다", () => {
  const detector = new WakeDetector();
  const samples = [7, 8, 9].map(n => play(detector, notes, n)[0]);
  const reverse = play(detector, [...notes].reverse())[0];
  const match = wakeMatcher(samples);
  assert.ok(match(play(detector, notes, 10, -41)[0]));
  assert.ok(!match(reverse));
  assert.ok(!match(play(detector, notes, 15)[0]));
  assert.ok(!wakeMatcher([samples[0], samples[1], reverse])(reverse));
});

test("유효한 등록 정보가 없는 기기에서는 마이크 대기를 켜지 않는다", () => {
  const samples = [7, 8, 9].map(n => play(new WakeDetector(), notes, n)[0]);
  const saved = JSON.stringify({ enabled: false, samples });
  assert.equal(JSON.stringify(readWakeProfile(saved)), saved);
  for (const bad of [null, "{", "null", JSON.stringify({ samples, enabled: 1 }),
    JSON.stringify({ enabled: true, samples: samples.slice(1) }),
    JSON.stringify({ enabled: true, samples: [samples[0], samples[1], [[]]] })]) {
    assert.equal(readWakeProfile(bad), null);
  }
});

test("기존 호출어는 유지하고 손상된 화자 등록은 화자 제한을 해제하지 않고 중단한다", () => {
  const samples = [7, 8, 9].map(n => play(new WakeDetector(), notes, n)[0]);
  const read = (speaker?: unknown) => readWakeProfile(JSON.stringify({ enabled: true, samples, speaker }));
  assert.equal(read()?.enabled, true);
  const saved = { enabled: true, samples: ["a", "b", "c"] };
  assert.deepEqual(read(saved)?.speaker, saved);
  for (const bad of [null, {}, { ...saved, enabled: "1" }, { ...saved, samples: [] },
    { ...saved, samples: ["a", "", "c"] }, { ...saved, samples: [1, 2, 3] }]) assert.equal(read(bad), null);
});

test("화자 확인을 거칠 때에만 등록보다 느린 발음을 후보로 허용한다", () => {
  const detector = new WakeDetector();
  const samples = [6, 6, 7].map(n => play(detector, notes, n)[0]);
  const slow = play(detector, notes, 11)[0];
  const personal = wakeMatcher(samples, true);
  assert.equal(wakeMatcher(samples)(slow), false);
  assert.ok(personal(slow));
  assert.equal(personal(play(detector, notes, 13)[0]), false);
  assert.equal(personal(play(detector, [...notes].reverse(), 11)[0]), false);
});

test("화자 확인용 추가 비교는 인접 대역의 변화만 보완하며 원본을 바꾸지 않는다", () => {
  const samples = [7, 8, 9].map(n => play(new WakeDetector(), notes, n)[0]);
  const original = structuredClone(samples);
  const shifted = samples[1].map(frame => frame.map((v, i) =>
    Math.round(0.8 * v + 0.6 * (frame[i + 1] ?? 0))));
  assert.equal(wakeMatcher(samples)(shifted), false);
  assert.ok(wakeMatcher(samples, true)(shifted));
  assert.equal(wakeMatcher(samples, true)([...shifted].reverse()), false);
  assert.deepEqual(samples, original);
});

test("일부 대역을 부드럽게 하면 비슷해지는 다른 끝음은 개인 모드에서도 거절한다", () => {
  const samples = [7, 8, 9].map(n => play(new WakeDetector(), notes, n)[0]);
  const other = play(new WakeDetector(), [10, 64, 23, 118, 48])[0];
  assert.equal(wakeMatcher(samples, true)(other), false);
});

function detect(parts: [Float32Array, number][]) {
  const detector = new WakeDetector();
  const clips: Phrase[] = [];
  for (const [frame, count] of parts) {
    for (let i = 0; i < count; i++) {
      const clip = detector.push(frame);
      if (clip) clips.push(clip);
    }
  }
  return clips.map(clip => clip.length);
}

test("팬 소리가 있어도 마이크를 켠 직후부터 첫 호출어 전체를 보존한다", () => {
  const flat = new Float32Array(WAKE_FFT_SIZE / 2).fill(-74);
  const fan = flat.slice();
  fan.fill(-55, 3, 9);
  for (const noise of [flat, fan]) {
    const phrase: [Float32Array, number][] = notes.map(bin => {
      const frame = noise.slice();
      frame[bin] = -25;
      return [frame, 7];
    });
    for (const delay of [0, 5, 9, 10, 15, 16, 60]) {
      assert.deepEqual(detect([[noise, delay], ...phrase, [noise, 60]]), [35]);
    }
    assert.deepEqual(detect([[noise, 200]]), []);
  }
});

test("약하고 일정한 첫 200~240ms를 잡음으로 버리지 않는다", () => {
  const onset = silence.slice().fill(-80);
  onset.fill(-64, 6, 16);
  onset.fill(-70, 28, 45);
  for (const db of [-52, -46, -38, -26]) {
    const rest: [Float32Array, number][] = notes.slice(1).map(bin => {
      const frame = silence.slice().fill(-90);
      frame[bin] = db;
      return [frame, 5];
    });
    for (const n of [9, 10, 12]) {
      assert.deepEqual(detect([[onset, n], ...rest, [silence, 24]]), [n + 20]);
    }
  }
});
