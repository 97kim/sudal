import { test } from "node:test";
import assert from "node:assert/strict";
import { WakeAudio, type WakeClip } from "./wake-audio";
import { DICTATION_HZ } from "@shared/dictation";

// 한 번 순환한 뒤 2초보다 긴 호출어의 처음과 끝을 모두 보존하는지 확인한다.
function capture(speaker: boolean, chunk: number, seconds = 2.3) {
  const audio = new WakeAudio(speaker);
  const start = 4 * DICTATION_HZ;
  const length = seconds * DICTATION_HZ;
  const samples = new Float32Array(start + length + DICTATION_HZ);
  for (let i = 0; i < length; i++) {
    const hz = [360, 1900, 780, 3750, 1250][Math.floor(i * 5 / length)];
    samples[start + i] = 0.6 * Math.sin(2 * Math.PI * i * hz / DICTATION_HZ);
  }
  const clips: WakeClip[] = [];
  for (let i = 0; i < samples.length; i += chunk) audio.push(samples.subarray(i, i + chunk), clip => clips.push(clip));
  return { clips, original: samples.slice(start, start + length) };
}

test("음성 처리 블록 길이에 무관하게 2.3초 전체를 정확히 한 번 추출한다", () => {
  const { clips, original } = capture(true, 128);
  assert.equal(clips.length, 1);
  assert.deepEqual(capture(true, 701).clips, clips);
  const pcm = new Float32Array(clips[0].pcm!);
  const first = pcm.findIndex(v => v !== 0) - 1;
  assert.ok(first >= 0);
  assert.deepEqual(pcm.slice(first, first + original.length), original);
});

test("일반 대기 중에는 파형을 넘기지 않고 긴 대화는 자르지 않고 무시한다", () => {
  const { clips } = capture(false, 128, 0.8);
  assert.equal(clips.length, 1);
  assert.equal(clips[0].pcm, undefined);
  assert.deepEqual(capture(true, 128, 3).clips, []);
});
