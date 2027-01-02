import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { DICTATION_CHUNK_BYTES, tinyLanguage, DICTATION_HZ, DICTATION_MAX_BYTES, DICTATION_MODELS, DICTATION_MODEL_IDS, isDictationModel, type DictationModelId } from "@shared/dictation";
import { Dictation } from "./dictation";
import { startWorker } from "./dictation-process";
import { DictationModel } from "./dictation-model";

const bytes = Buffer.from("small test model");
async function fixture(t: TestContext, body = bytes) {
  const path = await mkdtemp(join(tmpdir(), "sudal-dictation-"));
  t.after(() => rm(path, { force: true, recursive: true, maxRetries: 3 }));
  return new DictationModel(path, "small", {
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

test("모델마다 별도 파일을 쓰고 각 모델이 남긴 임시 파일만 정리한다", async t => {
  const small = await fixture(t);
  const dir = dirname(dirname(small.path));
  assert.equal(new Dictation(dir).defaultModel, "balanced");
  await small.download(new AbortController().signal, () => {});
  const service = new Dictation(dir);
  const paths = DICTATION_MODEL_IDS.map(id => new DictationModel(dir, id).path);
  assert.equal(new Set(paths).size, DICTATION_MODEL_IDS.length);
  assert.ok(paths.includes(small.path));
  for (const path of paths) await writeFile(path + "." + randomUUID() + ".part", bytes);
  await service.cleanupInterruptedDownloads();
  assert.deepEqual(await readdir(dirname(small.path)), ["ggml-small-q5_1.bin"]);
  assert.equal(await small.ready(), true);
});

test("이전 Small이 일반 파일이고 크기가 맞을 때만 기본 선택으로 복원한다", async t => {
  const small = await fixture(t);
  const dir = dirname(dirname(small.path));
  await mkdir(small.path, { recursive: true });
  assert.equal(new Dictation(dir).defaultModel, "balanced");
  await rm(small.path, { recursive: true });
  await writeFile(small.path, "");
  assert.equal(new Dictation(dir).defaultModel, "balanced");
  await writeFile(small.path, bytes);
  assert.equal(new Dictation(dir).defaultModel, "balanced");
  await truncate(small.path, DICTATION_MODELS.small.bytes);
  const service = new Dictation(dir);
  assert.equal(service.defaultModel, "small");
  t.mock.method(service, "status", async () => "missing");
  assert.deepEqual(await service.selection("small"), { model: "small", status: "missing" });
  assert.deepEqual(await service.selection(undefined), { model: "balanced", status: "missing" });
  assert.equal(service.defaultModel, "balanced");
});

test("등록되지 않은 모델은 다운로드·준비·인식 모두 거절한다", async () => {
  const service = new Dictation(tmpdir(), () => assert.fail("워커 실행"));
  const pcm = new Int16Array(DICTATION_HZ).fill(1000);
  for (const id of ["__proto__", "constructor", "../small", "", null, 1] as never[]) {
    assert.equal(isDictationModel(id), false);
    assert.equal(await service.status(id), "unsupported");
    assert.equal(await service.download("bad", () => assert.fail("다운로드 시작"), id), false);
    assert.equal(await service.initialize("bad", id), "failed");
    await service.prepare("bad", id);
    assert.deepEqual(await service.transcribe("bad", pcm.buffer, "ko", id), { error: "failed" });
  }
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
  const download = service.download("active", () => {}, "small");
  const shutdown = service.shutdown();
  assert.equal(cleaned, false);
  await shutdown;
  assert.equal(cleaned, true);
  assert.equal(await download, false);
  assert.equal(service.shutdown(), undefined);
});

function workerFixture(model = "dummy", useGpu = false, tiny?: "ko" | "en") {
  const messages: unknown[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: undefined, stderr: null, stdout: null,
    kills: 0,
    kill() { this.kills++; return true; },
    postMessage(message: unknown) { messages.push(message); },
  });
  const config = tiny ? { model, useGpu, tiny } : { model, useGpu };
  const data = { pcm: new ArrayBuffer(16), language: "ko" as const };
  const worker = startWorker(model, useGpu, child, tiny);
  const submit = () => worker.transcribe(data.pcm, data.language);
  return { child, config, data, messages, worker, submit };
}

test("워커 기동 전 취소하면 음성을 전달하지 않고 spawn 즉시 한 번만 종료한다", async () => {
  const { child, messages, worker, submit } = workerFixture();
  const result = submit();
  worker.cancel();
  assert.equal(await worker.ready, false);
  assert.deepEqual(await result, { error: "failed" });
  assert.equal(child.kills, 0);
  child.emit("spawn");
  child.emit("exit", 0);
  assert.equal(child.kills, 1);
  assert.deepEqual(messages, []);
});

test("워커 기동 후에만 음성을 전달하고 인식 완료·취소·비정상 종료를 구분한다", async () => {
  for (const outcome of ["message", "abort", "exit"]) {
    const { child, config, data, messages, worker, submit } = workerFixture();
    const result = submit();
    assert.deepEqual(messages, []);
    child.emit("spawn");
    assert.deepEqual(messages, [config]);
    child.emit("message", true);
    await Promise.resolve();
    assert.deepEqual(messages, [config, data]);
    if (outcome === "abort") worker.cancel();
    else if (outcome === "exit") child.emit("exit", 1);
    child.emit("message", "완료");
    assert.deepEqual(await result, outcome === "message" ? { text: "완료" } : { error: "failed" });
    assert.equal(child.kills, outcome === "exit" ? 0 : 1);
  }
});

test("녹음 도중 모델이 준비돼도 입력을 확정하기 전에는 음성을 넘기지 않는다", async () => {
  const { child, config, data, messages, submit } = workerFixture();
  child.emit("spawn");
  child.emit("message", true);
  assert.deepEqual(messages, [config]);
  const result = submit();
  await Promise.resolve();
  assert.deepEqual(messages, [config, data]);
  child.emit("message", "");
  assert.deepEqual(await result, { error: "silent" });
  assert.equal(child.kills, 1);
});

// 실제 워커와 같은 두 단계 통신을 사용한다. 모델 로딩과 인식 응답은 테스트가 각각 보낸다.
function serviceFixture(t: TestContext, gpu = true, autoReady = true) {
  t.mock.method(DictationModel.prototype, "ready", async () => true);
  const workers: ReturnType<typeof workerFixture>[] = [];
  const service = new Dictation(tmpdir(), (path, useGpu, model) => {
    const item = workerFixture(path, useGpu, tinyLanguage(model));
    workers.push(item);
    item.child.emit("spawn");
    if (autoReady) item.child.emit("message", true);
    return item.worker;
  }, gpu);
  t.after(() => { service.shutdown(); });
  const pcm = new Int16Array(DICTATION_HZ).fill(1000).buffer;
  const submit = (id: string, model: DictationModelId = "turbo") => service.transcribe(id, pcm, "en", model);
  const devices = () => workers.map(({ config }) => config.useGpu);
  return { service, workers, pcm, submit, devices };
}

test("TinyASR은 준비 전부터 조각 순서를 유지하고 확정·취소 이후 임시 결과를 버린다", async t => {
  const { service, workers, submit, pcm } = serviceFixture(t, true, false);
  const live: string[] = [];
  const first = new ArrayBuffer(DICTATION_CHUNK_BYTES), second = first.slice(0);
  new Int16Array(second)[0] = 123;
  const preparing = service.prepare("a", "tinyKo", text => live.push(text));
  service.chunk("wrong", first);
  service.chunk("a", new ArrayBuffer(2));
  service.chunk("a", first);
  await preparing;
  const { config, child, messages } = workers[0];
  assert.equal(config.useGpu, false);
  assert.equal(config.tiny, "ko");
  service.chunk("a", second);
  assert.deepEqual(messages, [config]);
  child.emit("message", true);
  await flush();
  assert.deepEqual(messages, [config, { chunk: first }, { chunk: second }]);
  child.emit("message", { partial: "음" });
  child.emit("message", { partial: "음성" });
  const pending = submit("a", "tinyKo");
  child.emit("message", { partial: "늦은" });
  await flush();
  assert.deepEqual(messages.at(-1), { pcm, language: "en" });
  child.emit("message", "음성 입력");
  assert.deepEqual(await pending, { text: "음성 입력" });

  await service.prepare("b", "tinyEn", text => live.push(text));
  const next = workers[1];
  assert.equal(next.config.tiny, "en");
  next.child.emit("message", true);
  service.chunk("b", first);
  await flush();
  service.cancel("b");
  next.child.emit("message", { partial: "late" });
  assert.deepEqual(live, ["음", "음성"]);
  assert.equal(next.child.kills, 1);
});

test("TinyASR 로딩 중 확정해도 대기 중인 조각이 전체 PCM보다 먼저 전달된다", async t => {
  const { service, workers, pcm, submit } = serviceFixture(t, false, false);
  await service.prepare("a", "tinyEn");
  const chunk = pcm.slice(0, DICTATION_CHUNK_BYTES);
  service.chunk("a", chunk);
  const pending = submit("a", "tinyEn");
  await flush();
  const { child, config, messages } = workers[0];
  assert.deepEqual(messages, [config]);
  child.emit("message", true);
  await flush();
  assert.deepEqual(messages, [config, { chunk }, { pcm, language: "en" }]);
  child.emit("message", "done");
  assert.deepEqual(await pending, { text: "done" });
});

test("TinyASR 스트리밍 워커가 종료되면 새 워커에 녹음 전체를 한 번만 보낸다", async t => {
  const { service, workers, pcm, submit } = serviceFixture(t);
  await service.prepare("a", "tinyEn");
  service.chunk("a", pcm.slice(0, DICTATION_CHUNK_BYTES));
  await flush();
  workers[0].child.emit("message", { partial: "early" });
  workers[0].child.emit("exit", 1);
  const pending = submit("a", "tinyEn");
  await flush();
  const { child, config, messages } = workers[1];
  assert.deepEqual(messages, [config, { pcm, language: "en" }]);
  child.emit("message", "complete");
  assert.deepEqual(await pending, { text: "complete" });
});

test("TinyASR은 완전 무음만 건너뛰고 작은 목소리의 확정은 내장 VAD에 맡긴다", async t => {
  const { service, workers } = serviceFixture(t);
  assert.deepEqual(await service.transcribe("s", new ArrayBuffer(32000), "ko", "tinyKo"), { error: "silent" });
  assert.equal(workers.length, 0);
  const quiet = new Int16Array(DICTATION_HZ).fill(100).buffer;
  const live: string[] = [];
  await service.prepare("q", "tinyKo", text => live.push(text));
  service.chunk("q", quiet.slice(0, DICTATION_CHUNK_BYTES));
  await flush();
  workers[0].child.emit("message", { partial: "작은" });
  const pending = service.transcribe("q", quiet, "ko", "tinyKo");
  await flush();
  workers[0].child.emit("message", "작은 소리");
  assert.deepEqual(live, ["작은"]);
  assert.deepEqual(await pending, { text: "작은 소리" });
});

test("Whisper 모듈이 없는 환경에서도 TinyASR은 사용할 수 있다", async t => {
  const { service } = serviceFixture(t);
  const arch = Object.getOwnPropertyDescriptor(process, "arch")!;
  try {
    Object.defineProperty(process, "arch", { value: "without-whisper" });
    assert.equal(await service.status("turbo"), "unsupported");
    assert.equal(await service.status("tinyKo"), "ready");
    assert.equal(await service.status("tinyEn"), "ready");
  } finally {
    Object.defineProperty(process, "arch", arch);
  }
});

test("Whisper에는 녹음 중 조각을 보내지 않는다", async t => {
  const { service, workers } = serviceFixture(t);
  await service.prepare("a", "balanced");
  service.chunk("a", new ArrayBuffer(DICTATION_CHUNK_BYTES));
  await flush();
  assert.deepEqual(workers[0].messages, [workers[0].config]);
});

test("화자 확인 요청이 진행 중인 받아쓰기를 취소하지 않는다", async t => {
  const { service, workers, submit } = serviceFixture(t);
  await service.prepare("record", "turbo");
  const pending = submit("record");
  assert.equal(await service.speakerSetup("setup", false), false);
  assert.equal(await service.speakerCheck("speaker", new Float32Array(DICTATION_HZ).fill(0.1).buffer, []), "failed");
  assert.equal(workers[0].child.kills, 0);
  workers[0].child.emit("message", "완료");
  assert.deepEqual(await pending, { text: "완료" });
});

test("다운로드가 끝나면 기존 파일도 100%를 알리고, 별도 초기화 때까지 워커를 시작하지 않는다", async t => {
  const { service, workers } = serviceFixture(t);
  let transferred!: AbortSignal;
  t.mock.method(DictationModel.prototype, "download", async (signal: AbortSignal) => { transferred = signal; });
  const limit = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 15 * 60_000);
    return limit.signal;
  });
  const events: number[] = [];
  assert.equal(await service.download("install", p => events.push(p), "balanced"), true);
  assert.deepEqual(events, [100]);
  assert.equal(workers.length, 0);
  const setup = service.initialize("install", "balanced");
  limit.abort();
  assert.equal(transferred.aborted, true);
  assert.equal(await setup, "ready");
  assert.deepEqual(workers[0].messages, [workers[0].config]);
  assert.equal(workers[0].child.kills, 1);
});

