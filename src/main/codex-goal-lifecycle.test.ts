import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { SessionManager } from "./session-manager";
import { AppServerError } from "./codex-app-server";
import { Store } from "./persistence";
import { contextUsage, replaySession } from "@shared/session-state";

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(predicate: () => boolean) {
  const end = Date.now() + 5000;
  while (!predicate() && Date.now() < end) await wait(10);
  assert.ok(predicate(), "상태 변경을 제한 시간 안에 확인한다");
}

/** 실제 App Server의 자동 턴·알림 순서를 재현한다. 모델이나 사용자 계정을 호출하지 않는다. */
async function fixture(options: { warmReadMode?: "stale" | "exit" | "release" | "paused"; initializeDelay?: number; persist?: boolean; goalNotifications?: boolean; rejectRepeatedGoal?: boolean; goalReplyDelay?: number; steerCodex?: () => Promise<void> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sudal-codex-goals-"));
  const log = join(dir, "requests.jsonl");
  writeFileSync(log, "");
  const script = join(dir, "fake.cjs");
  writeFileSync(script, `#!/usr/bin/env node
const fs = require('node:fs');
const fixtureOptions = ${JSON.stringify(options)};
const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
const record = value => fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(value)+'\\n');
let goal = null, policy = {}, goalSetCalls = 0;
const skillReplies = [];
const started = id => { record({started:id,policy}); send({method:'turn/started',params:{threadId:'parent',turn:{id}}}); };
const completed = id => send({method:'turn/completed',params:{threadId:'parent',turn:{id,status:'completed'}}});
const finishGoal = () => { goal.status='complete'; if(fixtureOptions.goalNotifications !== false) send({method:'thread/goal/updated',params:{threadId:'parent',goal}}); };
require('node:readline').createInterface({input:process.stdin}).on('close',()=>process.exit(0)).on('line',line=>{
  const m = JSON.parse(line); if(m.id === undefined || !m.method) return;
  record(m);
  const reply = result => send({id:m.id,result});
  if(m.method === 'initialize' && fixtureOptions.initializeDelay) return setTimeout(()=>reply({}),fixtureOptions.initializeDelay);
  if(m.method === 'thread/start' || m.method === 'thread/resume') { policy=m.params; return reply({thread:{id:'parent'},model:'fixture'}); }
  if(m.method === 'thread/settings/update') {
    if(goal && fixtureOptions.rejectRepeatedGoal) {
      send({method:'thread/goal/updated',params:{threadId:'parent',goal}});
      send({method:'item/completed',params:{threadId:'parent',turnId:'goal-1',item:{type:'agentMessage',id:'old-progress',text:'Existing goal progress'}}});
    }
    if(goal?.objective === 'reject-policy' && m.params.approvalPolicy === 'untrusted') return send({id:m.id,error:{message:'fixture policy rejected'}});
    policy={...policy,...m.params}; return reply({});
  }
  if(m.method === 'thread/goal/set') {
    if(fixtureOptions.rejectRepeatedGoal && ++goalSetCalls === 2) return send({id:m.id,error:{message:'fixture repeated goal rejected'}});
    if(m.params.objective === 'FAIL') return send({id:m.id,error:{message:'fixture goal rejected'}});
    goal={...(goal || {objective:'',status:'active',tokenBudget:null,tokensUsed:0,timeUsedSeconds:0}),...m.params};
    if(fixtureOptions.goalNotifications !== false) send({method:'thread/goal/updated',params:{threadId:'parent',goal}});
    if(m.params.objective === 'late-response') {
      const oldGoal={...goal}; started('goal-1'); finishGoal(); completed('goal-1');
      record({goalReplyWaiting:true});
      return setTimeout(()=>reply({goal:oldGoal}),fixtureOptions.goalReplyDelay ?? 80);
    }
    reply({goal});
    if(m.params.objective) {
      started('goal-1');
      if(m.params.objective === 'complete') setTimeout(()=>{finishGoal(); completed('goal-1');},150);
      if(m.params.objective === 'exit') setTimeout(()=>process.exit(0),150);
      if(m.params.objective === 'exit-between') setTimeout(()=>{completed('goal-1'); setTimeout(()=>process.exit(0),150);},100);
      if(m.params.objective === 'late-status') setTimeout(()=>{completed('goal-1'); setTimeout(finishGoal,100);},100);
      if(m.params.objective === 'policy') setTimeout(()=>{completed('goal-1'); started('goal-2');},250);
      if(m.params.objective === 'continue') setTimeout(()=>{
        completed('goal-1');
        setTimeout(()=>{started('goal-2'); setTimeout(()=>{finishGoal(); completed('goal-2');},100);},150);
      },100);
    }
    return;
  }
  if(m.method === 'thread/goal/get') {
    if(goal === null && fixtureOptions.warmReadMode) {
      goal={objective:'warm fixture',status:fixtureOptions.warmReadMode === 'paused' ? 'paused' : 'active',tokenBudget:null,tokensUsed:0,timeUsedSeconds:0};
      if(fixtureOptions.warmReadMode === 'paused') return reply({goal});
      const oldGoal={...goal};
      send({method:'thread/goal/updated',params:{threadId:'parent',goal}}); started('warm-goal');
      record({warmReadWaiting:true});
      if(fixtureOptions.warmReadMode === 'exit') return setTimeout(()=>process.exit(0),80);
      if(fixtureOptions.warmReadMode === 'release') return setTimeout(()=>reply({goal:oldGoal}),250);
      finishGoal(); completed('warm-goal');
      return setTimeout(()=>reply({goal:oldGoal}),80);
    }
    return reply({goal});
  }
  if(m.method === 'turn/steer' && goal?.objective === 'steer-next' && m.params.expectedTurnId === 'goal-1') {
    completed('goal-1'); started('goal-2');
    return send({id:m.id,error:{message:'previous turn ended'}});
  }
  if(m.method === 'skills/list' && goal?.objective === 'cancel-steer') {
    skillReplies.push(reply);
    return;
  }
  if(m.method === 'turn/interrupt' && skillReplies.length) {
    reply({});
    for(const respond of skillReplies.splice(0)) respond({data:[]});
    return setTimeout(()=>completed('goal-1'),100);
  }
  if(m.method === 'turn/start') {
    reply({turn:{id:'user-turn'}}); started('user-turn');
    send({method:'thread/tokenUsage/updated',params:{threadId:'parent',tokenUsage:{last:{inputTokens:100,outputTokens:10,cachedInputTokens:0}}}});
    return setTimeout(()=>completed('user-turn'),20);
  }
  if(m.method === 'review/start' || m.method === 'thread/compact/start') {
    const review=m.method === 'review/start'; reply({turn:{id:'native-turn'}}); started('native-turn');
    const item=review ? {type:'exitedReviewMode',id:'review-result',review:'[P1] Fixture review finding'} : {type:'contextCompaction',id:'compact-result'};
    send({method:'item/completed',params:{threadId:'parent',turnId:'native-turn',item}});
    return setTimeout(()=>completed('native-turn'),20);
  }
  if(m.method === 'turn/interrupt') { reply({}); completed('goal-1'); return; }
  reply({});
});
`);
  let executable = script;
  if (process.platform === "win32") {
    executable = join(dir, "codex.cmd");
    writeFileSync(executable, '@echo off\r\nnode "%~dp0\\fake.cjs" %*\r\n');
  } else await chmod(script, 0o755);
  const snapshots: { tabId: string; status: string }[] = [];
  const store = options.persist ? new Store(dir) : undefined;
  const manager = new SessionManager({ emit() {}, store, steerCodex: options.steerCodex, maxConcurrent: 1, onSnapshot(_tabId, snapshot) { snapshots.push(snapshot); },
    resolveConfig: () => ({ provider: "codex", cwd: dir, policy: "full" }),
    codexRuntime: async () => { await wait(30); return { codexPath: executable, env: { ...process.env } as Record<string, string> }; },
    claudeRuntime: async () => { throw new Error("Claude must not be called"); },
  });
  const logs = (): Record<string, any>[] => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const cleanup = async () => {
    manager.shutdown();
    store?.flush();
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith("sudal-codex-goals-"));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  const send = (tab: string) => manager.send(tab, "queued prompt", [], { type: "user_message", id: tab, ts: Date.now(), text: "queued prompt" });
  const followUp = (text: string) => manager.send("a", text, [], { type: "user_message", id: text, ts: Date.now(), text }, { steerIfBusy: true });
  return { manager, logs, cleanup, send, followUp, snapshots, store };
}

test("목표의 이전 턴이 추가 지시를 거절해도 이어진 턴은 직접 전송을 받는다", async () => {
  const { manager, logs, cleanup, followUp } = await fixture();
  try {
    await manager.codexControl("a", "goal", "steer-next");
    await until(() => manager.snapshot("a").canSteer);
    await followUp("이전 턴");
    await until(() => logs().some(r => r.started === "goal-2") && manager.snapshot("a").canSteerQueued);
    const [first] = manager.snapshot("a").pendingPrompts;
    assert.equal(first.text, "이전 턴");
    assert.equal(manager.queueRemove("a", first.id).canSteer, true);
    await followUp("새 턴");
    await until(() => !manager.snapshot("a").pendingPrompts.length);
    assert.deepEqual(logs().filter(r => r.method === "turn/steer").map(r => r.params.expectedTurnId), ["goal-1", "goal-2"]);
  } finally { await cleanup(); }
});

test("목표 턴이 스킬 목록을 읽는 중에 사용자가 중단하면 추가 전송을 취소한다", async () => {
  const { manager, logs, cleanup, followUp } = await fixture();
  try {
    await manager.codexControl("a", "goal", "cancel-steer");
    await until(() => manager.snapshot("a").canSteer);
    await followUp("$test-skill 확인해");
    await until(() => logs().some(r => r.method === "skills/list"));
    manager.abort("a");
    await until(() => manager.events("a").some(e => e.type === "turn_result"));
    assert.ok(!logs().some(r => r.method === "turn/steer"));
    assert.deepEqual(manager.snapshot("a").pendingPrompts, []);
  } finally { await cleanup(); }
});

/** 첫 턴이 끝나도 turn/steer 응답은 테스트에서 직접 결정한다. */
async function pendingSteer() {
  let reject!: (reason: Error) => void;
  const result = await fixture({
    persist: true,
    steerCodex: () => new Promise<void>((_, fail) => { reject = fail; }),
  });
  const { manager, send, followUp } = result;
  try {
    await send("a");
    await followUp("첫째");
    await followUp("둘째");
    await until(() => !manager.isBusy("a"));
    assert.equal(manager.snapshot("a").pendingPrompts[0].sending, true);
    return { ...result, reject };
  } catch (e) { await result.cleanup(); throw e; }
}

test("종료와 겹친 추가 지시가 거절되면 다음 턴에서 입력한 지시까지 순서대로 보낸다", async () => {
  const { manager, cleanup, logs, reject, followUp } = await pendingSteer();
  try {
    reject(new Error("turn ended"));
    await until(() => manager.isBusy("a"));
    await followUp("셋째");
    await until(() => !manager.isBusy("a"));
    assert.deepEqual(logs().filter(r => r.method === "turn/start").map(r => r.params.input[0].text),
      ["queued prompt", "첫째", "둘째", "셋째"]);
  } finally { await cleanup(); }
});

test("확인 응답이 없으면 탭을 다시 열어도 중복 실행하지 않고 사용자가 직접 보낼 수 있다", async () => {
  const { manager, cleanup, logs, reject, send, store } = await pendingSteer();
  try {
    assert.equal(store!.loadPromptQueue("a")[0].hold, "unconfirmed");
    reject(new AppServerError("no_response", "timeout", "turn/steer"));
    await until(() => manager.snapshot("a").pendingPrompts[0]?.hold === "unconfirmed");
    manager.release("a");
    assert.equal(manager.snapshot("a").pendingPrompts[0].hold, "unconfirmed");
    await send("a");
    await until(() => !manager.isBusy("a"));
    assert.equal(logs().filter(r => r.method === "turn/start").length, 2);
    manager.queueSendNext("a");
    await until(() => !manager.isBusy("a"));
    assert.deepEqual(logs().filter(r => r.method === "turn/start").slice(2).map(r => r.params.input[0].text), ["첫째", "둘째"]);
  } finally { await cleanup(); }
});

for (const change of ["cwd", "inheritCwd", "provider", "switchProvider"] as const) {
  test(`전송 확인 전에 ${change} 변경 시 새 환경으로 지시를 자동 전달하지 않는다`, async () => {
    const { manager, cleanup, reject, store } = await pendingSteer();
    try {
      if (change === "cwd") manager.configure("a", { cwd: tmpdir() });
      if (change === "inheritCwd") manager.inheritCwd("a", tmpdir());
      if (change === "provider") manager.configure("a", { provider: "claude" });
      if (change === "switchProvider") manager.switchProvider("a", { provider: "claude", preserveContext: false });
      reject(new AppServerError("exited", "closed"));
      await wait(0);
      const snapshot = manager.snapshot("a");
      assert.equal(snapshot.status, "idle");
      assert.deepEqual(snapshot.pendingPrompts.map(p => p.hold), ["contextChanged", "contextChanged"]);
      assert.ok(store!.loadPromptQueue("a").every(p => p.hold === "contextChanged"));
      assert.deepEqual(manager.events("a").flatMap(e => e.type === "user_message" ? [e.text] : []), ["queued prompt"]);
    } finally { await cleanup(); }
  });
}

for (const goalNotifications of [true, false]) {
  test(`목표 작업은 자동 턴 앞에 한 번 기록되고 다시 열어도 남는다 (목표 알림 ${goalNotifications ? "있음" : "없음"})`, async () => {
    const { manager, logs, cleanup, store } = await fixture({ persist: true, goalNotifications });
    try {
      await manager.codexControl("a", "goal", "late-response");
      await until(() => !manager.isBusy("a"));
      const events = manager.events("a");
      const goalIndex = events.findIndex(event => event.type === "user_message" && event.text === "/goal late-response");
      const resultIndex = events.findIndex(event => event.type === "turn_result");
      assert.ok(goalIndex >= 0 && goalIndex < resultIndex);
      assert.ok(events[goalIndex].ts <= events[resultIndex].ts, "RPC 응답이 늦어도 사용자 요청 시각을 유지한다");
      await manager.codexControl("a", "goal", "status");
      await manager.codexControl("a", "goal", "clear");
      assert.equal(manager.snapshot("a").codexGoal, null);
      manager.release("a");
      const reloaded = replaySession(manager.events("a"));
      assert.deepEqual(reloaded.blocks.filter(block => block.kind === "user").map(block => block.text), ["/goal late-response"]);
      assert.equal(store!.readEvents("a").filter(event => event.type === "user_message").length, 1);
      assert.equal(logs().filter(row => row.method === "turn/start").length, 0);
    } finally { await cleanup(); }
  });
}

test("목표 응답을 기다리다 닫은 탭의 이벤트를 다시 연 탭에 반영하지 않는다", async () => {
  const { manager, logs, cleanup } = await fixture({ persist: true, goalReplyDelay: 5000 });
  try {
    const oldRequest = assert.rejects(manager.codexControl("a", "goal", "late-response"));
    await until(() => logs().some(row => row.goalReplyWaiting));
    manager.release("a");
    await manager.codexControl("a", "goal", "complete");
    await oldRequest;
    await until(() => !manager.isBusy("a") && manager.snapshot("a").codexGoal?.status === "complete");
    const events = manager.events("a");
    assert.deepEqual(events.filter(event => event.type === "user_message").map(event => event.text), ["/goal complete"]);
    assert.equal(events.filter(event => event.type === "turn_result").length, 1);
  } finally { await cleanup(); }
});

test("기존 목표의 진행 알림이 와도 거절된 동일 목표 요청은 기록하지 않는다", async () => {
  const { manager, cleanup, store } = await fixture({ persist: true, rejectRepeatedGoal: true });
  try {
    await manager.codexControl("a", "goal", "repeat goal");
    await until(() => manager.isBusy("a"));
    await assert.rejects(manager.codexControl("a", "goal", "repeat goal"), /repeated goal rejected/);
    const events = manager.events("a");
    assert.deepEqual(events.filter(event => event.type === "user_message").map(event => event.text), ["/goal repeat goal"]);
    assert.ok(events.some(event => event.type === "assistant_text" && event.text === "Existing goal progress"), "실패를 기다리는 동안 도착한 기존 작업의 이벤트도 유지한다");
    assert.equal(store!.readEvents("a").filter(event => event.type === "user_message").length, 1);
  } finally { await cleanup(); }
});

test("목표 변경 알림 없이 성공 응답만 와도 작업 내용을 한 번 기록한다", async () => {
  const { manager, cleanup } = await fixture({ goalNotifications: false });
  try {
    await manager.codexControl("a", "goal", "hold");
    assert.deepEqual(manager.events("a").filter(event => event.type === "user_message").map(event => event.text), ["/goal hold"]);
    await manager.codexControl("a", "goal", "status");
    assert.equal(manager.events("a").filter(event => event.type === "user_message").length, 1);
  } finally { await cleanup(); }
});

test("자동 목표 완료 후 같은 탭의 메시지와 다른 탭의 실행 대기열을 모두 진행한다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    await manager.codexControl("a", "goal", "complete");
    await until(() => manager.isBusy("a"));
    const result = await send("a");
    assert.equal(result.ok && result.pending, true);
    await send("b");
    assert.equal(manager.snapshot("b").status, "queued");
    await until(() => logs().filter(row => row.method === "turn/start").length === 2 && !manager.isBusy("a") && !manager.isBusy("b"));
    assert.equal(manager.snapshot("a").pendingPrompts.length, 0);
    assert.equal(manager.snapshot("b").status, "idle");
  } finally { await cleanup(); }
});

