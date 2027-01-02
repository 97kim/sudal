import { createHash, randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DICTATION_MODELS, tinyLanguage, type DictationModelId } from "@shared/dictation";

// 모델 주소, 버전, 크기와 SHA-256 모두 고정한다. renderer는 URL이나 파일 경로를 넘기지 않는다.
const BASE = "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/";
const TINY_BASE = "https://raw.githubusercontent.com/dkaraush/tinyasr/82df8aaa266baacd80f54f80459028dd24e55b31/models/";
const PART_SUFFIX = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.part$/i;
const FILES = {
  small: {
    file: "ggml-small-q5_1.bin",
    sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
  },
  balanced: {
    file: "ggml-small-q8_0.bin",
    sha256: "49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f",
  },
  turbo: {
    file: "ggml-large-v3-turbo-q5_0.bin",
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
  },
  tinyKo: {
    file: "ko.tzf.gz",
    sha256: "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0",
  },
  tinyEn: {
    file: "en-es-it-pt.tzf.gz",
    sha256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
  },
} satisfies Record<DictationModelId, { file: string; sha256: string }>;

const SPEAKER = {
  file: "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
  bytes: 28_281_165,
  sha256: "53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b",
};

export class DictationModel {
  readonly path: string;
  private verified?: string;
  private cleanup?: Promise<void>;

  constructor(dataDir: string, id: DictationModelId | "speaker", private readonly model: { url: string; bytes: number; sha256: string } = id === "speaker" ? {
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/" + SPEAKER.file,
    bytes: SPEAKER.bytes,
    sha256: SPEAKER.sha256,
  } : {
    url: (tinyLanguage(id) ? TINY_BASE : BASE) + FILES[id].file, bytes: DICTATION_MODELS[id].bytes, sha256: FILES[id].sha256,
  }) {
    this.path = join(dataDir, "dictation", id === "speaker" ? SPEAKER.file : FILES[id].file);
  }

  hasExpectedSize(): boolean {
    try {
      const file = statSync(this.path);
      return file.isFile() && file.size === this.model.bytes;
    } catch {
      return false;
    }
  }

  // 단일 인스턴스 잠금을 얻은 뒤 한 번만 실행한다. 실행 중인 다운로드의 파일은 지우지 않는다.
  cleanupInterruptedDownloads(): Promise<void> {
    return this.cleanup ??= this.removeOldParts();
  }

  private async removeOldParts(): Promise<void> {
    const dir = dirname(this.path);
    const prefix = basename(this.path) + ".";
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!name.startsWith(prefix) || !PART_SUFFIX.test(name.slice(prefix.length))) continue;
      await rm(join(dir, name), { force: true }).catch(() => {});
    }
  }

  async ready(): Promise<boolean> {
    try {
      const file = await stat(this.path);
      if (!file.isFile() || file.size !== this.model.bytes) return false;
      const key = [file.ino, file.mtimeMs, file.ctimeMs].join("/");
      if (key !== this.verified) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(this.path, { highWaterMark: 256 * 1024 })) hash.update(chunk);
        if (hash.digest("hex") !== this.model.sha256) return false;
        this.verified = key;
      }
      return true;
    } catch {
      return false;
    }
  }

  async download(signal: AbortSignal, progress: (percent: number) => void): Promise<void> {
    await this.cleanupInterruptedDownloads();
    signal.throwIfAborted();
    if (await this.ready()) return;
    signal.throwIfAborted();
    const { url, bytes, sha256 } = this.model;
    const tmp = this.path + "." + randomUUID() + ".part";
    await mkdir(dirname(this.path), { recursive: true });
    const hash = createHash("sha256");
    let received = 0;
    let last = -1;
    // 첫 청크에서 실패해도 임시 파일이 삭제 후 뒤늦게 생성되지 않도록 먼저 연다.
    const file = await open(tmp, "wx", 0o600);
    try {
      try {
        const response = await fetch(url, { signal, credentials: "omit" });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new Error("Speech model unavailable");
        }
        for await (const chunk of response.body) {
          signal.throwIfAborted();
          received += chunk.byteLength;
          if (received > bytes) throw new Error("Speech model too large");
          await file.writeFile(chunk);
          hash.update(chunk);
          const percent = Math.min(99, Math.floor(received * 100 / bytes));
          if (percent !== last) {
            last = percent;
            progress(percent);
          }
        }
      } finally {
        await file.close();
      }
      if (received !== bytes || hash.digest("hex") !== sha256) throw new Error("Invalid speech model");
      signal.throwIfAborted();
      await rename(tmp, this.path);
      progress(100);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
