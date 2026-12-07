import { test } from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ControlServer, controlPipeName, isPipePath, type ControlDeps } from "./control-server";
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_COUNT } from "./chat-attachments";
import type { ChatEvent } from "@shared/chat-events";
import type { WorkspaceStateDto } from "@shared/ipc";

function fakeDeps() {
  const model: WorkspaceStateDto["model"] = {
    workspaces: [{ id: "w1", name: "dev", path: "/tmp/dev" }],
    tabs: [
      { id: "t1", workspaceId: "w1", title: "auth 버그", provider: "claude", policy: "ask", sessionId: "s1", createdAt: 1, updatedAt: 1, open: true },
      { id: "t2", workspaceId: "w1", title: "auth 리팩터", provider: "codex", policy: "ask", sessionId: null, createdAt: 2, updatedAt: 2, open: true },
      { id: "t3", workspaceId: "w1", title: "닫힌 탭", provider: "claude", policy: "ask", sessionId: null, createdAt: 3, updatedAt: 3, open: false },
    ],
    openTabIds: ["t1", "t2"],
    activeTabId: "t1",
  } as unknown as WorkspaceStateDto["model"];
  const statuses: Record<string, string> = { t1: "idle", t2: "running" };
  const pending: Record<string, number> = {};
  const events: Record<string, ChatEvent[]> = {
    t1: [
      { type: "user_message", ts: 1, id: "u1", text: "왜 500?" },
      { type: "tool_use", ts: 2, toolUseId: "x", name: "Bash", input: { command: "grep -rn 500 src" } },
      { type: "tool_result", ts: 3, toolUseId: "x", output: "…", isError: false },
      { type: "assistant_text", ts: 4, blockId: "a1", text: "원인은 " },
      { type: "assistant_text", ts: 5, blockId: "a2", text: "널 참조." },
    ],
  };
  const calls: string[] = [];
  const deps: ControlDeps = {
    version: "0.1.0",
    state: () => ({ model, statuses: {}, attention: {} }) as unknown as WorkspaceStateDto,
    addWorkspace: (path) => {
      calls.push(`addWorkspace ${path}`);
      return { workspaceId: "w2", tabId: "t9" };
    },
    createTab: (ws) => {
      calls.push(`createTab ${ws}`);
      model.tabs.push({ id: "t4", workspaceId: ws ?? "w1", title: null, provider: "claude", policy: "ask", sessionId: null, createdAt: 4, updatedAt: 4, open: true } as never);
      model.openTabIds.push("t4");
      model.activeTabId = "t4"; // 실제 WorkspaceService.createTab 은 새 탭을 활성화한다
      statuses.t4 = "idle";
      return "t4";
    },
    defaultNewTabProvider: () => "claude",
    configure: (tabId, patch) => calls.push(`configure ${tabId} ${JSON.stringify(patch)}`),
    renameTab: (tabId, title) => {
      calls.push(`rename ${tabId} ${title}`);
      const t = model.tabs.find((x) => x.id === tabId)!;
      t.title = title;
    },
    activateTab: (tabId) => {
      calls.push(`activate ${tabId}`);
      model.activeTabId = tabId;
    },
    closeTab: (tabId) => calls.push(`close ${tabId}`),
    snapshot: (tabId) => ({ status: statuses[tabId] as never, provider: "claude", cwd: "/tmp/dev", sessionId: null, controller: "app", pending: pending[tabId] ?? 0, limitWait: false }),
    iterateEvents: (tabId) => events[tabId] ?? [],
    controlEventCursor: (id) => {
      let offset = events[id]?.length ?? 0;
      return () => {
        const snapshot = events[id] ?? [];
        const added = snapshot.slice(offset);
        offset = snapshot.length;
        return added;
      };
    },
    send: async (tabId, text) => {
      calls.push(`send ${tabId} ${text}`);
      // 보내면 잠깐 running 이었다가 idle 로 — wait 가 이를 본다
      statuses[tabId] = "running";
      setTimeout(() => {
        statuses[tabId] = "idle";
        events[tabId] = [...(events[tabId] ?? []), { type: "user_message", ts: 10, id: "u2", text }, { type: "assistant_text", ts: 11, blockId: "b", text: "네, 했습니다." }, { type: "turn_result", ts: 12, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, durationMs: 5, numTurns: 1, modelUsage: {}, isError: false }];
      }, 400);
      return { ok: true, queued: false };
    },
    abort: (tabId) => calls.push(`abort ${tabId}`),
    verify: async (tabId, commands) => {
      calls.push(`verify ${tabId} ${JSON.stringify(commands ?? null)}`);
      const cmds = commands ?? ["yarn test"];
      const base = { type: "verify" as const, runId: "r1", cwd: "/tmp/dev", head: { sha: "abc123", branch: "main", dirty: true } };
      events[tabId] = [...(events[tabId] ?? []), { ...base, ts: 20, status: "running", commands: cmds.map((cmd) => ({ cmd, status: "pending" as const })) }];
      setTimeout(() => {
        events[tabId] = [...(events[tabId] ?? []), { ...base, ts: 21, status: "passed", commands: cmds.map((cmd) => ({ cmd, status: "passed" as const, exitCode: 0, durationMs: 3 })) }];
      }, 300);
      return { ok: true, runId: "r1" };
    },
    verifyAbort: (tabId) => {
      calls.push(`verifyAbort ${tabId}`);
      return true;
    },
    fanout: async (tabId, req) => {
      calls.push(`fanout ${tabId} ${req.variants.map((v) => v.provider).join(",")} ${req.policy ?? "-"}`);
      const variants = req.variants.map((v, i) => ({ tabId: `f${i}`, label: String.fromCharCode(65 + i), provider: v.provider, status: "running" as const }));
      events[tabId] = [...(events[tabId] ?? []), { type: "fanout", ts: 30, fanoutId: "fo1", status: "running", prompt: req.prompt, policy: req.policy ?? "auto_edit", variants }];
      setTimeout(() => {
        events[tabId] = [...(events[tabId] ?? []), { type: "fanout", ts: 31, fanoutId: "fo1", status: "done", prompt: req.prompt, policy: req.policy ?? "auto_edit", variants: variants.map((v) => ({ ...v, status: "done" as const, files: 1, added: 2, deleted: 0, summary: "했습니다" })) }];
      }, 300);
      return { ok: true, fanoutId: "fo1", tabIds: variants.map((v) => v.tabId) };
    },
    approveRoot: (p) => calls.push(`approve ${p}`),
    openFile: (tabId, path, line) => calls.push(`openFile ${tabId} ${path} ${line ?? ""}`),
    openBrowser: (tabId, url) => calls.push(`openBrowser ${tabId} ${url}`),
    runInBrowser: async (tabId, script) => {
      calls.push(`runInBrowser ${tabId} ${script.slice(0, 20)}`);
      return { ok: true };
    },
    captureBrowser: async (tabId, rect) => {
      calls.push(`capture ${tabId} ${rect ? JSON.stringify(rect) : "-"}`);
      return { png: Buffer.from("png"), width: 10, height: 20 };
    },
    pressInBrowser: async (tabId, evs) => {
      calls.push(`press ${tabId} ${evs.map((e) => `${e.type}:${e.keyCode}`).join(",")}`);
    },
    browserConsole: () => [
      { ts: 1, level: 1, text: "hi" },
      { ts: 2, level: 3, text: "boom" },
    ],
    browserNet: () => [{ ts: 3, url: "http://x/api", method: "GET", error: null, status: 500 }],
    guide: (name) => (name === "sudal-cli" ? "# 가이드" : null),
  };
  return { deps, calls, statuses, pending, model };
}