test("목표를 동시에 시작해도 실행 상한을 지키고 거절된 요청은 서버로 보내지 않는다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    const results = await Promise.allSettled([manager.codexControl("a", "goal", "hold A"), manager.codexControl("b", "goal", "hold B")]);
    assert.deepEqual(results.map(result => result.status), ["fulfilled", "rejected"]);
    await until(() => manager.isBusy("a"));
    assert.equal(manager.snapshot("b").status, "idle");
    await send("b");
    assert.equal(manager.snapshot("b").status, "queued");
    await assert.rejects(manager.codexControl("b", "goal", "queued goal"));
    assert.equal(logs().filter(row => row.method === "thread/goal/set" && row.params.objective).length, 1);
  } finally { await cleanup(); }
});

test("자동 목표의 턴 사이에도 자리를 유지하고 완료하면 대기 탭을 실행한다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    await manager.codexControl("a", "goal", "continue");
    await send("b");
    await until(() => manager.snapshot("a").status === "idle");
    assert.equal(manager.snapshot("a").codexGoal?.status, "active");
    assert.equal(manager.hasActiveWork("a"), true, "자동 검증은 목표의 턴 사이를 유휴 작업 경로로 취급하지 않는다");
    assert.equal(manager.snapshot("b").status, "queued");
    await assert.rejects(manager.codexControl("c", "goal", "hold C"));
    await until(() => manager.snapshot("a").codexGoal?.status === "complete" && logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
  } finally { await cleanup(); }
});