test("초기화 시 파일이 없어졌다면 워커를 띄우거나 자동으로 내려받지 않는다", async t => {
  const model = await fixture(t);
  const service = new Dictation(dirname(dirname(model.path)), () => assert.fail("워커 실행"));
  t.mock.method(DictationModel.prototype, "download", () => assert.fail("자동 다운로드"));
  assert.equal(await service.initialize("gone", "turbo"), "missing");
});

test("초기화가 두 장치에서 모두 실패하면 준비 완료를 반환하지 않고 다운로드 없이 재시도한다", async t => {
  const { service, workers, devices } = serviceFixture(t, true, false);
  t.mock.method(DictationModel.prototype, "download", () => assert.fail("재다운로드"));
  const pending = service.initialize("setup", "balanced");
  await flush();
  workers[0].child.emit("message", null);
  await flush();
  workers[1].child.emit("exit", 1);
  assert.equal(await pending, "failed");
  const retry = service.initialize("retry", "balanced");
  await flush();
  workers[2].child.emit("message", true);
  assert.equal(await retry, "ready");
  assert.deepEqual(devices(), [true, false, true]);
  assert.ok(workers.every(w => w.messages.length === 1));
});

test("초기화 중 사용자 취소는 CPU 재시도 없이 종료하고 다음 모델 준비를 막지 않는다", async t => {
  const { service, workers, devices } = serviceFixture(t, true, false);
  const first = service.initialize("setup", "turbo");
  await flush();
  service.cancel("setup");
  const next = service.initialize("other", "small");
  assert.equal(await first, "failed");
  await flush();
  workers[1].child.emit("message", true);
  assert.equal(await next, "ready");
  assert.deepEqual(devices(), [true, true]);
  assert.equal(workers[0].child.kills, 1);
});

