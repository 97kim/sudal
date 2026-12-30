import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, renameSync, mkdirSync, symlinkSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { VideoPreviews, videoMimeOf } from "./video-preview";
import { readFileView } from "./files";

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sudal-video-")));
  const videos = new VideoPreviews();
  t.after(() => {
    videos.clear();
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, "한 글 #1.MP4");
  writeFileSync(file, "0123456789");
  return { videos, root, file };
}

async function create(videos: VideoPreviews, file: string) {
  const source = await videos.create(file);
  assert.ok(source && source !== "missing");
  return source;
}

test("에디터는 대용량 동영상의 메타데이터만 반환하고 일반 파일 읽기 한도는 유지한다", async t => {
  const { root, file } = fixture(t);
  truncateSync(file, 18 * 1024 ** 2);
  const view = await readFileView(root, file, process.env, "editor");
  assert.equal(view.videoMime, "video/mp4");
  assert.equal(view.binary, true);
  assert.equal(view.size, 18 * 1024 ** 2);
  assert.equal(view.tooLarge, false);
  assert.equal(view.content, null);
  assert.equal(view.headContent, null);
  const ordinary = await readFileView(root, file, process.env);
  assert.equal(ordinary.tooLarge, true);
  assert.equal(ordinary.videoMime, undefined);
  assert.equal(videoMimeOf("a.webm"), "video/webm");
  assert.equal(videoMimeOf("b.MOV"), "video/quicktime");
  assert.equal(videoMimeOf("c.m4v"), "video/mp4");
  assert.equal(videoMimeOf("clip.mp4.txt"), null);
});

test("영상 재생·탐색은 요청한 바이트만 보내고 잘못된 범위는 416으로 응답한다", async t => {
  const { videos, file } = fixture(t);
  const { url } = await create(videos, file);
  const get = (range: string) => videos.respond(new Request(url, { headers: { range } }));
  const head = await videos.respond(new Request(url, { method: "HEAD" }));
  assert.equal(head.body, null);
  assert.equal(head.headers.get("content-length"), "10");
  assert.equal(head.headers.get("accept-ranges"), "bytes");
  assert.equal(head.headers.get("content-type"), "video/mp4");
  const all = await videos.respond(new Request(url));
  assert.equal(all.status, 200);
  assert.equal(await all.text(), "0123456789");
  for (const [range, bounds, body] of [
    ["0-0", "0-0", "0"], ["3-6", "3-6", "3456"], ["7-", "7-9", "789"],
    ["-2", "8-9", "89"], ["8-19", "8-9", "89"], ["-30", "0-9", "0123456789"],
  ]) {
    const response = await get("bytes=" + range);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), `bytes ${bounds}/10`);
    assert.equal(response.headers.get("content-length"), String(body.length));
    assert.equal(await response.text(), body);
  }
  for (const range of ["bytes=10-", "bytes=9-3", "bytes=-0", "bytes=-", "bytes=0-1,4-6", "invalid"]) {
    const response = await get(range);
    assert.equal(response.status, 416);
    assert.equal(response.headers.get("content-range"), "bytes */10");
    assert.equal(response.body, null);
  }
});

test("임시 URL은 선택한 파일에만 유효하고 탭 해제·파일 교체·창 재시작 후에는 사용할 수 없다", async t => {
  const { videos, file, root } = fixture(t);
  const get = (url: string) => videos.respond(new Request(url));
  const text = join(root, "notes.txt");
  writeFileSync(text, "plain text");
  const dir = join(root, "folder.mp4");
  mkdirSync(dir);
  assert.equal(await videos.create(text), null);
  assert.equal(await videos.create(dir), null);
  assert.equal(await videos.create("relative.mp4"), null);
  const { url, version } = await create(videos, file);
  const { url: second, version: sameVersion } = await create(videos, file);
  assert.notEqual(url, second);
  assert.equal(version, sameVersion);
  assert.equal((await get(url + "/other.mp4")).status, 404);
  assert.equal((await videos.respond(new Request(url, { method: "POST" }))).status, 404);
  videos.release(url);
  assert.equal((await get(url)).status, 404);
  assert.equal(await (await get(second)).text(), "0123456789");
  renameSync(file, join(root, "old.mp4"));
  writeFileSync(file, "abcdefghij");
  assert.equal((await get(second)).status, 404);
  const { url: current, version: newVersion } = await create(videos, file);
  assert.notEqual(version, newVersion);
  const pending = videos.create(file);
  videos.clear();
  assert.equal(await pending, null);
  assert.equal((await get(current)).status, 404);
});

test("빈 영상은 잘못된 구간을 만들지 않고 재생 도중 닫은 탭은 나머지 데이터를 읽지 않는다", async t => {
  const { file, videos } = fixture(t);
  truncateSync(file, 0);
  const { url: empty } = await create(videos, file);
  const response = await videos.respond(new Request(empty));
  assert.equal(response.headers.get("content-length"), "0");
  assert.equal(response.body, null);
  assert.equal((await videos.respond(new Request(empty, { headers: { Range: "bytes=0-" } }))).status, 416);

  truncateSync(file, 16 * 1024 ** 2);
  const { url } = await create(videos, file);
  const stream = (await videos.respond(new Request(url))).body!;
  const reader = stream.getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.byteLength < 16 * 1024 ** 2);
  videos.release(url);
  await assert.rejects(reader.closed);
});

test("상위 폴더 별칭은 실제 영상으로 열고 파일 없음과 변경을 구분한다", async t => {
  const { videos, file, root } = fixture(t);
  const directory = join(root, "clips");
  const alias = join(root, "alias");
  mkdirSync(directory);
  symlinkSync(directory, alias, process.platform === "win32" ? "junction" : "dir");
  const path = join(alias, "demo.mp4");
  assert.equal(await videos.create(path), "missing");
  renameSync(file, path);
  const { url, size, version } = await create(videos, path);
  assert.equal(size, 10);
  assert.equal(await (await videos.respond(new Request(url))).text(), "0123456789");
  assert.equal((await create(videos, join(directory, "demo.mp4"))).version, version);
  truncateSync(path, 5);
  assert.equal((await videos.respond(new Request(url))).status, 404);
  const next = await create(videos, path);
  assert.equal(next.size, 5);
  assert.notEqual(next.version, version);
});

test("구간 요청을 취소하면 해당 스트림만 닫고 같은 영상에서 다시 탐색할 수 있다", async t => {
  const { videos, file } = fixture(t);
  truncateSync(file, 4 * 1024 ** 2);
  const { url } = await create(videos, file);
  const abort = new AbortController();
  const response = await videos.respond(new Request(url, { signal: abort.signal, headers: { range: "bytes=1-" } }));
  const reader = response.body!.getReader();
  assert.ok((await reader.read()).value);
  abort.abort();
  await assert.rejects(reader.closed);
  const next = await videos.respond(new Request(url, { headers: { range: "bytes=1-3" } }));
  assert.equal(await next.text(), "123");
});
