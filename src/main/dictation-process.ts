import { join } from "node:path";
import { utilityProcess } from "electron";
import type { DictationLanguage, DictationResult } from "@shared/dictation";

const INIT_TIMEOUT = 30_000;
const GPU_TIMEOUT = 30_000;
const CPU_TIMEOUT = 120_000;

function forkWorker() {
  return utilityProcess.fork(join(import.meta.dirname, "dictation-worker.js"), [], {
    serviceName: "Sudal Dictation", stdio: "ignore",
  });
}

// 워커 하나가 모델 하나와 녹음 한 건만 처리한다. TinyASR만 녹음 중에 음성을 받는다.
export function startWorker(model: string, useGpu: boolean, child = forkWorker(), tiny?: "ko" | "en") {
  let partial: ((text: string) => void) | undefined;
  let started = false;
  let settled = false;
  let stage: "loading" | "idle" | "sent" = "loading";
  let markReady!: (ok: boolean) => void;
  const ready = new Promise<boolean>(resolve => { markReady = resolve; });
  let resolve!: (result: DictationResult) => void;
  const result = new Promise<DictationResult>(done => { resolve = done; });
  const finish = (value: DictationResult, exited = false) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    markReady(false);
    resolve(value);
    if (started && !exited) child.kill();
  };
  const cancel = () => finish({ error: "failed" });
  // 시간 초과는 이 프로세스만 종료한다. 사용자 취소와 달리 다음 시도까지 막지 않는다.
  let timer = setTimeout(cancel, INIT_TIMEOUT).unref();
  child.once("exit", () => finish({ error: "failed" }, true));
  child.once("error", cancel);
  child.once("message", value => {
    if (value !== true || settled) return cancel();
    clearTimeout(timer);
    stage = "idle";
    markReady(true);
    child.on("message", text => {
      if (settled) return;
      if (tiny && typeof text?.partial === "string") {
        if (stage === "idle") partial?.(text.partial);
        return;
      }
      if (typeof text !== "string") return cancel();
      finish(text ? { text } : { error: "silent" });
    });
  });
  child.once("spawn", () => {
    started = true;
    // spawn 전에는 kill()이 실패한다. 이미 취소됐다면 모델도 로드하지 않는다.
    if (settled) return child.kill();
    try {
      child.postMessage(tiny ? { model, useGpu, tiny } : { model, useGpu });
    } catch {
      cancel();
    }
  });
  return {
    cancel,
    ready,
    get stage() { return stage; },
    push(chunk: ArrayBuffer, listener: (text: string) => void) {
      if (!tiny || settled) return;
      partial = listener;
      // ready를 기다리는 동안 들어온 조각들도 마지막 transcribe보다 먼저 전달한다.
      void ready.then(ok => {
        if (!ok || settled || stage !== "idle") return;
        try {
          child.postMessage({ chunk });
        } catch {
          cancel();
        }
      });
    },
    async transcribe(pcm: ArrayBuffer, language: DictationLanguage) {
      if (await ready && !settled) {
        timer = setTimeout(cancel, useGpu ? GPU_TIMEOUT : CPU_TIMEOUT).unref();
        try {
          child.postMessage({ pcm, language });
          stage = "sent";
        } catch {
          cancel();
        }
      }
      return result;
    },
  };
}

export type DictationWorker = ReturnType<typeof startWorker>;
