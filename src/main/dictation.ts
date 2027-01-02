import { speakerBinding } from "./speaker-binding";
import { createRequire } from "node:module";
import { safeStorage } from "electron";
import { validSpeakerRequest, verifySpeaker } from "./speaker";
import { release } from "node:os";
import {
  DICTATION_CHUNK_BYTES, DICTATION_HZ, DICTATION_MAX_BYTES, DICTATION_SECONDS, isDictationModel, tinyLanguage,
  type DictationInitResult, type DictationLanguage, type DictationModelId, type DictationResult, type DictationStatus, type SpeakerResult,
} from "@shared/dictation";
import { DictationModel } from "./dictation-model";
import { startWorker, type DictationWorker } from "./dictation-process";

// 무음이나 클릭 한 번을 문장으로 인식하지 않게, 음량이 있는 구간이 100ms 이상인지 먼저 본다.
function hasSpeech(pcm: Int16Array): boolean {
  const frame = DICTATION_HZ / 50;
  let active = 0;
  for (let offset = 0; offset + frame <= pcm.length; offset += frame) {
    let energy = 0;
    for (let i = offset; i < offset + frame; i++) energy += pcm[i] * pcm[i];
    if (energy > frame * 160 ** 2 && ++active >= 5) return true;
  }
  return false;
}

interface Preparation {
  id: string;
  model: DictationModelId;
  timer: NodeJS.Timeout;
  worker?: DictationWorker;
  chunks: ArrayBuffer[];
  bytes: number;
  partial: (text: string) => void;
}

function validId(id: string) {
  return typeof id === "string" && id.length > 0 && id.length <= 64;
}

export class Dictation {
  private current?: { id: string; abort: AbortController };
  private prepared?: Preparation;
  private readonly models: Record<DictationModelId, DictationModel>;
  private readonly speaker: DictationModel;
  private legacySmall: boolean;
  private readonly cpuOnly = new Set<DictationModelId>();
  private readonly needsSetup = new Set<DictationModelId>();
  private readonly downloads = new Set<Promise<boolean>>();

  constructor(
    dataDir: string,
    private readonly spawn = (path: string, gpu: boolean, model: DictationModelId) =>
      startWorker(path, gpu, undefined, tinyLanguage(model)),
    private readonly useGpu = process.platform === "darwin" && process.arch === "arm64",
  ) {
    this.speaker = new DictationModel(dataDir, "speaker");
    this.models = {
      small: new DictationModel(dataDir, "small"),
      balanced: new DictationModel(dataDir, "balanced"),
      turbo: new DictationModel(dataDir, "turbo"),
      tinyKo: new DictationModel(dataDir, "tinyKo"),
      tinyEn: new DictationModel(dataDir, "tinyEn"),
    };
    // 시작할 때 190MB를 읽지 않고 파일 종류와 크기만 확인한다. 첫 사용 때 해시도 검증한다.
    this.legacySmall = this.models.small.hasExpectedSize();
  }

  get defaultModel(): DictationModelId {
    return this.legacySmall ? "small" : "balanced";
  }

  cleanupInterruptedDownloads() {
    return Promise.all([...Object.values(this.models), this.speaker].map(model => model.cleanupInterruptedDownloads()));
  }

  shutdown() {
    this.cancel();
    if (this.downloads.size) return Promise.allSettled(this.downloads);
  }

  async selection(saved: unknown) {
    const model = isDictationModel(saved) ? saved : this.defaultModel;
    const status = await this.status(model);
    // 명시적으로 선택한 모델은 그대로 둔다. 자동으로 고른 기존 모델이 손상된 경우만 기본값을 바꾼다.
    if (!isDictationModel(saved) && model === "small" && status === "missing") {
      this.legacySmall = false;
      return { model: this.defaultModel, status: await this.status(this.defaultModel) };
    }
    return { model, status };
  }