test("ControlServer: CLI 탐색 중에는 생성만 기다리고 조회는 응답한다", async () => {
  const { deps, calls } = fakeDeps();
  let ready!: () => void;
  const pending = new Promise<void>((resolve) => { ready = resolve; });
  deps.readyForNewSession = () => pending;
  const srv = new ControlServer(deps, "unused");
  const tab = srv.dispatch("tab.new", {});
  const workspace = srv.dispatch("ws.add", { path: process.cwd() });
  await srv.dispatch("tab.list", {});
  assert.equal(calls.some((c) => /^(createTab|addWorkspace)/.test(c)), false);
  ready();
  await Promise.all([tab, workspace]);
  assert.equal(calls.filter((c) => c.startsWith("createTab")).length, 1);
  assert.equal(calls.filter((c) => c.startsWith("addWorkspace")).length, 1);
});

test("ControlServer: 선택자·목록·읽기·보내고 기다리기·화면 열기", async () => {
  const { deps, calls, pending, model } = fakeDeps();
  const srv = new ControlServer(deps, join(mkdtempSync(join(tmpdir(), "wb-ctl-")), "c.sock"));
  const d = (m: string, p: Record<string, unknown> = {}) => srv.dispatch(m, p) as Promise<Record<string, unknown>>;
  assert.equal((await d("status")).openTabs, 2);
  assert.deepEqual((await d("ws.list")).workspaces, [{ id: "w1", name: "dev", path: "/tmp/dev", openTabs: 2 }]);
  const list = (await d("tab.list")).tabs as { id: string; title: string; status: string; active: boolean }[];
  assert.deepEqual(list.map((t) => [t.id, t.title, t.status, t.active]), [["t1", "auth 버그", "idle", true], ["t2", "auth 리팩터", "running", false]]);
  assert.equal(((await d("tab.list", { all: true })).tabs as unknown[]).length, 3);
  // 선택자: active · id · 정확한 제목 · 접두(유일) · 접두(중복) · 없음
  assert.equal(((await d("tab.status", { tab: "active" })).tab as { id: string }).id, "t1");
  assert.equal(((await d("tab.status", { tab: "t2" })).tab as { id: string }).id, "t2");
  assert.equal(((await d("tab.status", { tab: "AUTH 리팩터" })).tab as { id: string }).id, "t2");
  assert.equal(((await d("tab.status", { tab: "auth 리" })).tab as { id: string }).id, "t2");
  await assert.rejects(d("tab.status", { tab: "auth" }), /여러 개/);
  await assert.rejects(d("tab.status", { tab: "없는 탭" }), /찾지 못했습니다/);
  await assert.rejects(d("tab.status", { tab: "닫힌 탭" }), /찾지 못했습니다/, "닫힌 탭은 선택 안 됨");
  // 읽기: 마지막 N 블록을 압축해서
  const read = await d("tab.read", { tab: "t1", last: 2 });
  assert.equal(read.total, 4);
  assert.deepEqual(read.blocks, [
    { kind: "assistant", text: "원인은 ", streaming: false },
    { kind: "assistant", text: "널 참조.", streaming: false },
  ]);
  assert.deepEqual(((await d("tab.read", { tab: "t1", last: 3 })).blocks as unknown[])[0], { kind: "tool", name: "Bash", summary: "grep -rn 500 src", done: true, isError: false });
  // 새 탭: cwd 승인 → configure → 제목 → 프롬프트
  const created = await d("tab.new", { workspace: "dev", cwd: "/tmp/dev/sub", provider: "codex", policy: "auto_edit", title: "새 일", prompt: "시작" });
  assert.equal((created.tab as { id: string; title: string }).title, "새 일");
  assert.equal(model.activeTabId, "t1", "--activate 가 없으면 보고 있던 탭으로 되돌린다");
  assert.ok(calls.includes("approve /tmp/dev/sub"));
  assert.ok(calls.includes('configure t4 {"cwd":"/tmp/dev/sub","provider":"codex","policy":"auto_edit"}'));
  assert.ok(calls.includes("send t4 시작"));
  const before = calls.filter((c) => c.startsWith("createTab")).length;
  await assert.rejects(d("tab.new", { provider: "gemini" }), /antigravity/);
  assert.equal(calls.filter((c) => c.startsWith("createTab")).length, before, "잘못된 인자로는 탭을 만들지 않는다");
  // 보내고 기다리기 → 답
  const sent = await d("tab.send", { tab: "auth 버그", text: "테스트 추가", wait: true, timeoutMs: 5000 });
  assert.equal((sent.wait as { satisfied: boolean }).satisfied, true);
  assert.equal(sent.reply, "네, 했습니다.");
  // 시간 초과는 오류가 아니라 satisfied:false
  deps.snapshot = () => ({ status: "running", provider: "claude", cwd: null, sessionId: null, controller: "app", pending: 0, limitWait: false });
  const w = await d("tab.wait", { tab: "t1", timeoutMs: 300 });
  assert.equal((w.wait as { satisfied: boolean }).satisfied, false);
  // 화면 열기
  await d("file.open", { path: "/tmp/dev/a.ts", line: 12 });
  assert.ok(calls.includes("openFile t1 /tmp/dev/a.ts 12"));
  await assert.rejects(d("file.open", { path: "rel.ts" }), /절대 경로/);
  await d("browser.open", { tab: "t2", url: "http://localhost:3000" });
  assert.ok(calls.includes("openBrowser t2 http://localhost:3000"));
  await assert.rejects(d("browser.open", { url: "file:///x" }), /http/);
  assert.equal((await d("skills.get")).text, "# 가이드");
  await assert.rejects(d("nope"), /모르는 명령/);
});

