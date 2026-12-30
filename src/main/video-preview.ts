import { randomUUID } from "node:crypto";
import type { BigIntStats, ReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import { Readable } from "node:stream";
import type { VideoPreviewDto } from "@shared/ipc";
import { openVerifiedFile } from "./preview-server";

export const VIDEO_PREVIEW_SCHEME = "sudal-video";

export function videoMimeOf(path: string): string | null {
  switch (extname(path).toLowerCase()) {
    case ".mp4":
    case ".m4v": return "video/mp4";
    case ".mov": return "video/quicktime";
    case ".webm": return "video/webm";
    case ".mkv": return "video/x-matroska";
    case ".ogv": return "video/ogg";
    default: return null;
  }
}

// Chromium은 탐색할 때마다 단일 구간을 요청한다. 끝 위치는 포함한다.
function byteRange(header: string | null, size: number) {
  if (header === null) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || !size || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

interface Video {
  file: string;
  mime: string;
  stat: BigIntStats;
  streams: Set<ReadStream>;
}

/** URL에는 파일 경로를 넣지 않고 열린 영상 하나만 연결한다. 요청마다 같은 파일인지 확인한다. */
export class VideoPreviews {
  private videos = new Map<string, Video>();

  async create(requested: string): Promise<VideoPreviewDto | "missing" | null> {
    if (!isAbsolute(requested)) return null;
    // 경로를 푸는 동안 창이 바뀌면 새 창에 이전 창의 URL을 남기지 않는다.
    const videos = this.videos;
    try {
      // readFileView와 마찬가지로 실제 대상의 확장자를 확인한다. 요청 때도 이 경로만 다시 연다.
      const file = await realpath(requested);
      const mime = videoMimeOf(file);
      if (!mime) return null;
      const stat = await lstat(file, { bigint: true });
      const size = Number(stat.size);
      if (!stat.isFile() || !stat.ino || videos !== this.videos || !Number.isSafeInteger(size)) return null;
      const url = `${VIDEO_PREVIEW_SCHEME}://local/${randomUUID()}`;
      const version = [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(":");
      videos.set(url, { file, mime, stat, streams: new Set() });
      return { url, version, size };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "missing" : null;
    }
  }

  release(url: string) {
    const video = this.videos.get(url);
    if (!video) return;
    this.videos.delete(url);
    for (const stream of video.streams) stream.destroy();
  }

  clear() {
    for (const url of this.videos.keys()) this.release(url);
    this.videos = new Map();
  }

  async respond(request: Request): Promise<Response> {
    const video = this.videos.get(request.url);
    if (!video || (request.method !== "GET" && request.method !== "HEAD")) return new Response(null, { status: 404 });
    const size = Number(video.stat.size);
    const range = request.headers.get("range");
    const bytes = byteRange(range, size);
    const headers = new Headers({
      "Content-Type": video.mime,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (!bytes) {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    const opened = await openVerifiedFile(video.file, video.stat);
    if (!opened) return new Response(null, { status: 404 });
    const { handle, stat } = opened;
    if (!this.videos.has(request.url) || request.signal.aborted || stat.size !== video.stat.size || stat.mtimeNs !== video.stat.mtimeNs) {
      await handle.close().catch(() => {});
      return new Response(null, { status: 404 });
    }
    const { start, end } = bytes;
    headers.set("Content-Length", String(end - start + 1));
    if (range) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    const init = { status: range ? 206 : 200, headers };
    if (request.method === "HEAD" || !size) {
      await handle.close().catch(() => {});
      return new Response(null, init);
    }

    const stream = handle.createReadStream({ start, end });
    video.streams.add(stream);
    const abort = () => stream.destroy();
    request.signal.addEventListener("abort", abort, { once: true });
    stream.once("close", () => {
      video.streams.delete(stream);
      request.signal.removeEventListener("abort", abort);
    });
    // toWeb의 기본 큐 단위는 바이트가 아닌 청크다. 느린 재생 중에 파일 전체를 미리 읽지 않는다.
    const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } });
    return new Response(body as ReadableStream<Uint8Array<ArrayBuffer>>, init);
  }
}
