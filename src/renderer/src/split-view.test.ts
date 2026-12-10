import { test } from "node:test";
import assert from "node:assert/strict";
import { hydrateKv } from "./kv-store";
import { adjacentChatPane, canOpenSplit, loadSplit, openSplit, pruneSplit, saveSplit, syncActive } from "./split-view";

test("분할 화면에 탭을 네 개까지 추가하고, 이미 보이는 탭은 포커스만 옮긴다", () => {
  const two = { tabs: ["a", "b"], focusedId: "b" };
  const three = { tabs: ["a", "b", "c"], focusedId: "c" };
  const four = { tabs: ["a", "b", "c", "d"], focusedId: "d" };
  assert.deepEqual(openSplit(null, "a", "b"), two);
  assert.equal(openSplit(null, "a", "a"), null);
  assert.equal(openSplit(null, null, "b"), null);
  assert.deepEqual(openSplit(two, "b", "c"), three);
  assert.deepEqual(openSplit(three, "c", "d"), four);
  assert.equal(openSplit(four, "d", "e"), four);
  assert.equal(canOpenSplit(four.tabs, "e"), false);
  assert.equal(canOpenSplit(four.tabs, "a"), true);
  assert.deepEqual(openSplit(four, "d", "a"), { ...four, focusedId: "a" });
});

test("탭 선택은 포커스된 칸만 바꾸며, 보이는 탭을 다시 선택하면 배치는 유지된다", () => {
  const state = { tabs: ["a", "b", "c", "d"], focusedId: "c" };
  assert.equal(syncActive(state, "c"), state);
  assert.deepEqual(syncActive(state, "d"), { ...state, focusedId: "d" });
  assert.deepEqual(syncActive(state, "e"), { tabs: ["a", "b", "e", "d"], focusedId: "e" });
});

test("닫힌 탭만 빼고 남은 칸의 포커스와 순서를 보존한다", () => {
  const four = { tabs: ["a", "b", "c", "d"], focusedId: "c" };
  assert.deepEqual(pruneSplit(four, ["a", "b", "c", "d", "e"]), { state: four });
  assert.deepEqual(pruneSplit(four, ["a", "b", "c"]), {
    state: { tabs: ["a", "b", "c"], focusedId: "c" }, keep: "c",
  });
  assert.deepEqual(pruneSplit(four, ["a", "b", "d", "e"]), {
    state: { tabs: ["a", "b", "d"], focusedId: "d" }, keep: "d",
  });
  assert.deepEqual(pruneSplit(four, ["a", "e"]), { state: null, keep: "a" });
  assert.equal(pruneSplit(four, ["e"]).state, null);
});

test("방향키는 실제 배치의 이웃 칸으로만 이동한다", () => {
  assert.equal(adjacentChatPane(0, 2, "ArrowRight"), 1);
  assert.equal(adjacentChatPane(0, 2, "ArrowDown"), undefined);
  assert.equal(adjacentChatPane(0, 3, "ArrowDown"), 2);
  assert.equal(adjacentChatPane(1, 3, "ArrowDown"), undefined);
  assert.equal(adjacentChatPane(2, 3, "ArrowRight"), 1);
  assert.equal(adjacentChatPane(3, 4, "ArrowUp"), 1);
  assert.equal(adjacentChatPane(3, 4, "ArrowLeft"), 2);
  assert.equal(adjacentChatPane(3, 4, "ArrowRight"), undefined);
});

test("네 칸 배치와 두 축 비율을 저장하고, 기존 좌우 배치도 복원한다", () => {
  const state = { tabs: ["a", "b", "c", "d"], focusedId: "d" };
  hydrateKv({}, () => {});
  saveSplit(state, 63.4, 46.7);
  assert.deepEqual(loadSplit(state.tabs, "d"), { state, ratio: 63, rowRatio: 47 });
  assert.deepEqual(loadSplit(state.tabs, "a").state, { ...state, focusedId: "a" });
  assert.deepEqual(loadSplit([...state.tabs, "e"], "e").state, { tabs: ["a", "b", "c", "e"], focusedId: "e" });
  assert.deepEqual(loadSplit(["a", "b", "c", "e"], "e").state, { tabs: ["a", "b", "c"], focusedId: "c" });
  assert.equal(loadSplit(["a"], "a").state, null);
  saveSplit(null, 50, 50);
  assert.equal(loadSplit(state.tabs, "a").state, null);

  hydrateKv({ "chat.split": JSON.stringify({ left: "a", right: "b", focused: 1, ratio: 99 }) }, () => {});
  assert.deepEqual(loadSplit(["a", "b"], null), { state: { tabs: ["a", "b"], focusedId: "b" }, ratio: 80, rowRatio: 50 });
  assert.equal(loadSplit(["a"], "a").state, null);
});

test("깨지거나 중복됐거나 네 개를 넘는 배치는 복원하지 않는다", () => {
  for (const raw of ["{broken", "null", '{"tabs":["a","a"]}', '{"tabs":["a","b","c","d","e"]}']) {
    hydrateKv({ "chat.split": raw }, () => {});
    assert.deepEqual(loadSplit(["a", "b", "c", "d", "e"], "a"), { state: null, ratio: 50, rowRatio: 50 });
  }
});