test("목표 시작에 실패하면 예약한 실행 자리를 해제한다", async () => {
  const { manager, cleanup } = await fixture();
  try {
    await assert.rejects(manager.codexControl("a", "goal", "FAIL"), /fixture goal rejected/);
    await manager.codexControl("b", "goal", "hold B");
    await until(() => manager.isBusy("b"));
  } finally { await cleanup(); }
});

test("목표 완료 알림이 턴 종료 뒤에 와도 대기 탭을 진행한다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    await manager.codexControl("a", "goal", "late-status");
    await send("b");
    await until(() => manager.snapshot("a").codexGoal?.status === "complete" && logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
  } finally { await cleanup(); }
});

test("늦은 목표 RPC 응답이 최신 완료 알림을 active로 되돌리지 않는다", async () => {
  const { manager, cleanup } = await fixture();
  try {
    const result = await manager.codexControl("a", "goal", "late-response");
    assert.equal(result.goal?.status, "complete");
    assert.equal(manager.snapshot("a").codexGoal?.status, "complete");
    await manager.codexControl("b", "goal", "hold B");
  } finally { await cleanup(); }
});

test("엄격하게 바꾼 권한이 다음 자동 목표 턴의 서버 설정에도 반영된다", async () => {
  const { manager, logs, cleanup } = await fixture();
  try {
    await manager.codexControl("a", "goal", "policy");
    manager.configure("a", { policy: "ask" });
    await until(() => logs().some(row => row.started === "goal-2"));
    const second = logs().find(row => row.started === "goal-2")!;
    assert.equal(second.policy.approvalPolicy, "untrusted");
    assert.equal(second.policy.sandboxPolicy.type, "readOnly");
    assert.equal(second.policy.approvalsReviewer, "user");
  } finally { await cleanup(); }
});

