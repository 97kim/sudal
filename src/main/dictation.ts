import { createRequire } from "node:module";
import { release } from "node:os";
import { join } from "node:path";
import { utilityProcess } from "electron";
import { DICTATION_HZ, DICTATION_MAX_BYTES, type DictationLanguage, type DictationResult, type DictationStatus } from "@shared/dictation";
import { DictationModel } from "./dictation-model";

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

export function transcribeInWorker(
  child: Electron.UtilityProcess,
  data: { model: string; pcm: ArrayBuffer; language: DictationLanguage },
  signal: AbortSignal,
): Promise<DictationResult> {
  return new Promise(resolve => {
    let started = false;
    let settled = false;
    const finish = (result: DictationResult, exited = false) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", fail);
      resolve(result);
      if (started && !exited) child.kill();
    };
    const fail = () => finish({ error: "failed" });
    signal.addEventListener("abort", fail, { once: true });
    child.once("exit", () => finish({ error: "failed" }, true));
    child.once("error", fail);
    child.once("message", value => {
      if (typeof value !== "string") return fail();
      finish(value ? { text: value } : { error: "silent" });
    });
    // spawn 전 kill()은 실패한다. 취소된 워커는 기동 직후 음성을 넘기지 않고 종료한다.
    child.once("spawn", () => {
      started = true;
      if (settled) {
        child.kill();
        return;
      }
      try {
        child.postMessage(data);
      } catch {
        fail();
      }
    });
    if (signal.aborted) fail();
  });
}

export class Dictation {
  private current?: { id: string; abort: AbortController };
  private readonly model: DictationModel;
  private readonly downloads = new Set<Promise<boolean>>();

  constructor(dataDir: string) {
    this.model = new DictationModel(dataDir);
  }

  cleanupInterruptedDownloads() {
    return this.model.cleanupInterruptedDownloads();
  }

  shutdown() {
    this.cancel();
    if (this.downloads.size) return Promise.allSettled(this.downloads);
  }

  async status(): Promise<DictationStatus> {
    // arm64 프리빌드의 LC_BUILD_VERSION 최소 버전은 macOS 15 (Darwin 24)이다.
    if (process.platform === "darwin" && parseInt(release(), 10) < 24) return "unsupported";
    try {
      createRequire(import.meta.url).resolve(`@fugood/node-whisper-${process.platform}-${process.arch}`);
    } catch {
      return "unsupported";
    }
    return await this.model.ready() ? "ready" : "missing";
  }

  cancel(id?: string) {
    if (this.current && (id === undefined || this.current.id === id)) {
      this.current.abort.abort();
      this.current = undefined;
    }
  }

  private async run<T>(id: string, timeoutMs: number, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.current || !id || typeof id !== "string" || id.length > 64) throw new Error("Invalid dictation request");
    const abort = new AbortController();
    this.current = { id, abort };
    try {
      return await task(AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]));
    } finally {
      if (this.current?.abort === abort) this.current = undefined;
    }
  }

  download(id: string, progress: (percent: number) => void): Promise<boolean> {
    const pending = this.run(id, 15 * 60_000, signal => this.model.download(signal, progress)).then(() => true, () => false);
    this.downloads.add(pending);
    return pending.finally(() => this.downloads.delete(pending));
  }

  async transcribe(id: string, pcm: ArrayBuffer, language: DictationLanguage): Promise<DictationResult> {
    if (!(pcm instanceof ArrayBuffer) || pcm.byteLength > DICTATION_MAX_BYTES || pcm.byteLength % 2 ||
      (language !== "ko" && language !== "en" && language !== "auto")) return { error: "failed" };
    if (!hasSpeech(new Int16Array(pcm))) return { error: "silent" };
    try {
      return await this.run<DictationResult>(id, 120_000, async signal => {
        if (!await this.model.ready()) return { error: "model" };
        signal.throwIfAborted();
        const child = utilityProcess.fork(join(import.meta.dirname, "dictation-worker.js"), [], {
          serviceName: "Sudal Dictation", stdio: "ignore",
        });
        return transcribeInWorker(child, { model: this.model.path, pcm, language }, signal);
      });
    } catch {
      return { error: "failed" };
    }
  }
}