test("초기화가 CPU에서만 성공하면 해당 모델만 CPU로 녹음을 준비한다", async t => {
  const { service, workers, devices } = serviceFixture(t, true, false);
  const setup = service.initialize("setup", "balanced");
  await flush();
  workers[0].child.emit("exit", 1);
  await flush();
  workers[1].child.emit("message", true);
  assert.equal(await setup, "ready");
  await service.prepare("a", "balanced");
  service.cancel("a");
  await service.prepare("b", "turbo");
  assert.deepEqual(devices(), [true, false, false, true]);
});

test("준비 중 취소·무음·모델 불일치·종료 시 해당 작업의 워커만 정리한다", async t => {
  const { service, workers, submit } = serviceFixture(t);
  const pending = service.prepare("pending", "turbo");
  service.cancel("pending");
  await pending;
  assert.equal(workers.length, 0);
  await service.prepare("a", "turbo");
  service.cancel("b");
  assert.equal(workers[0].child.kills, 0);
  assert.deepEqual(await service.transcribe("a", new ArrayBuffer(32000), "ko", "turbo"), { error: "silent" });
  assert.equal(workers[0].child.kills, 1);
  await service.prepare("b", "turbo");
  assert.deepEqual(await submit("other"), { error: "failed" });
  assert.equal(workers[1].child.kills, 0);
  assert.deepEqual(await submit("b", "small"), { error: "failed" });
  await service.prepare("last", "small");
  service.shutdown();
  assert.deepEqual(workers.map(w => w.child.kills), [1, 1, 1]);
  assert.ok(workers.every(w => w.messages.length === 1));
});