test("서버가 권한 변경을 거절하면 자동 목표를 이전 권한으로 계속 실행하지 않는다", async () => {
  const { manager, cleanup } = await fixture();
  try {
    await manager.codexControl("a", "goal", "reject-policy");
    manager.configure("a", { policy: "ask" });
    await until(() => manager.events("a").some(event => event.type === "error" && event.msg?.key === "session.msg.codexControl.policyUpdateFailed"));
    assert.equal(manager.snapshot("a").codexGoal, null);
    assert.equal(manager.snapshot("a").status, "error");
    await manager.codexControl("b", "goal", "hold B");
  } finally { await cleanup(); }
});

for (const instructions of ["", "이번 변경의 동시성과 오류 처리를 검토해줘"]) {
  test(`네이티브 리뷰의 요청·결과를 순서대로 저장한다 (${instructions ? "추가 지시" : "기본 리뷰"})`, async () => {
    const { manager, logs, cleanup } = await fixture({ persist: true });
    try {
      await manager.codexControl("a", "review", instructions);
      await until(() => logs().some(row => row.method === "review/start") && !manager.isBusy("a"));
      const replay = replaySession(manager.events("a"));
      const requestText = instructions ? `/review ${instructions}` : "/review";
      assert.deepEqual(replay.blocks.filter(block => block.kind === "user").map(block => block.text), [requestText]);
      const requestIndex = replay.blocks.findIndex(block => block.kind === "user");
      const resultIndex = replay.blocks.findIndex(block => block.kind === "text" && block.text === "[P1] Fixture review finding");
      assert.ok(requestIndex >= 0 && resultIndex > requestIndex, "사용자 요청이 검토 결과보다 먼저 보인다");
      const reviews = logs().filter(row => row.method === "review/start");
      assert.equal(reviews.length, 1, "기록을 남겨도 검토를 중복 실행하지 않는다");
      assert.deepEqual(reviews[0].params.target, instructions ? { type: "custom", instructions } : { type: "uncommittedChanges" });
      assert.equal(logs().filter(row => row.method === "turn/start").length, 0);
      manager.release("a");
      assert.deepEqual(replaySession(manager.events("a")).blocks.filter(block => block.kind === "user").map(block => block.text), [requestText]);
    } finally { await cleanup(); }
  });
}

