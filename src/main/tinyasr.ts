import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { DICTATION_CHUNK_BYTES } from "@shared/dictation";

type Word = { text: string; join?: boolean };
type Event =
  | { type: "commit" | "replace"; words: Word[] }
  | { type: "partial"; open: Word[]; tail: Word[] }
  | { type: "eou" };

function append(text: string, words: Word[]) {
  for (const word of words) text += (text && !word.join ? " " : "") + word.text;
  return text;
}

export class TinyTranscript {
  private committed = "";
  private preview = "";

  update(events: Event[]) {
    for (const event of events) {
      if (event.type === "eou") {
        this.preview = this.committed;
      } else if (event.type === "partial") {
        this.preview = append(append(this.committed, event.open), event.tail);
      } else {
        this.committed = append(event.type === "replace" ? "" : this.committed, event.words);
        this.preview = this.committed;
      }
    }
    return this.preview;
  }

  finish(events: Event[]) {
    this.update(events);
    return this.committed.trim();
  }
}

// 고정한 TinyASR C API v10. 모델과 세션은 녹음 한 건만 처리하는 utility process에 격리한다.
interface TinyExports {
  memory: { buffer: ArrayBuffer };
  tinyasr_version(): number;
  tinyasr_alloc(bytes: number): number;
  tinyasr_dealloc(ptr: number, bytes: number): void;
  tinyasr_clock(): number;
  tinyasr_load(model: number, size: number, vad: number, vadSize: number, err: number, len: number): number;
  tinyasr_session_new(model: number, lang: number, clock: number, beam: number, flags: number, err: number, len: number): number;
  tinyasr_session_push(session: number, ptr: number, count: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
  tinyasr_free(model: number): void;
}

// main의 TS 환경에는 DOM 전역 타입이 없다.
declare const WebAssembly: {
  Module: new (source: Uint8Array) => unknown;
  Instance: new (module: unknown, imports: { env: { now(): number } }) => { exports: TinyExports };
};

export function openTinyAsr(wasm: string, vad: string, path: string, language: "ko" | "en") {
  const module = new WebAssembly.Module(readFileSync(wasm));
  const instance = new WebAssembly.Instance(module, { env: { now: () => performance.now() / 1000 } });
  const x = instance.exports;
  if (x.tinyasr_version() !== 10) throw new Error("Unsupported TinyASR ABI");

  // WASM 메모리가 늘어나면 이전 뷰가 무효가 된다. 호출마다 현재 버퍼를 사용한다.
  function put(data: Uint8Array) {
    const ptr = x.tinyasr_alloc(data.length);
    new Uint8Array(x.memory.buffer, ptr, data.length).set(data);
    return ptr;
  }
  const weights = gunzipSync(readFileSync(path), { maxOutputLength: 48 * 1024 * 1024 });
  const detector = gunzipSync(readFileSync(vad), { maxOutputLength: 3 * 1024 * 1024 });
  const a = put(weights), v = put(detector);
  const model = x.tinyasr_load(a, weights.length, v, detector.length, 0, 0);
  x.tinyasr_dealloc(a, weights.length);
  x.tinyasr_dealloc(v, detector.length);
  if (!model) throw new Error("Cannot load TinyASR");
  const lang = Buffer.from(language + "\0");
  const ptr = put(lang);
  const session = x.tinyasr_session_new(model, ptr, x.tinyasr_clock(), 4, 0, 0, 0);
  x.tinyasr_dealloc(ptr, lang.length);
  if (!session) throw new Error("Cannot open TinyASR session");

  const transcript = new TinyTranscript();
  const decoder = new TextDecoder();
  function read(address: number): Event[] {
    const bytes = new Uint8Array(x.memory.buffer);
    const end = bytes.indexOf(0, address);
    if (!address || end < 0) throw new Error("Invalid TinyASR response");
    return JSON.parse(decoder.decode(bytes.subarray(address, end)));
  }

  const frames = DICTATION_CHUNK_BYTES / 2;
  const audio = x.tinyasr_alloc(frames * 4);
  let received = 0;
  function push(pcm: Int16Array) {
    if (pcm.length > frames) throw new Error("Invalid TinyASR chunk");
    const input = new Float32Array(x.memory.buffer, audio, pcm.length);
    for (let i = 0; i < pcm.length; i++) input[i] = pcm[i] / 32768;
    received += pcm.length;
    return transcript.update(read(x.tinyasr_session_push(session, audio, pcm.length)));
  }
  return {
    push,
    finish(pcm: Int16Array) {
      // 준비 중 종료하거나 워커를 다시 띄웠을 때도 아직 처리하지 않은 부분만 넣는다.
      if (received > pcm.length) throw new Error("Invalid recording length");
      while (received < pcm.length) push(pcm.subarray(received, received + frames));
      const text = transcript.finish(read(x.tinyasr_session_finish(session)));
      x.tinyasr_dealloc(audio, frames * 4);
      x.tinyasr_session_free(session);
      x.tinyasr_free(model);
      return text;
    },
  };
}
