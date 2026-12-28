import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_HTML_EDIT_BYTES, MAX_HTML_PREVIEW_BYTES } from "@shared/file-limits";
import { HtmlPreviews, readHtmlPreview } from "./html-preview";

test("큰 HTML은 16MB까지 동일한 격리 정책으로 미리 보고 URL 해제 후에는 읽지 못한다", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sudal-large-html-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "large.html");
  const data = Buffer.alloc(16 * 1024 * 1024, 32);
  data.write("<p>끝</p>", data.length - Buffer.byteLength("<p>끝</p>"));
  writeFileSync(file, data);
  const body = await readHtmlPreview(file);
  assert.ok(body);
  assert.equal(body.byteLength, MAX_HTML_PREVIEW_BYTES);
  const pages = new HtmlPreviews();
  const url = pages.create(root, file, body);
  writeFileSync(file, "replaced");
  const response = await pages.respond(new Request(url));
  assert.match(response.headers.get("content-security-policy")!, /sandbox allow-scripts; default-src 'none'/);
  assert.equal(response.headers.get("connection-allowlist"), "(response-origin)");
  assert.ok(data.equals(new Uint8Array(await response.arrayBuffer())));
  pages.release(url);
  assert.equal((await pages.respond(new Request(url))).status, 404);
});

test("미리보기 도중 파일이 작아져도 읽고 삭제된 파일과 한도 초과, 바이너리, 폴더와 다른 형식은 거부한다", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sudal-large-html-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "index.HTM");
  assert.equal(await readHtmlPreview(file), null);
  writeFileSync(file, "");
  assert.equal((await readHtmlPreview(file))?.length, 0);
  writeFileSync(file, Buffer.alloc(MAX_HTML_EDIT_BYTES, 32));
  assert.equal((await readHtmlPreview(file))?.length, MAX_HTML_EDIT_BYTES);
  writeFileSync(file, Buffer.alloc(MAX_HTML_EDIT_BYTES + 1));
  assert.equal(await readHtmlPreview(file), null);
  writeFileSync(file, Buffer.alloc(MAX_HTML_PREVIEW_BYTES + 1, 32));
  assert.equal(await readHtmlPreview(file), null);
  const folder = join(root, "folder.html");
  mkdirSync(folder);
  assert.equal(await readHtmlPreview(folder), null);
  const text = join(root, "other.txt");
  writeFileSync(text, Buffer.alloc(MAX_HTML_EDIT_BYTES + 1, 32));
  assert.equal(await readHtmlPreview(text), null);
});

test("HTML previews serve independent drafts and revoke each URL on close", async () => {
  const pages = new HtmlPreviews();
  const root = tmpdir();
  const file = join(root, "한 글 #1.html");
  const first = pages.create(root, file, "<p>first</p>");
  const next = pages.create(root, file, "<p>next</p>");
  const read = (url: string) => pages.respond(new Request(url));
  assert.notEqual(first, next);
  assert.ok(pages.has(first));
  assert.ok(!pages.has(new URL("other.html", first).href));
  const response = await read(first);
  assert.match(response.headers.get("Content-Security-Policy")!, /sandbox allow-scripts; default-src 'none'/);
  assert.equal(response.headers.get("connection-allowlist"), "(response-origin)");
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(await response.text(), "<p>first</p>");
  pages.release(first);
  assert.ok(!pages.has(first));
  assert.equal((await read(first)).status, 404);
  assert.equal(await (await read(next)).text(), "<p>next</p>");
  const generation = pages.generation;
  pages.clear();
  assert.notEqual(pages.generation, generation);
  assert.equal((await read(next)).status, 404);
});

test("XHTML keeps its XML media type even for a standalone preview", async () => {
  const pages = new HtmlPreviews();
  const file = join(tmpdir(), "standalone.XHTML");
  const url = pages.create(join(tmpdir(), "project"), file, "<html/>");
  const response = await pages.respond(new Request(url));
  assert.equal(response.headers.get("content-type"), "application/xhtml+xml; charset=utf-8");
});

test("HTML previews load project assets but exclude hidden paths, other documents, and links outside the project", async t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "sudal-html-preview-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  mkdirSync(join(root, "pages"), { recursive: true });
  mkdirSync(join(root, ".private"));
  writeFileSync(join(root, "style.css"), "body {}");
  writeFileSync(join(root, "other.html"), "another page");
  writeFileSync(join(root, "data.json"), "{}");
  writeFileSync(join(root, ".private", "hidden.js"), "secret");
  writeFileSync(join(base, "outside.js"), "secret");
  symlinkSync(root, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  symlinkSync(base, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  const pages = new HtmlPreviews();
  const url = pages.create(root, join(root, "pages", "page.html"), "");
  const get = (path: string, parent = url) => pages.respond(new Request(new URL(path, parent)));
  const css = await get("../style.css?v=2");
  assert.equal(await css.text(), "body {}");
  // Use the host filesystem's own case rules on both macOS and Windows.
  const differentCase = await get("../Style.css");
  if (existsSync(join(root, "Style.css"))) assert.equal(await differentCase.text(), "body {}");
  else assert.equal(differentCase.status, 404);
  for (const name of ["alias/style.css", "other.html", "data.json", ".private/hidden.js", "escape/outside.js", "..%2Foutside.js", "..%5Coutside.js", "%zz"]) {
    assert.equal((await get("/" + name)).status, 404, name);
  }
  const outside = pages.create(root, join(base, "external.html"), "<p>standalone</p>");
  assert.equal(await (await get(outside)).text(), "<p>standalone</p>");
  assert.equal((await get("style.css", outside)).status, 404);
  pages.release(url);
  assert.equal((await get("../style.css")).status, 404);
});
