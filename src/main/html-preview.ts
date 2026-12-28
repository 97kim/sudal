// 파일을 열자마자 실행되는 HTML. 인앱 브라우저와 세션을 공유하지 않는다.
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { relative, sep } from "node:path";
import type { Session, WebContents } from "electron";
import { isHtmlFile, MAX_HTML_PREVIEW_BYTES } from "@shared/file-limits";
import { looksBinary } from "./files";
import { isInsideRel } from "./path-within";
import { hasHiddenSegment, openVerifiedFile, previewAsset } from "./preview-server";

export const HTML_PREVIEW_SCHEME = "sudal-html";

// 편집 한도를 넘은 문서는 활성 탭에서만 읽는다. 원문은 IPC를 오가지 않으며 URL 해제 때 함께 버린다.
export async function readHtmlPreview(file: string): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!isHtmlFile(file)) return null;
  // 탭을 여는 도중 파일이 편집 한도 아래로 줄어들 수도 있다.
  const stat = await lstat(file, { bigint: true }).catch(() => null);
  if (!stat?.isFile() || stat.size > MAX_HTML_PREVIEW_BYTES) return null;
  const opened = await openVerifiedFile(file, stat);
  if (!opened) return null;
  try {
    if (opened.stat.size !== stat.size) return null;
    // 읽는 중에 파일이 커지더라도 최초 확인한 크기까지만 읽는다.
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await opened.handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    return looksBinary(bytes) ? null : bytes;
  } catch {
    // 읽는 중 삭제되거나 접근이 거부된 경우에도 OS 오류를 IPC로 내보내지 않는다.
    return null;
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

export function protectHtmlPreview(contents: WebContents): void {
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-frame-navigate", event => event.preventDefault());
  // Chromium이 외부 탐색을 먼저 차단하면 will-frame-navigate 전에 오류 페이지로 바뀐다.
  // 일반 링크 클릭은 문서 안에서 취소하고, 같은 페이지의 앵커와 JS 이벤트 처리는 유지한다.
  contents.on("dom-ready", () => {
    void contents.executeJavaScriptInIsolatedWorld(1, [{ code: `
      window.addEventListener("click", event => {
        if (event.defaultPrevented) return;
        const link = event.composedPath().find(el => el.matches?.("a, area"));
        if (!link) return;
        const href = link.getAttribute("href") ?? link.getAttributeNS("http://www.w3.org/1999/xlink", "href");
        if (href === null || (href.trim().startsWith("#") && !link.hasAttribute("download"))) return;
        event.preventDefault();
      });
    ` }]).catch(() => {});
  });
}

interface Preview {
  url: string;
  body: string | Uint8Array<ArrayBuffer>;
  contentType: string;
  root: string | null;
}

export class HtmlPreviews {
  private readonly pages = new Map<string, Preview>();
  private epoch = 0;

  get generation(): number {
    return this.epoch;
  }

  create(root: string, file: string, body: Preview["body"]): string {
    const id = randomUUID();
    const rel = relative(root, file);
    // 저장소 밖 문서도 본문은 볼 수 있지만 주변 파일을 자동으로 읽지는 않는다.
    const local = rel && isInsideRel(rel) && !hasHiddenSegment(rel);
    const path = local ? rel.split(sep).map(encodeURIComponent).join("/") : "index.html";
    const url = `${HTML_PREVIEW_SCHEME}://${id}/${path}`;
    const contentType = /\.xhtml$/i.test(file) ? "application/xhtml+xml" : "text/html";
    this.pages.set(id, { url, body, contentType, root: local ? root : null });
    return url;
  }

  has(url: string): boolean {
    return URL.canParse(url) && this.pages.get(new URL(url).hostname)?.url === url;
  }

  release(url: string): void {
    if (this.has(url)) this.pages.delete(new URL(url).hostname);
  }

  // 창을 닫거나 새로고침하면 React의 정리 함수가 호출되지 않는다.
  clear(): void {
    this.epoch++;
    this.pages.clear();
  }

  async respond(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const page = this.pages.get(url.hostname);
    if (request.method === "GET" && url.protocol === HTML_PREVIEW_SCHEME + ":" && page) {
      if (page.url === url.href) {
        // sandbox 로 문서마다 불투명한 출처를 부여한다. 스크립트는 허용하되 외부 요청·프레임·폼은 차단한다.
        const source = `${HTML_PREVIEW_SCHEME}://${url.hostname}`;
        const policy = [
          "sandbox allow-scripts", "default-src 'none'", "base-uri 'none'", "form-action 'none'",
          `script-src 'unsafe-inline' ${source}`, `style-src 'unsafe-inline' ${source}`,
          `img-src data: blob: ${source}`, `font-src data: ${source}`, `media-src data: blob: ${source}`,
        ];
        return new Response(page.body, { headers: {
          "Content-Type": `${page.contentType}; charset=utf-8`,
          // CSP로 제한되지 않는 WebRTC, DNS 미리 찾기 등도 문서의 연결 정책으로 차단한다.
          "Connection-Allowlist": "(response-origin)",
          "Content-Security-Policy": policy.join("; "),
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
        } });
      }
      if (page.root) {
        const asset = await previewAsset(page.root, url.pathname).catch(() => null);
        if (asset) return asset;
      }
    }
    return new Response(null, { status: 404 });
  }

  install(partition: Session): void {
    partition.protocol.handle(HTML_PREVIEW_SCHEME, request => this.respond(request));
    partition.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    partition.setPermissionCheckHandler(() => false);
    partition.on("will-download", event => event.preventDefault());
    partition.webRequest.onBeforeRequest(({ url }, callback) => {
      callback({ cancel: !url.startsWith(HTML_PREVIEW_SCHEME + "://") && !/^(data|blob):/.test(url) });
    });
  }
}