  async status(model: DictationModelId): Promise<DictationStatus> {
    if (!isDictationModel(model)) return "unsupported";
    if (!tinyLanguage(model)) {
      // arm64 프리빌드의 LC_BUILD_VERSION 최소 버전은 macOS 15 (Darwin 24)이다.
      if (process.platform === "darwin" && parseInt(release(), 10) < 24) return "unsupported";
      try {
        createRequire(import.meta.url).resolve(`@fugood/node-whisper-${process.platform}-${process.arch}`);
      } catch {
        return "unsupported";
      }
    }
    if (!await this.models[model].ready()) return "missing";
    return this.needsSetup.has(model) ? "needsSetup" : "ready";
  }

  private gpuFor(model: DictationModelId) {
    return !tinyLanguage(model) && this.useGpu && !this.cpuOnly.has(model);
  }

  async prepare(id: string, model: DictationModelId, onPartial?: (text: string) => void) {
    if (!validId(id) || !isDictationModel(model) || this.current || this.prepared) return;
    const pending: Preparation = {
      id, model, chunks: [], bytes: 0,
      partial: text => { if (this.prepared === pending) onPartial?.(text); },
      timer: setTimeout(() => this.takePrepared(id)?.worker?.cancel(), (DICTATION_SECONDS + 15) * 1000).unref(),
    };
    this.prepared = pending;
    try {
      const selected = this.models[model];
      if (await selected.ready() && this.prepared === pending) {
        pending.worker = this.spawn(selected.path, this.gpuFor(model), model);
        for (const chunk of pending.chunks) pending.worker.push(chunk, pending.partial);
        pending.chunks.length = 0;
        return;
      }
    } catch {
      // 준비 전에 실패하면 녹음이 끝났을 때 새 워커로 처리한다.
    }
    if (this.prepared === pending) this.takePrepared(id);
  }

  chunk(id: string, pcm: ArrayBuffer) {
    const pending = this.prepared;
    if (!pending || pending.id !== id || !tinyLanguage(pending.model) ||
        !(pcm instanceof ArrayBuffer) || pcm.byteLength !== DICTATION_CHUNK_BYTES ||
        pending.bytes + pcm.byteLength > DICTATION_MAX_BYTES) return;
    pending.bytes += pcm.byteLength;
    if (pending.worker) pending.worker.push(pcm, pending.partial);
    else pending.chunks.push(pcm);
  }

  private takePrepared(id?: string) {
    const pending = this.prepared;
    if (!pending || (id !== undefined && pending.id !== id)) return;
    this.prepared = undefined;
    clearTimeout(pending.timer);
    return pending;
  }

  cancel(id?: string) {
    this.takePrepared(id)?.worker?.cancel();
    if (this.current && (id === undefined || this.current.id === id)) {
      this.current.abort.abort();
      this.current = undefined;
    }
  }