for (const gpu of [true, false]) {
  test(`녹음 중 대기하던 ${gpu ? "GPU" : "CPU"} 워커가 종료되면 같은 장치로 새로 시작한다`, async t => {
    const { service, workers, pcm, submit, devices } = serviceFixture(t, gpu);
    await service.prepare("a", "turbo");
    workers[0].child.emit("exit", 1);
    const result = submit("a");
    await flush();
    assert.deepEqual(devices(), [gpu, gpu]);
    assert.deepEqual(workers[1].messages[1], { pcm, language: "en" });
    workers[1].child.emit("message", "saved");
    assert.deepEqual(await result, { text: "saved" });
    await service.prepare("b", "turbo");
    assert.equal(workers[2].config.useGpu, gpu);
  });
}

test("CPU 전용에서 녹음 중 사전 로딩이 실패해도 완료 시 한 번 다시 시도한다", async t => {
  const { service, workers, submit, devices } = serviceFixture(t, false, false);
  await service.prepare("a", "turbo");
  workers[0].child.emit("message", null);
  const result = submit("a");
  await flush();
  workers[1].child.emit("message", true);
  await flush();
  workers[1].child.emit("message", "ok");
  assert.deepEqual(await result, { text: "ok" });
  assert.deepEqual(devices(), [false, false]);
});