test("실행 중 거절된 리뷰 요청은 채팅 기록에 추가하지 않는다", async () => {
  const { manager, cleanup } = await fixture();
  try {
    await manager.codexControl("a", "goal", "hold");
    await until(() => manager.isBusy("a"));
    await assert.rejects(manager.codexControl("a", "review", "동시 실행 검토"));
    assert.deepEqual(manager.events("a").filter(event => event.type === "user_message").map(event => event.text), ["/goal hold"]);
  } finally { await cleanup(); }
});

test("네이티브 압축 완료 후 경계를 남기고 이전 컨텍스트 게이지를 비운다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    await send("a");
    await until(() => logs().some(row => row.method === "turn/start") && !manager.isBusy("a"));
    assert.equal(contextUsage(replaySession(manager.events("a")))?.used, 100);
    await manager.codexControl("a", "compact", "");
    await until(() => logs().some(row => row.method === "thread/compact/start") && !manager.isBusy("a"));
    const replay = replaySession(manager.events("a"));
    assert.equal(contextUsage(replay), null);
    const marker = replay.blocks.find(block => block.kind === "compacted");
    assert.equal(marker?.kind === "compacted" && marker.trigger, "manual");
    assert.equal(marker?.kind === "compacted" && marker.preTokens, undefined);
  } finally { await cleanup(); }
});