test("ControlServer: 브라우저 찍기·스크롤·키·기다리기·콘솔·네트워크", async () => {
  const { deps, calls } = fakeDeps();
  const srv = new ControlServer(deps, "unused");
  const d = (m: string, p: Record<string, unknown> = {}) => srv.dispatch(m, p) as Promise<Record<string, unknown>>;
  const dir = mkdtempSync(join(tmpdir(), "wb-shot-"));
  try {
    // 찍기: --out 이 없으면 임시 폴더, 있으면 그 자리(폴더도 만든다). 선택자면 스크립트가 준 rect 로 자른다
    const shot = await d("browser.screenshot", { tab: "t1" });
    assert.ok(String(shot.path).startsWith(tmpdir()));
    assert.equal(readFileSync(String(shot.path), "utf8"), "png");
    rmSync(String(shot.path));
    const out = join(dir, "sub", "a.png");
    deps.runInBrowser = async () => ({ ok: true, selector: "#c", rect: { x: 1, y: 2, width: 3, height: 4 }, clipped: false });
    const el = await d("browser.screenshot", { selector: "#c", out });
    assert.equal(el.path, out);
    assert.ok(existsSync(out));
    assert.ok(calls.includes(`capture t1 {"x":1,"y":2,"width":3,"height":4}`));
    await assert.rejects(d("browser.screenshot", { out: "rel.png" }), /절대 경로/);
    // 스크롤: 셋 중 하나만, 음수 문자열도 받는다
    await assert.rejects(d("browser.scroll", {}), /하나만/);
    await assert.rejects(d("browser.scroll", { by: 10, to: "top" }), /하나만/);
    await assert.rejects(d("browser.scroll", { to: "middle" }), /top이나 bottom/);
    await assert.rejects(d("browser.scroll", { by: "abc" }), /픽셀/);
    let script = "";
    deps.runInBrowser = async (_t, s) => ((script = s), { ok: true });
    await d("browser.scroll", { by: "-300" });
    assert.match(script, /top: -300/);
    // 키: 모르는 키는 보내기 전에 거절, 선택자면 먼저 포커스
    await assert.rejects(d("browser.press", {}), /--key/);
    await assert.rejects(d("browser.press", { key: "Enterr" }), /모르는 키/);
    await d("browser.press", { key: "Enter", selector: "#q" });
    assert.match(script, /focus\(\)/);
    assert.ok(calls.includes("press t1 keyDown:Enter,char:\r,keyUp:Enter"));
    // 기다리기: 실행 실패(페이지 이동 중)는 재시도하고, 나타나면 끝
    let n = 0;
    deps.runInBrowser = async () => {
      n += 1;
      if (n === 1) throw new Error("Render frame was disposed");
      return n >= 3 ? { ok: true, found: true, selector: ".r", label: "결과" } : { ok: true, found: false };
    };
    const w = await d("browser.wait", { selector: ".r", timeout: 5000 });
    assert.equal(w.found, true);
    assert.equal(w.selector, ".r");
    assert.equal(n, 3);
    // 시간 안에 안 나타나면 마지막 실패를 붙여 timeout 으로
    deps.runInBrowser = async () => {
      throw new Error("Render frame was disposed");
    };
    await assert.rejects(d("browser.wait", { text: "저장", timeout: 300 }), /300ms 안에 나타나지 않았어요: 저장 \(Render frame/);
    // 답이 오지 않는 실행도 시간 안에서만 기다린다
    deps.runInBrowser = () => new Promise(() => {});
    await assert.rejects(d("browser.wait", { text: "x", timeout: "200" }), /200ms/);
    deps.runInBrowser = async () => ({ ok: true, found: false, bad: true });
    await assert.rejects(d("browser.wait", { selector: "##" }), /선택자가 올바르지/);
    await assert.rejects(d("browser.wait", {}), /--selector/);
    // 콘솔·네트워크는 읽기만
    assert.deepEqual((await d("browser.console", { level: "error" })).lines, [{ ts: 2, level: "error", text: "boom" }]);
    assert.equal(((await d("browser.console", { limit: "1" })).lines as unknown[]).length, 1);
    await assert.rejects(d("browser.console", { level: "info" }), /warn이나 error/);
    await assert.rejects(d("browser.console", { limit: "0" }), /--limit/);
    assert.equal(((await d("browser.network", {})).failures as unknown[]).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ControlServer: 소켓으로 줄 단위 JSON 요청·응답, 잘못된 줄은 error 로", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-ctl-"));
  const sock = process.platform === "win32" ? controlPipeName(dir) : join(dir, "c.sock");
  const { deps } = fakeDeps();
  const srv = new ControlServer(deps, sock);
  await srv.start();
  try {
    const roundtrip = (line: string) =>
      new Promise<string>((res, rej) => {
        const c = createConnection(sock);
        let buf = "";
        c.setEncoding("utf8");
        c.on("connect", () => c.write(line + "\n"));
        c.on("data", (d) => {
          buf += d;
          if (buf.includes("\n")) {
            c.end();
            res(buf.trim());
          }
        });
        c.on("error", rej);
      });
    const ok = JSON.parse(await roundtrip(JSON.stringify({ id: 7, method: "status" })));
    assert.equal(ok.id, 7);
    assert.equal(ok.result.version, "0.1.0");
    const bad = JSON.parse(await roundtrip("{not json"));
    assert.equal(bad.error.code, "error");
    const unknown = JSON.parse(await roundtrip(JSON.stringify({ id: 8, method: "tab.status", params: { tab: "zzz" } })));
    assert.equal(unknown.error.code, "not_found");
    const tooLarge = JSON.parse(await roundtrip(JSON.stringify({ id: 9, method: "status", params: { ignored: "a".repeat(1024 * 1024) } })));
    assert.equal(tooLarge.error.code, "too_large", "plain requests keep the one MiB limit");
    const wrongFrame = JSON.parse(await roundtrip('@{"id":10,"method":"status"}'));
    assert.equal(wrongFrame.error.code, "bad_request");
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: tab new and tab send deliver image attachments over the control socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sudal-cli-attach-"));
  const socket = process.platform === "win32" ? controlPipeName(dir) : join(dir, "c.sock");
  const { deps, calls } = fakeDeps();
  const server = new ControlServer(deps, socket);
  const sent: Parameters<ControlDeps["send"]>[] = [];
  const send = deps.send;
  deps.send = (tabId, text, images) => {
    sent.push([tabId, text, images]);
    return send(tabId, text);
  };
  const cli = resolve("cli/sudal.cjs");
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, "tab", ...args], {
    cwd: dir, env: { ...process.env, SUDAL_SOCKET: socket, SUDAL_TAB_ID: "", SUDAL_LANG: "en" }, timeout: 15000,
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+V8s8AAAAASUVORK5CYII=", "base64");
  const large = Buffer.concat([png, Buffer.alloc(CHAT_IMAGE_MAX_BYTES - png.length)]);
  const first = "첫 시안.PNG";
  const second = "후속 시안.png";
  try {
    writeFileSync(join(dir, first), large);
    writeFileSync(join(dir, second), png);
    const bigger = Buffer.concat([large, Buffer.alloc(1)]);
    writeFileSync(join(dir, "large-codex.png"), bigger);
    writeFileSync(join(dir, "wrong.png"), "not a PNG");
    mkdirSync(join(dir, "directory.png"));
    await server.start();

    const created = JSON.parse((await run("new", "--provider", "codex", "--attach", "large-codex.png")).stdout);
    assert.equal(created.send.ok, true);
    assert.equal(sent[0][0], created.tab.id);
    assert.equal(sent[0][1], "", "tab new can send an image without a prompt");
    assert.equal(sent[0][2]?.[0].input.name, "large-codex.png");
    assert.ok(sent[0][2]?.[0].bytes.equals(bigger), "a file above six MiB arrives in full for Codex");

    const result = JSON.parse((await run(
      "send", "--tab", "t1", "--text", "비교해 줘",
      "--attach", first, `--attach=${join(dir, first)}`, "--attach", first, "--attach", first,
      "--wait", "--timeout-ms", "5000",
    )).stdout);
    assert.equal(result.wait.satisfied, true);
    assert.equal(result.reply, "네, 했습니다.");
    assert.equal(sent[1][0], "t1");
    assert.equal(sent[1][1], "비교해 줘");
    assert.deepEqual(sent[1][2]?.map((img) => img.input.name), Array<string>(CHAT_IMAGE_MAX_COUNT).fill(first));
    assert.ok(sent[1][2]?.every((img) => img.bytes.equals(large)), "four six MiB files arrive in full");

    const before = calls.length;
    const tooMany = Array.from({ length: CHAT_IMAGE_MAX_COUNT + 1 }, () => ["--attach", second]).flat();
    for (const [args, message] of [
      [["new", "--attach"], /needs a value/],
      [["new", "--attach="], /needs a value/],
      [["new", "--attach", "report.pdf"], /Only PNG/],
      [["new", "--attach", "wrong.png"], /Only PNG/],
      [["new", "--provider", "claude", "--attach", "large-codex.png"], /6\s*MB/],
      [["new", "--provider", "codex", "--attach", "large-codex.png", "--attach", first, "--attach", first, "--attach", first], /24 MiB/],
      [["new", "--attach", "directory.png"], /Could not read/],
      [["new", "--attach", second, "--attach", "missing.png"], /Could not read/],
      [["new", ...tooMany], /up to 4/],
      [["status", "--attach", second], /available on tab new and tab send/],
      [["new", "--provider", "antigravity", "--attach", second], /Antigravity/],
      [["new", "--provider", "antigravity", "--attach", "large-codex.png"], /Antigravity/],
    ] as const) {
      await assert.rejects(run(...args), (error: Error & { stdout?: string }) => message.test(JSON.parse(error.stdout ?? "{}").error?.message));
    }
    await assert.rejects(server.dispatch("tab.new", { images: [{ name: "bad.png", mime: "constructor", base64: png.toString("base64") }] }));
    deps.defaultNewTabProvider = () => "agy";
    const snapshot = deps.snapshot;
    deps.snapshot = (tabId) => ({ ...snapshot(tabId), provider: "agy" });
    for (const args of [["new", "--cwd", dir, "--attach", second], ["send", "--tab", "t1", "--attach", "large-codex.png"]]) {
      await assert.rejects(run(...args), (error: Error & { stdout?: string }) => JSON.parse(error.stdout ?? "{}").error?.code === "unsupported");
    }
    assert.equal(calls.length, before, "invalid attachments neither send a partial message nor create a tab");
    assert.equal(sent.length, 2);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ControlServer: 값 없는 --tab 거절, 중복 워크스페이스 이름은 ambiguous, 새 탭 프롬프트 실패는 send_failed, --activate 는 활성화", async () => {
  const { deps, calls, model } = fakeDeps();
  const srv = new ControlServer(deps, join(mkdtempSync(join(tmpdir(), "wb-ctl-")), "c.sock"));
  const d = (m: string, p: Record<string, unknown> = {}) => srv.dispatch(m, p) as Promise<Record<string, unknown>>;
  await assert.rejects(d("tab.close", { tab: true }), /--tab 값이 필요합니다/, "플래그만 있는 --tab 은 active 로 보지 않는다");
  await assert.rejects(d("tab.send", { tab: "t1", text: true }), /--text 값이 필요합니다/);
  assert.equal((await d("tab.close", {})).closed, "t1", "생략은 active");
  (model.workspaces as { id: string; name: string; path: string }[]).push({ id: "w2", name: "dev", path: "/tmp/dev2" });
  await assert.rejects(d("tab.list", { workspace: "dev" }), /여러 개/);
  assert.equal(((await d("tab.list", { workspace: "/tmp/dev2" })).tabs as unknown[]).length, 0, "경로로는 고를 수 있다");
  (model.workspaces as { id: string; name: string; path: string }[]).push({ id: "w3", name: "nopath", path: "" });
  await assert.rejects(d("tab.new", { workspace: "w3", prompt: "x" }), /작업 경로가 필요/, "cwd 없이 프롬프트를 보내려 하면 만들기 전에 거절");
  const before = calls.filter((c) => c.startsWith("createTab")).length;
  assert.equal(calls.filter((c) => c.startsWith("createTab")).length, before);
  deps.send = async () => ({ ok: false, error: "작업 경로를 먼저 정하세요." });
  await assert.rejects(d("tab.new", { workspace: "w1", prompt: "x" }), (e: Error & { code: string; data?: { tabId: string } }) => e.code === "send_failed" && e.data?.tabId === "t4");
  await d("tab.new", { workspace: "w1", activate: true });
  assert.equal(model.activeTabId, "t4");
  // --ws 가 없으면 화면의 탭이 아니라 부른 탭의 워크스페이스에 만든다
  (model.tabs as unknown[]).push({ id: "t5", workspaceId: "w2", title: null, provider: "codex", policy: "ask", sessionId: null, createdAt: 5, updatedAt: 5, open: true });
  deps.linkAgentTab = (child, parent) => { calls.push(`linkAgentTab ${child} ${parent}`); };
  await d("tab.new", { caller: "t5" });
  assert.equal(calls.some(c => c.startsWith('linkAgentTab')), false, '일반 탭은 호출자의 워커로 연결하지 않는다');
  assert.equal(calls.filter((c) => c.startsWith("createTab")).at(-1), "createTab w2");
  const linked = calls.filter(c => c.startsWith('linkAgentTab')).length;
  await d("tab.new", { caller: "없는-탭" });
  assert.equal(calls.filter(c => c.startsWith('linkAgentTab')).length, linked);
  assert.equal(calls.filter((c) => c.startsWith("createTab")).at(-1), "createTab w1", "부른 탭을 못 찾으면 화면의 탭 기준");
  await d("tab.new", { workspace: "w3", caller: "t5" });
  assert.equal(calls.filter((c) => c.startsWith("createTab")).at(-1), "createTab w3", "--ws 가 부른 탭보다 먼저");
  model.activeTabId = null;
  await d("tab.new", {});
  assert.equal(calls.filter((c) => c.startsWith("createTab")).at(-1), "createTab w1", "둘 다 없으면 첫 워크스페이스");
});

test("CLI 새 탭: 일반·인수 탭은 독립, 명시적 부모만 워커 연결, 잘못된 부모는 생성 전에 거절", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sudal-tab-parent-"));
  const sock = process.platform === "win32" ? controlPipeName(dir) : join(dir, "c.sock");
  const { deps, calls, model } = fakeDeps();
  model.workspaces.push({ id: "other", name: "other", path: "/tmp/other", addedAt: 1, lastUsedAt: 1 });
  model.tabs.push({ ...model.tabs[0], id: "other-parent", workspaceId: "other", title: "다른 부모" });
  deps.send = async () => ({ ok: true, queued: false });
  deps.linkAgentTab = (child, parent) => { calls.push(`linkAgentTab ${child} ${parent}`); };
  const srv = new ControlServer(deps, sock);
  await srv.start();
  const run = (args: string[], self = "t2") => promisify(execFile)(process.execPath, ["cli/sudal.cjs", "tab", "new", ...args], {
    cwd: process.cwd(), env: { ...process.env, SUDAL_SOCKET: sock, SUDAL_TAB_ID: self }, timeout: 10000,
  });
  try {
    await run([]);
    await run(["--title", "인수 탭", "--prompt", "이 대화를 이어받아 줘"]);
    assert.equal(calls.some(c => c.startsWith("linkAgentTab")), false);
    assert.equal(calls.filter(c => c.startsWith("activate")).at(-1), "activate t1", "화면을 빼앗지 않는다");
    await run(["--parent", "self", "--prompt", "위임한 작업"]);
    assert.equal(calls.filter(c => c.startsWith("linkAgentTab")).at(-1), "linkAgentTab t4 t2", "self는 active와 다르다");
    await run(["--parent", "auth 버그"]);
    assert.equal(calls.filter(c => c.startsWith("linkAgentTab")).at(-1), "linkAgentTab t4 t1", "제목 선택자를 지원한다");
    await run(["--parent", "active"], "");
    assert.equal(calls.filter(c => c.startsWith("linkAgentTab")).at(-1), "linkAgentTab t4 t1", "탭 밖에서도 명시적으로 연결한다");
    const beforeMismatch = calls.length;
    await assert.rejects(run(["--ws", "other", "--parent", "self", "--cwd", process.cwd(), "--prompt", "위임한 작업"]),
      (error: Error & { stdout?: string }) => JSON.parse(error.stdout ?? "{}").error?.code === "bad_request");
    await assert.rejects(run(["--parent", "other-parent"]),
      (error: Error & { stdout?: string }) => JSON.parse(error.stdout ?? "{}").error?.code === "bad_request");
    assert.equal(calls.length, beforeMismatch, "교차 워크스페이스 부모는 생성·신뢰 승인·전송 전에 거절한다");
    await run(["--ws", "other", "--parent", "other-parent"]);
    assert.equal(calls.filter(c => c.startsWith("linkAgentTab")).at(-1), "linkAgentTab t4 other-parent", "대상과 부모 워크스페이스가 같으면 호출자와 달라도 연결한다");
    for (const [args, self, code] of [
      [["--parent"], "t2", "bad_request"],
      [["--parent", "없는-탭"], "t2", "not_found"],
      [["--parent", "닫힌 탭"], "t2", "not_found"],
      [["--parent", "auth"], "t2", "ambiguous"],
      [["--parent", "self"], "", "no_self_tab"],
    ] as const) {
      const before = calls.length;
      await assert.rejects(run([...args], self), (error: Error & { stdout?: string }) => JSON.parse(error.stdout ?? "{}").error?.code === code);
      assert.equal(calls.length, before, "실패한 요청은 빈 탭이나 부모 연결을 남기지 않는다");
    }
    await assert.rejects(srv.dispatch("tab.new", { parent: true }), /parent/);
    await assert.rejects(srv.dispatch("tab.new", { parent: "" }), /parent/);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ControlServer: wait 는 남은 일(pending·limitWait)까지 보고, send --wait 는 그 메시지의 turn_result 를 기다린다", async () => {
  const { deps, pending, statuses } = fakeDeps();
  const srv = new ControlServer(deps, join(mkdtempSync(join(tmpdir(), "wb-ctl-")), "c.sock"));
  const d = (m: string, p: Record<string, unknown> = {}) => srv.dispatch(m, p) as Promise<Record<string, unknown>>;
  // 이미 끝난 탭은 즉시 satisfied
  const w0 = await d("tab.wait", { tab: "t1", timeoutMs: 100 });
  assert.equal((w0.wait as { satisfied: boolean; waitedMs: number }).satisfied, true);
  // 큐에 프롬프트가 남아 있으면 idle 이어도 아직
  pending.t1 = 1;
  const w1 = await d("tab.wait", { tab: "t1", timeoutMs: 300 });
  assert.equal((w1.wait as { satisfied: boolean }).satisfied, false);
  pending.t1 = 0;
  // send --wait: 상태가 idle 로 돌아와도 turn_result 가 없으면 아직 — pending 으로 보관된 프롬프트를 완료로 오판하지 않는다
  deps.send = async () => ({ ok: true, queued: false, pending: true });
  statuses.t1 = "idle";
  const s1 = await d("tab.send", { tab: "t1", text: "나중에", wait: true, timeoutMs: 400 });
  assert.equal((s1.wait as { satisfied: boolean }).satisfied, false);
  assert.equal(s1.reply, undefined);
});

test("tab.verify: 실행을 시작하고 --wait 면 끝난 결과(명령별 상태)를 돌려준다; read 에도 verify 블록", async () => {
  const { deps, calls } = fakeDeps();
  const server = new ControlServer(deps, join(mkdtempSync(join(tmpdir(), "wb-ctl-")), "c.sock"));
  const r = (await server.dispatch("tab.verify", { tab: "t1", commands: ["yarn typecheck", "yarn test"], wait: true, timeoutMs: 5000 })) as { runId: string; wait: { satisfied: boolean }; result: { status: string; commands: { cmd: string; status: string }[] } };
  assert.equal(r.runId, "r1");
  assert.equal(r.wait.satisfied, true);
  assert.equal(r.result.status, "passed");
  assert.deepEqual(r.result.commands.map((c) => [c.cmd, c.status]), [["yarn typecheck", "passed"], ["yarn test", "passed"]]);
  assert.ok(calls.some((c) => c === 'verify t1 ["yarn typecheck","yarn test"]'));
  const read = (await server.dispatch("tab.read", { tab: "t1", last: 1 })) as { blocks: { kind: string; head?: { sha: string } }[] };
  assert.equal(read.blocks[0].kind, "verify");
  assert.equal(read.blocks[0].head?.sha, "abc123");
  const a = (await server.dispatch("tab.verify.abort", { tab: "t1" })) as { aborted: boolean };
  assert.equal(a.aborted, true);
  await assert.rejects(server.dispatch("tab.verify", { tab: "t1", commands: "echo x" }), /commands/);
  await assert.rejects(server.dispatch("tab.verify", { tab: "t1", commands: [42] }), /commands/);
});

test("tab.fanout: providers 로 시작하고 --wait 면 변형별 결과를 돌려준다", async () => {
  const { deps, calls } = fakeDeps();
  const server = new ControlServer(deps, join(mkdtempSync(join(tmpdir(), "wb-ctl-")), "c.sock"));
  const r = (await server.dispatch("tab.fanout", { tab: "t1", prompt: "고쳐줘", providers: ["claude", "codex"], policy: "full", wait: true, timeoutMs: 5000 })) as { fanoutId: string; tabIds: string[]; wait: { satisfied: boolean }; result: { status: string; variants: { label: string; status: string; files: number }[] } };
  assert.equal(r.fanoutId, "fo1");
  assert.deepEqual(r.tabIds, ["f0", "f1"]);
  assert.equal(r.wait.satisfied, true);
  assert.equal(r.result.status, "done");
  assert.deepEqual(r.result.variants.map((v) => [v.label, v.status, v.files]), [["A", "done", 1], ["B", "done", 1]]);
  assert.ok(calls.includes("fanout t1 claude,codex full"));
  await server.dispatch("tab.fanout", { tab: "t1", prompt: "hello", providers: ["antigravity", { provider: "antigravity", model: "argon" }] });
  assert.ok(calls.some((call) => call.startsWith("fanout t1 agy,agy ")));
  await assert.rejects(server.dispatch("tab.fanout", { tab: "t1", prompt: "x" }), /providers/);
});

test("자기 탭은 기다릴 수 없다: 부른 탭(caller)과 대상이 같으면 self_wait, 보내기만 하는 것은 된다", async () => {
  const { deps, calls } = fakeDeps();
  const srv = new ControlServer(deps, join(mkdtempSync(join(tmpdir(), "wb-ctl-")), "c.sock"));
  const d = (m: string, p: Record<string, unknown> = {}) => srv.dispatch(m, p) as Promise<Record<string, unknown>>;
  await assert.rejects(d("tab.wait", { tab: "t1", caller: "t1" }), (e: { code?: string }) => e.code === "self_wait");
  await assert.rejects(d("tab.send", { tab: "t1", text: "x", wait: true, caller: "t1" }), (e: { code?: string }) => e.code === "self_wait");
  assert.equal(calls.some((c) => c.startsWith("send t1")), false, "막힌 요청은 보내지 않는다");
  // 다른 탭을 기다리는 것, 자기 탭에 기다리지 않고 보내는 것은 그대로 된다
  assert.equal(((await d("tab.wait", { tab: "t1", caller: "t2" })).wait as { satisfied: boolean }).satisfied, true);
  assert.equal(((await d("tab.send", { tab: "t1", text: "y", caller: "t1" })).send as { ok: boolean }).ok, true);
});

test("controlPipeName: 앱과 cli/sudal.cjs 가 같은 이름을 만든다(표기 차이는 무시)", () => {
  const cli = createRequire(import.meta.url)("../../cli/sudal.cjs") as { controlPipeName(u: string): string };
  for (const ud of ["C:\\Users\\a\\AppData\\Roaming\\Sudal", "C:\\Users\\김수달\\AppData\\Roaming\\Sudal Dev", "/Users/a/Library/Application Support/Sudal"]) {
    assert.equal(cli.controlPipeName(ud), controlPipeName(ud));
  }
  const name = controlPipeName("C:\\Users\\a\\AppData\\Roaming\\Sudal");
  assert.match(name, /^\\\\\.\\pipe\\sudal-[0-9a-f]{16}$/);
  assert.equal(controlPipeName("c:/users/a/appdata/roaming/sudal/"), name);
  assert.notEqual(controlPipeName("C:\\Users\\a\\AppData\\Roaming\\Sudal Dev"), name);
  assert.equal(isPipePath(name), true);
  assert.equal(isPipePath("/Users/a/Library/Application Support/Sudal/control.sock"), false);
});

test("에이전트 브라우저 조작: 화면에 알리고, 사람이 멈춰 두면 거절한다", async () => {
  const { deps } = fakeDeps();
  const seen: string[] = [];
  let paused = false;
  deps.browserActivity = (tabId, ev) => seen.push(`${tabId} ${ev.op} ${ev.phase} ${ev.detail}${ev.point ? ` @${ev.point.x},${ev.point.y}` : ""}`);
  deps.browserPaused = () => paused;
  deps.runInBrowser = async () => ({ ok: true, clicked: { selector: "#save", label: "저장", tag: "button", x: 40, y: 12 } });
  const srv = new ControlServer(deps, "unused");
  const d = (m: string, p: Record<string, unknown> = {}) => srv.dispatch(m, p) as Promise<Record<string, unknown>>;
  await d("browser.click", { tab: "t1", selector: "#save" });
  assert.deepEqual(seen, ["t1 click start #save", "t1 click done #save @40,12"]);
  // 입력값은 비밀번호일 수 있어 화면에 싣지 않는다 — 선택자만
  seen.length = 0;
  await d("browser.fill", { tab: "t1", selector: "#pw", value: "secret" });
  assert.ok(seen.every((s) => !s.includes("secret")) && seen[0] === "t1 fill start #pw");
  // 실패도 알린다
  seen.length = 0;
  deps.runInBrowser = async () => {
    throw new Error("없음");
  };
  await assert.rejects(d("browser.read", { tab: "t1" }), /없음/);
  assert.deepEqual(seen, ["t1 read start ", "t1 read error "]);
  // 멈춰 두면 아무것도 하지 않고 paused 로 거절한다. 여는 것(open)은 사람이 하는 것과 같아 막지 않는다
  paused = true;
  seen.length = 0;
  await assert.rejects(d("browser.read", { tab: "t1" }), (e: Error & { code?: string }) => e.code === "paused");
  assert.deepEqual(seen, []);
  await d("browser.open", { tab: "t1", url: "https://example.com" });
});


test("ControlServer: Antigravity CLI provider and alias configure the same adapter", async () => {
  const { deps, calls } = fakeDeps();
  const server = new ControlServer(deps, join(mkdtempSync(join(tmpdir(), "wb-agy-")), "c.sock"));
  for (const provider of ["antigravity", "agy"]) {
    const created = await server.dispatch("tab.new", { workspace: "dev", provider, model: "argon", prompt: "hello" }) as { tab: { id: string } };
    assert.ok(calls.includes(`configure ${created.tab.id} {"provider":"agy","model":"argon"}`));
    assert.ok(calls.includes(`send ${created.tab.id} hello`));
  }
});