for (const stage of ["loading", "sent"]) {
  test(`GPU ${stage === "loading" ? "초기화" : "인식"} 시간 초과 후 같은 음성으로 CPU에 새 제한 시간을 준다`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { service, workers, pcm, submit, devices } = serviceFixture(t, true, false);
    await service.prepare("a", "turbo");
    if (stage === "sent") workers[0].child.emit("message", true);
    const result = submit("a");
    await flush();
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(workers[0].child.kills, 1);
    assert.deepEqual(devices(), [true, false]);
    workers[1].child.emit("message", true);
    await flush();
    assert.deepEqual(workers[1].messages[1], { pcm, language: "en" });
    t.mock.timers.tick(119_999);
    assert.equal(workers[1].child.kills, 0);
    workers[1].child.emit("message", "recovered");
    assert.deepEqual(await result, { text: "recovered" });
  });
}

for (const response of ["hello", ""]) {
  test(`GPU 오류를 CPU에서 ${response ? "문장" : "무음"}으로 처리하면 그 모델만 CPU를 유지한다`, async t => {
    const { service, workers, pcm, submit, devices } = serviceFixture(t);
    await service.prepare("a", "turbo");
    const result = submit("a");
    await flush();
    workers[0].child.emit("message", null);
    await flush();
    assert.match(workers[1].config.model, /ggml-large-v3-turbo-q5_0\.bin$/);
    assert.deepEqual(workers[1].messages[1], { pcm, language: "en" });
    workers[1].child.emit("message", response);
    assert.deepEqual(await result, response ? { text: response } : { error: "silent" });
    await service.prepare("b", "turbo");
    service.cancel("b");
    await service.prepare("c", "balanced");
    assert.deepEqual(devices(), [true, false, false, true]);
  });
}

