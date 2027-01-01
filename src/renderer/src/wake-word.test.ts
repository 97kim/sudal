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
