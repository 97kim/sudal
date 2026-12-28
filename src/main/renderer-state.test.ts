import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RendererState, RENDERER_STATE_VALUE_MAX } from "./renderer-state";
import { EDITOR_DRAFT_PREFIX, MAX_EDITOR_DRAFT_CHARS } from "@shared/file-limits";

test("RendererState: set 은 바로 파일에 쓰고, null 은 지우며, 새 인스턴스가 그대로 읽는다", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-rstate-"));
  const s = new RendererState(dir);
  assert.deepEqual(s.load(), {});
  s.set("editorTabs", '{"a":1}');
  s.set("composerDraft.t1", "쓰다 만 글");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "renderer-state.json"), "utf8")), { editorTabs: '{"a":1}', "composerDraft.t1": "쓰다 만 글" });
  s.set("composerDraft.t1", null);
  s.set("", "x"); // 잘못된 키는 무시
  s.set("big", "x".repeat(RENDERER_STATE_VALUE_MAX + 1)); // 너무 큰 값은 무시
  assert.deepEqual(new RendererState(dir).load(), { editorTabs: '{"a":1}' });
  // 깨진 파일은 빈 상태로
  writeFileSync(join(dir, "renderer-state.json"), "{broken");
  assert.deepEqual(new RendererState(dir).load(), {});
  rmSync(dir, { recursive: true, force: true });
});

test("RendererState: 큰 초안은 개별 파일로 복원하고 저장·버리기 후에는 지운다", t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-draft-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = new RendererState(dir);
  const key = EDITOR_DRAFT_PREFIX + crypto.randomUUID();
  const other = EDITOR_DRAFT_PREFIX + crypto.randomUUID();
  const body = '한"\n\\'.repeat(MAX_EDITOR_DRAFT_CHARS / 4);
  s.set(key, body);
  s.set(other, "두 번째");
  s.set("editorTabs.v1", "목록");
  s.set(EDITOR_DRAFT_PREFIX + "../invalid", "거부");
  s.set(key, body + "x");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "renderer-state.json"), "utf8")), { "editorTabs.v1": "목록" });
  assert.deepEqual(new RendererState(dir).load(), { "editorTabs.v1": "목록", [key]: body, [other]: "두 번째" });
  s.set(key, "변경");
  s.set(other, null);
  assert.deepEqual(new RendererState(dir).load(), { "editorTabs.v1": "목록", [key]: "변경" });
  s.set(key, null);
  assert.deepEqual(new RendererState(dir).load(), { "editorTabs.v1": "목록" });
});

test("RendererState: 초안 폴더를 읽을 수 없어도 기존 상태는 불러온다", t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-draft-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "editor-drafts"), "not a directory");
  new RendererState(dir).set("editorTabs.v1", "목록");
  assert.deepEqual(new RendererState(dir).load(), { "editorTabs.v1": "목록" });
});