test("GPU와 CPU에서 모두 실패하면 다음 요청은 다시 GPU로 시작한다", async t => {
  const { service, workers, submit, devices } = serviceFixture(t);
  const pending = submit("first");
  await flush();
  workers[0].child.emit("message", null);
  await flush();
  workers[1].child.emit("exit", 1);
  assert.deepEqual(await pending, { error: "failed" });
  await service.prepare("second", "turbo");
  assert.deepEqual(devices(), [true, false, true]);
});

test("CPU 재시도 중 취소하면 늦은 인식 결과를 무시하고 다음 요청에 GPU를 유지한다", async t => {
  const { service, workers, submit, devices } = serviceFixture(t);
  const pending = submit("job");
  await flush();
  workers[0].child.emit("message", null);
  await flush();
  assert.deepEqual(devices(), [true, false]);
  service.cancel("job");
  workers[1].child.emit("message", "late");
  assert.deepEqual(await pending, { error: "failed" });
  assert.equal(workers[1].child.kills, 1);
  await service.prepare("next", "turbo");
  assert.deepEqual(devices(), [true, false, true]);
});

test("CPU 인식 제한 시간이 지나면 워커를 종료하고 같은 작업을 반복하지 않는다", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, workers, submit, devices } = serviceFixture(t, false);
  await service.prepare("first", "turbo");
  const pending = submit("first");
  await flush();
  t.mock.timers.tick(120_000);
  assert.deepEqual(await pending, { error: "failed" });
  assert.deepEqual(devices(), [false]);
  assert.equal(workers[0].child.kills, 1);
  await service.prepare("next", "turbo");
  assert.equal(workers.length, 2);
});

test("사용자 취소와 실제 무음은 GPU 실패로 처리하지 않는다", async t => {
  const { service, workers, submit, devices } = serviceFixture(t);
  const pending = submit("first");
  await flush();
  service.cancel("first");
  assert.deepEqual(await pending, { error: "failed" });
  const second = submit("second");
  await flush();
  workers[1].child.emit("message", "");
  assert.deepEqual(await second, { error: "silent" });
  assert.deepEqual(devices(), [true, true]);
});

test("음성 입력 크기, 언어, 무음과 단발성 소리를 네이티브 모듈 실행 전에 검사한다", async t => {
  const model = await fixture(t);
  const service = new Dictation(dirname(dirname(model.path)));
  const samples = new Int16Array(DICTATION_HZ);
  assert.deepEqual(await service.transcribe("a", new ArrayBuffer(3), "ko", "small"), { error: "failed" });
  assert.deepEqual(await service.transcribe("a", new ArrayBuffer(DICTATION_MAX_BYTES + 2), "ko", "small"), { error: "failed" });
  assert.deepEqual(await service.transcribe("a", samples.buffer, "wrong" as never, "small"), { error: "failed" });
  assert.deepEqual(await service.transcribe("a", samples.buffer, "ko", "small"), { error: "silent" });
  samples[0] = 32000;
  assert.deepEqual(await service.transcribe("a", samples.buffer, "en", "small"), { error: "silent" });
  samples.fill(1000);
  assert.deepEqual(await service.transcribe("a", samples.buffer, "auto", "small"), { error: "model" });
});

test("자기 작업만 취소하고 이전 작업이 늦게 종료되어도 새 작업을 유지한다", async t => {
  const service = new Dictation(tmpdir());
  t.mock.method(DictationModel.prototype, "download", (signal: AbortSignal) => new Promise<void>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const start = (id: string) => service.download(id, () => {}, "small");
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
