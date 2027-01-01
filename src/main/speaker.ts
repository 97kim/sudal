import { safeStorage, utilityProcess } from "electron";
import { join } from "node:path";
import { DICTATION_HZ, SPEAKER_SAMPLES, WAKE_HISTORY_SAMPLES, type SpeakerResult } from "@shared/dictation";

const PREFIX = "sudal/campplus/v1:";
const DIM = 192;
const MIN_SIMILARITY = 0.55;

export function validSpeakerRequest(pcm: ArrayBuffer, samples: string[]) {
  if (!(pcm instanceof ArrayBuffer) || pcm.byteLength % 4 || pcm.byteLength < DICTATION_HZ * 4 * 0.4 ||
      pcm.byteLength > WAKE_HISTORY_SAMPLES * 4 || !Array.isArray(samples) || samples.length > SPEAKER_SAMPLES ||
      !samples.every(s => typeof s === "string" && s.length > 0 && s.length <= 2048)) return false;
  let energy = 0;
  for (const v of new Float32Array(pcm)) {
    if (!Number.isFinite(v) || Math.abs(v) > 2) return false;
    energy += v * v;
  }
  return energy > 0.01;
}

export function extract(model: string, pcm: ArrayBuffer, signal: AbortSignal,
  fork = utilityProcess.fork, timeoutMs = 10_000): Promise<number[] | null | "timeout"> {
  signal.throwIfAborted();
  const child = fork(join(import.meta.dirname, "speaker-worker.js"), [], {
    serviceName: "Sudal Speaker", stdio: "ignore",
  });
  return new Promise((resolve, reject) => {
    let started = false;
    let done = false;
    const finish = (vector?: number[] | null | "timeout") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (started) child.kill();
      if (vector !== undefined) resolve(vector);
      else reject(new Error("Speaker check failed"));
    };
    const cancel = () => finish();
    const timer = setTimeout(() => finish("timeout"), timeoutMs).unref();
    signal.addEventListener("abort", cancel, { once: true });
    child.once("exit", () => { started = false; cancel(); });
    child.once("error", cancel);
    child.once("message", value => {
      if (value === null || Array.isArray(value)) finish(value);
      else cancel();
    });
    child.once("spawn", () => {
      if (done) return child.kill();
      started = true;
      try { child.postMessage({ model, pcm }); } catch { cancel(); }
    });
  });
}

function unit(vector: number[]) {
  if (vector.length !== DIM) throw new Error("Invalid speaker dimensions");
  const length = Math.hypot(...vector);
  if (!Number.isFinite(length) || !length) throw new Error("Invalid speaker features");
  return vector.map(v => v / length);
}

// 등록 중에는 먼저 받은 모든 발음과 비교하고, 대기 중에는 세 발음 중 둘 이상의 일치를 요구한다.
export function checkVector(vector: number[], samples: string[], storage: Pick<typeof safeStorage, "encryptString" | "decryptString"> = safeStorage): SpeakerResult {
  const candidate = unit(vector);
  const scores = samples.map(sample => {
    const value = storage.decryptString(Buffer.from(sample, "base64"));
    if (!value.startsWith(PREFIX)) throw new Error("Invalid speaker profile");
    const data = Buffer.from(value.slice(PREFIX.length), "base64");
    if (data.length !== DIM * 4) throw new Error("Invalid speaker profile size");
    const ref = unit(Array.from(new Float32Array(Uint8Array.from(data).buffer)));
    return ref.reduce((sum, v, i) => sum + v * candidate[i], 0);
  });
  if (samples.length === SPEAKER_SAMPLES) return scores.filter(s => s >= MIN_SIMILARITY).length >= 2 ? "match" : "mismatch";
  if (scores.some(s => s < MIN_SIMILARITY)) return "mismatch";
  const value = PREFIX + Buffer.from(Float32Array.from(candidate).buffer).toString("base64");
  return { sample: storage.encryptString(value).toString("base64") };
}

export async function verifySpeaker(model: string, pcm: ArrayBuffer, samples: string[], signal: AbortSignal) {
  const vector = await extract(model, pcm, signal);
  signal.throwIfAborted();
  if (vector === "timeout") return "timeout" as const;
  return vector ? checkVector(vector, samples) : "retry" as const;
}
