import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DICTATION_MODEL_BYTES } from "@shared/dictation";

// 모델 주소, 버전, 크기와 SHA-256 모두 고정한다. renderer는 URL이나 파일 경로를 넘기지 않는다.
const FILE = "ggml-small-q5_1.bin";
const PART_SUFFIX = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.part$/i;
const WHISPER_SMALL = {
  url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/" + FILE,
  bytes: DICTATION_MODEL_BYTES,
  sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
};

export class DictationModel {
  readonly path: string;
  private verified?: string;
  private cleanup?: Promise<void>;

  constructor(dataDir: string, private readonly model = WHISPER_SMALL) {
    this.path = join(dataDir, "dictation", FILE);
  }

  // 단일 인스턴스 잠금을 얻은 뒤 한 번만 실행한다. 실행 중인 다운로드의 파일은 지우지 않는다.
  cleanupInterruptedDownloads(): Promise<void> {
    return this.cleanup ??= this.removeOldParts();
  }

  private async removeOldParts(): Promise<void> {
    const dir = dirname(this.path);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!name.startsWith(FILE + ".") || !PART_SUFFIX.test(name.slice(FILE.length + 1))) continue;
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
        for await (const chunk of createReadStream(this.path)) hash.update(chunk);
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
