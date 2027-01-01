import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { speakerBinding } from "./speaker-binding";
import { checkVector, extract, validSpeakerRequest } from "./speaker";
import { Dictation } from "./dictation";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const storage = {
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};
function vector(a: number, b: number) {
  return [a, b, ...Array(190).fill(0)];
}
const owner = vector(1, 0);
const other = vector(0, 1);
function sample(v: number[], previous: string[] = []) {
  const r = checkVector(v, previous, storage);
  assert.ok(typeof r === "object");
  return r.sample;
}

test("화자 등록 중에는 다른 목소리를 거절하고 대기 중에는 세 번 중 둘 이상 일치해야 한다", () => {
  const first = sample(owner);
  assert.equal(checkVector(other, [first], storage), "mismatch");
  const second = sample(vector(3, 1), [first]);
  const third = sample(vector(3, -1), [first, second]);
  assert.equal(checkVector(vector(8, 2), [first, second, third], storage), "match");
  assert.equal(checkVector(other, [first, second, third], storage), "mismatch");
  assert.equal(checkVector(owner, [first, second, sample(other)], storage), "match");
  assert.equal(checkVector(other, [first, second, sample(other)], storage), "mismatch");
});

test("유효하지 않은 화자 특징이나 복호화 실패는 일치로 간주하지 않는다", () => {
  assert.throws(() => checkVector(vector(0, 0), [], storage));
  assert.throws(() => checkVector(vector(NaN, 1), [], storage));
  assert.throws(() => checkVector([1], [], storage));
  const ref = sample(owner);
  assert.throws(() => checkVector(owner, [ref, ref, "corrupt"], storage));
  assert.throws(() => checkVector(owner, [ref], { ...storage, decryptString() { throw new Error(); } }));
});

test("호출어 길이, 무음, 비정상 파형과 과도한 등록 정보는 모델 실행 전에 거절한다", () => {
  const pcm = new Float32Array(16000).fill(0.15);
  assert.ok(validSpeakerRequest(pcm.buffer, []));
  for (const buffer of [new ArrayBuffer(64000), new ArrayBuffer(32001), pcm.slice(0, 500).buffer,
    new Float32Array(48001).fill(1).buffer, pcm.slice().fill(Infinity).buffer, pcm.slice().fill(NaN).buffer]) {
    assert.ok(!validSpeakerRequest(buffer, []));
  }
  for (const samples of [[""], ["a".repeat(2049)], ["a", "b", "c", "d"]]) {
    assert.ok(!validSpeakerRequest(pcm.buffer, samples));
  }
});

test("화자 모델이 없으면 확인 실패로 끝내고 전송이나 일반 받아쓰기는 시작하지 않는다", async t => {
  const dir = await mkdtemp(join(tmpdir(), "sudal-speaker-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dictation = new Dictation(dir, () => assert.fail("Whisper 실행"));
  assert.equal(await dictation.speakerCheck("test", new Float32Array(16000).fill(0.15).buffer, ["a", "b", "c"]), "failed");
});

test("지원하는 운영체제와 아키텍처에 맞는 화자 모듈만 선택한다", () => {
  assert.equal(speakerBinding("darwin", "arm64"), "sherpa-onnx-darwin-arm64");
  assert.equal(speakerBinding("win32", "x64"), "sherpa-onnx-win-x64");
  assert.throws(() => speakerBinding("darwin", "x64"));
  assert.throws(() => speakerBinding("linux", "arm64"));
});

test("화자 분석을 취소하거나 시간 초과, 모델 오류가 발생하면 실행된 프로세스를 한 번만 종료한다", async () => {
  for (const reason of ["early", "abort", "timeout", "failed", "retry"]) {
    const controller = new AbortController();
    let kills = 0;
    let sent = 0;
    const child = Object.assign(new EventEmitter(), { kill: () => kills++, postMessage: () => sent++ });
    const fork = (() => child) as unknown as typeof import("electron").utilityProcess.fork;
    const pending = extract("test", new ArrayBuffer(0), controller.signal, fork, 5);
    if (reason === "early") controller.abort();
    child.emit("spawn");
    if (reason === "abort") controller.abort();
    if (reason === "failed") child.emit("message", "failed");
    if (reason === "retry") child.emit("message", null);
    if (reason === "timeout") await new Promise(resolve => setTimeout(resolve, 15));
    if (reason === "timeout") assert.equal(await pending, "timeout");
    else if (reason === "retry") assert.equal(await pending, null);
    else await assert.rejects(pending);
    child.emit("exit");
    controller.abort();
    assert.equal(kills, 1);
    assert.equal(sent, reason === "early" ? 0 : 1);
  }
});