test("실행 중인 목표 탭을 닫으면 다른 탭의 대기열을 진행한다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    await manager.codexControl("a", "goal", "hold A");
    await send("b");
    assert.equal(manager.snapshot("b").status, "queued");
    manager.release("a");
    await until(() => logs().filter(row => row.method === "turn/start").length === 1 && !manager.isBusy("b"));
    assert.equal(manager.snapshot("b").status, "idle");
  } finally { await cleanup(); }
});

test("자동 목표의 서버가 종료되면 실행 예약을 해제하고 같은 탭의 대기 지시는 보존한다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    await manager.codexControl("a", "goal", "exit");
    await until(() => manager.isBusy("a"));
    const pending = await send("a");
    assert.equal(pending.ok && pending.pending, true);
    await send("b");
    assert.equal(manager.snapshot("b").status, "queued");
    await until(() => manager.snapshot("a").status === "error" && logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
    assert.equal(manager.snapshot("a").codexGoal, null);
    assert.equal(manager.snapshot("a").pendingPrompts.length, 1);
    assert.equal(logs().filter(row => row.method === "turn/start").length, 1);
  } finally { await cleanup(); }
});

test("자동 턴 사이에 서버가 종료돼도 오류를 알리고 다른 탭의 대기열을 진행한다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    await manager.codexControl("a", "goal", "exit-between");
    await send("b");
    await until(() => manager.snapshot("a").status === "idle");
    assert.equal(manager.snapshot("a").codexGoal?.status, "active");
    await until(() => manager.snapshot("a").status === "error" && logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
    assert.equal(manager.snapshot("a").codexGoal, null);
  } finally { await cleanup(); }
});