  private async run<T>(id: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.current || this.prepared || !validId(id)) throw new Error("Invalid dictation request");
    const abort = new AbortController();
    this.current = { id, abort };
    try {
      return await task(abort.signal);
    } finally {
      if (this.current?.abort === abort) this.current = undefined;
    }
  }

  // undefined는 워커 실패만 뜻한다. 정상적으로 무음을 인식했다면 다른 장치로 반복하지 않는다.
  private async withWorker<T>(
    model: DictationModelId, signal: AbortSignal, task: (worker: DictationWorker) => Promise<T | undefined>,
    prepared?: DictationWorker,
  ): Promise<T | undefined> {
    const attempt = async (gpu: boolean, worker?: DictationWorker) => {
      signal.throwIfAborted();
      try {
        worker ??= this.spawn(this.models[model].path, gpu, model);
        signal.addEventListener("abort", worker.cancel, { once: true });
        return await task(worker);
      } catch {
        return undefined;
      } finally {
        if (worker) {
          signal.removeEventListener("abort", worker.cancel);
          worker.cancel();
        }
      }
    };

    const gpu = this.gpuFor(model);
    let result = await attempt(gpu, prepared);
    // 녹음 중 대기하던 워커가 종료된 것은 GPU 연산 실패가 아니다. 같은 장치로 한 번 다시 띄운다.
    if (result === undefined && prepared && (prepared.stage === "idle" || (!gpu && prepared.stage === "loading"))) {
      result = await attempt(gpu);
    }
    if (gpu && result === undefined) {
      result = await attempt(false);
      if (!signal.aborted && result !== undefined) this.cpuOnly.add(model);
    }
    signal.throwIfAborted();
    return result;
  }

  speakerSetup(id: string, download: boolean): Promise<boolean> {
    const pending = this.run(id, async signal => {
      if (!safeStorage.isEncryptionAvailable()) return false;
      createRequire(import.meta.url).resolve(speakerBinding());
      // 모델은 등록을 요청한 경우에만 받는다. 대기 중에는 네트워크를 사용하지 않는다.
      if (download) await this.speaker.download(AbortSignal.any([signal, AbortSignal.timeout(120_000)]), () => {});
      return await this.speaker.ready() && !signal.aborted;
    }).catch(() => false);
    this.downloads.add(pending);
    return pending.finally(() => this.downloads.delete(pending));
  }

  async speakerCheck(id: string, pcm: ArrayBuffer, samples: string[]): Promise<SpeakerResult> {
    if (!validSpeakerRequest(pcm, samples)) return "retry";
    try {
      return await this.run<SpeakerResult>(id, async signal => {
        if (!await this.speaker.ready() || !safeStorage.isEncryptionAvailable()) return "failed";
        return verifySpeaker(this.speaker.path, pcm, samples, signal);
      });
    } catch {
      return "failed";
    }
  }

  download(id: string, progress: (percent: number) => void, model: DictationModelId): Promise<boolean> {
    if (!isDictationModel(model)) return Promise.resolve(false);
    const pending = this.run(id, async signal => {
      const transfer = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]);
      await this.models[model].download(transfer, percent => { if (percent < 100) progress(percent); });
      this.needsSetup.add(model);
      signal.throwIfAborted();
      progress(100);
    }).then(() => true, () => false);
    this.downloads.add(pending);
    return pending.finally(() => this.downloads.delete(pending));
  }

  // 다운로드 제한과 별도로, 실제 모델을 열 수 있는지 확인한다. 이 단계는 녹음이나 재다운로드 없이 재시도한다.
  async initialize(id: string, model: DictationModelId): Promise<DictationInitResult> {
    if (!isDictationModel(model)) return "failed";
    try {
      return await this.run<DictationInitResult>(id, async signal => {
        this.needsSetup.add(model);
        if (!await this.models[model].ready()) return "missing";
        const ok = await this.withWorker(model, signal, async worker => await worker.ready || undefined);
        if (!ok || signal.aborted) return "failed";
        this.needsSetup.delete(model);
        return "ready";
      });
    } catch {
      return "failed";
    }
  }

  async transcribe(id: string, pcm: ArrayBuffer, language: DictationLanguage, model: DictationModelId): Promise<DictationResult> {
    if (!validId(id)) return { error: "failed" };
    const prepared = this.takePrepared(id);
    try {
      if (!isDictationModel(model) || (prepared && prepared.model !== model) ||
          !(pcm instanceof ArrayBuffer) || pcm.byteLength > DICTATION_MAX_BYTES || pcm.byteLength % 2 ||
          (language !== "ko" && language !== "en" && language !== "auto")) return { error: "failed" };
      // TinyASR은 내장 VAD가 작은 목소리도 판별한다. 빈 녹음과 완전한 무음만 미리 거른다.
      const samples = new Int16Array(pcm);
      const audible = tinyLanguage(model) ? samples.some(sample => sample !== 0) : hasSpeech(samples);
      if (!audible) return { error: "silent" };
      return await this.run<DictationResult>(id, async signal => {
        if (!await this.models[model].ready()) return { error: "model" };
        const result = await this.withWorker(model, signal, async worker => {
          const value = await worker.transcribe(pcm, language);
          return "error" in value && value.error === "failed" ? undefined : value;
        }, prepared?.worker);
        return result ?? { error: "failed" };
      });
    } catch {
      return { error: "failed" };
    } finally {
      prepared?.worker?.cancel();
    }
  }
}
