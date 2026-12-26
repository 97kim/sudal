import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { DICTATION_HZ, DICTATION_MAX_BYTES } from "@shared/dictation";
import { Dictation, transcribeInWorker } from "./dictation";
import { DictationModel } from "./dictation-model";

const bytes = Buffer.from("small test model");
async function fixture(t: TestContext, body = bytes) {
  const path = await mkdtemp(join(tmpdir(), "sudal-dictation-"));
  t.after(() => rm(path, { force: true, recursive: true, maxRetries: 3 }));
  return new DictationModel(path, {
    url: "data:application/octet-stream;base64," + body.toString("base64"),
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

test("받아쓰기 모델은 검증 후에만 설치하고, 다시 쓴 파일은 크기가 같아도 재검증한다", async t => {
  const model = await fixture(t);
  const progress: number[] = [];
  const signal = new AbortController().signal;
  assert.equal(await model.ready(), false);
  await model.download(signal, p => progress.push(p));
  assert.equal(progress.at(-1), 100);
  assert.ok(progress.slice(0, -1).every(p => p >= 0 && p < 100));
  assert.deepEqual(await readFile(model.path), bytes);
  assert.equal(await model.ready(), true);
  await model.download(signal, () => assert.fail("이미 설치된 모델을 다시 받음"));
  await writeFile(model.path, Buffer.alloc(bytes.length));
  await utimes(model.path, 1, 1);
  assert.equal(await model.ready(), false);
  await model.download(signal, () => {});
  assert.equal(await model.ready(), true);
});

test("잘리거나 너무 크거나 해시가 틀린 모델은 설치하지 않고 임시 파일도 지운다", async t => {
  for (const body of [bytes.subarray(1), Buffer.alloc(bytes.length + 1), Buffer.alloc(bytes.length)]) {
    const model = await fixture(t, body);
    const progress: number[] = [];
    await assert.rejects(model.download(new AbortController().signal, p => progress.push(p)));
    assert.equal(progress.includes(100), false);
    assert.deepEqual(await readdir(dirname(model.path)), []);
  }
});

test("다운로드 취소 시 불완전한 파일을 남기지 않고 재시도할 수 있다", async t => {
  const model = await fixture(t);
  const abort = new AbortController();
  await assert.rejects(model.download(abort.signal, () => abort.abort()), { name: "AbortError" });
  assert.deepEqual(await readdir(dirname(model.path)), []);
  await model.download(new AbortController().signal, () => {});
  assert.equal(await model.ready(), true);
});

test("시작 시 중단된 모델의 임시 파일만 정리하고, 새 다운로드와 정리가 겹치지 않는다", async t => {
  const model = await fixture(t);
  const dir = dirname(model.path);
  await mkdir(dir);
  const partial = () => model.path + "." + randomUUID() + ".part";
  const stale = partial();
  const unrelated = model.path + ".backup.part";
  const folder = partial();
  await mkdir(folder);
  await writeFile(stale, bytes);
  await writeFile(unrelated, bytes);
  const cleanup = model.cleanupInterruptedDownloads();
  await Promise.all([cleanup, model.download(new AbortController().signal, () => {})]);
  await assert.rejects(readFile(stale), { code: "ENOENT" });
  assert.deepEqual(await readFile(unrelated), bytes);
  assert.deepEqual(await readdir(folder), []);
  assert.equal(await model.ready(), true);
  const active = partial();
  await writeFile(active, bytes);
  await model.cleanupInterruptedDownloads();
  assert.deepEqual(await readFile(active), bytes);
});

test("종료 시 취소한 다운로드의 비동기 파일 정리까지 기다린다", async t => {
  const service = new Dictation(tmpdir());
  let cleaned = false;
  t.mock.method(DictationModel.prototype, "download", (signal: AbortSignal) => new Promise<void>((_, reject) => {
    signal.addEventListener("abort", () => setImmediate(() => {
      cleaned = true;
      reject(signal.reason);
    }), { once: true });
  }));
  const download = service.download("active", () => {});
  const shutdown = service.shutdown();
  assert.equal(cleaned, false);
  await shutdown;
  assert.equal(cleaned, true);
  assert.equal(await download, false);
  assert.equal(service.shutdown(), undefined);
});

function workerFixture() {
  const messages: unknown[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: undefined, stderr: null, stdout: null,
    kills: 0,
    kill() { this.kills++; return true; },
    postMessage(message: unknown) { messages.push(message); },
  });
  const data = { model: "dummy", pcm: new ArrayBuffer(16), language: "ko" as const };
  const abort = new AbortController();
  const result = transcribeInWorker(child, data, abort.signal);
  return { child, data, messages, abort, result };
}

test("워커 기동 전 취소하면 음성을 전달하지 않고 spawn 즉시 한 번만 종료한다", async () => {
  const { child, messages, abort, result } = workerFixture();
  abort.abort();
  assert.deepEqual(await result, { error: "failed" });
  assert.equal(child.kills, 0);
  child.emit("spawn");
  child.emit("exit", 0);
  assert.equal(child.kills, 1);
  assert.deepEqual(messages, []);
});

test("워커 기동 후에만 음성을 전달하고 인식 완료·취소·비정상 종료를 구분한다", async () => {
  for (const outcome of ["message", "abort", "exit"]) {
    const { child, data, messages, abort, result } = workerFixture();
    assert.deepEqual(messages, []);
    child.emit("spawn");
    assert.deepEqual(messages, [data]);
    if (outcome === "abort") abort.abort();
    else if (outcome === "exit") child.emit("exit", 1);
    child.emit("message", "완료");
    assert.deepEqual(await result, outcome === "message" ? { text: "완료" } : { error: "failed" });
    assert.equal(child.kills, outcome === "exit" ? 0 : 1);
  }
});

test("음성 입력 크기, 언어, 무음과 단발성 소리를 네이티브 모듈 실행 전에 검사한다", async t => {
  const model = await fixture(t);
  const service = new Dictation(dirname(dirname(model.path)));
  const samples = new Int16Array(DICTATION_HZ);
  assert.deepEqual(await service.transcribe("a", new ArrayBuffer(3), "ko"), { error: "failed" });
  assert.deepEqual(await service.transcribe("a", new ArrayBuffer(DICTATION_MAX_BYTES + 2), "ko"), { error: "failed" });
  assert.deepEqual(await service.transcribe("a", samples.buffer, "wrong" as never), { error: "failed" });
  assert.deepEqual(await service.transcribe("a", samples.buffer, "ko"), { error: "silent" });
  samples[0] = 32000;
  assert.deepEqual(await service.transcribe("a", samples.buffer, "en"), { error: "silent" });
  samples.fill(1000);
  assert.deepEqual(await service.transcribe("a", samples.buffer, "auto"), { error: "model" });
});

test("자기 작업만 취소하고 이전 작업이 늦게 종료되어도 새 작업을 유지한다", async t => {
  const service = new Dictation(tmpdir());
  t.mock.method(DictationModel.prototype, "download", (signal: AbortSignal) => new Promise<void>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const start = (id: string) => service.download(id, () => {});
  const first = start("first");
  service.cancel("other");
  assert.equal(await start("busy"), false);
  service.cancel("first");
  const second = start("second");
  assert.equal(await first, false);
  assert.equal(await start("busy"), false);
  service.cancel();
  assert.equal(await second, false);
});