test("예열의 늦은 목표 조회가 최신 완료 알림을 active로 되돌리지 않는다", async () => {
  const { manager, logs, cleanup, send } = await fixture({ warmReadMode: "stale" });
  try {
    await manager.warm("a");
    assert.equal(manager.snapshot("a").codexGoal?.status, "complete");
    await send("b");
    await until(() => logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
  } finally { await cleanup(); }
});

test("예열 조회 중 서버가 종료돼도 목표를 되살리거나 실행 자리를 남기지 않는다", async () => {
  const { manager, logs, cleanup, send } = await fixture({ warmReadMode: "exit" });
  try {
    await manager.warm("a");
    assert.equal(manager.snapshot("a").status, "error");
    assert.equal(manager.snapshot("a").codexGoal, null);
    await send("b");
    await until(() => logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
  } finally { await cleanup(); }
});

test("예열 조회 중 닫은 탭에는 늦은 스냅샷을 보내지 않는다", async () => {
  const { manager, logs, cleanup, snapshots, send } = await fixture({ warmReadMode: "release" });
  try {
    const warming = manager.warm("a");
    await until(() => logs().some(row => row.warmReadWaiting));
    await send("b");
    manager.release("a");
    const before = snapshots.filter(snapshot => snapshot.tabId === "a").length;
    await warming;
    await until(() => logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
    assert.equal(snapshots.filter(snapshot => snapshot.tabId === "a").length, before);
  } finally { await cleanup(); }
});

test("예열은 새 알림이 없으면 조회된 일시정지 목표를 정상 복원한다", async () => {
  const { manager, logs, cleanup, send } = await fixture({ warmReadMode: "paused" });
  try {
    await manager.warm("a");
    assert.equal(manager.snapshot("a").codexGoal?.status, "paused");
    await send("b");
    await until(() => logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
  } finally { await cleanup(); }
});

test("CLI 탐색 중 닫은 탭에서는 목표를 시작하지 않는다", async () => {
  const { manager, logs, cleanup, send } = await fixture();
  try {
    const pending = assert.rejects(manager.codexControl("a", "goal", "closed goal"));
    manager.release("a");
    await pending;
    await send("b");
    await until(() => logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
    assert.equal(logs().filter(row => row.method === "thread/goal/set").length, 0);
  } finally { await cleanup(); }
});

test("App Server 초기화 중 닫은 탭은 시작 후 정리하고 SDK 폴백을 오염시키지 않는다", async () => {
  const { manager, logs, cleanup, send } = await fixture({ initializeDelay: 150 });
  try {
    const pending = assert.rejects(manager.codexControl("a", "goal", "closed goal"));
    await until(() => logs().some(row => row.method === "initialize"));
    manager.release("a");
    await pending;
    await send("b");
    await until(() => logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
    assert.equal(logs().filter(row => row.method === "thread/goal/set").length, 0);
    await manager.codexControl("b", "goal", "hold B");
  } finally { await cleanup(); }
});

test("초기화 중 닫았다가 같은 탭을 다시 열어도 이전 연결의 정리가 새 목표를 닫지 않는다", async () => {
  const { manager, logs, cleanup } = await fixture({ initializeDelay: 150 });
  try {
    const old = assert.rejects(manager.codexControl("a", "goal", "old goal"));
    await until(() => logs().some(row => row.method === "initialize"));
    manager.release("a");
    const current = manager.codexControl("a", "goal", "new goal");
    await old;
    await current;
    await until(() => manager.isBusy("a"));
    assert.deepEqual(logs().filter(row => row.method === "thread/goal/set").map(row => row.params.objective), ["new goal"]);
    assert.equal(manager.snapshot("a").codexGoal?.objective, "new goal");
  } finally { await cleanup(); }
});

test("CLI 탐색 중 닫은 탭에서는 늦은 예열도 시작하지 않는다", async () => {
  const { manager, logs, cleanup, send } = await fixture({ warmReadMode: "stale" });
  try {
    const warming = manager.warm("a");
    manager.release("a");
    await warming;
    await send("b");
    await until(() => logs().some(row => row.method === "turn/start") && !manager.isBusy("b"));
    assert.equal(logs().filter(row => row.method === "initialize").length, 1);
    assert.equal(logs().filter(row => row.method === "thread/goal/get").length, 0);
  } finally { await cleanup(); }
});

test("앱 종료 시 아직 초기화 중인 App Server도 정리해 목표를 시작하지 않는다", async () => {
  const { manager, logs, cleanup } = await fixture({ initializeDelay: 150 });
  try {
    const pending = assert.rejects(manager.codexControl("a", "goal", "closed goal"));
    await until(() => logs().some(row => row.method === "initialize"));
    manager.shutdown();
    await pending;
    assert.equal(logs().filter(row => row.method === "thread/goal/set").length, 0);
  } finally { await cleanup(); }
});
