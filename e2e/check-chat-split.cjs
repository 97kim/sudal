// Run after yarn build. Launches Electron with an isolated profile and no model calls.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { _electron } = require("playwright-core");

const repo = path.resolve(__dirname, "..");
const ids = ["tab-a", "tab-b", "tab-c", "tab-d", "tab-e"];
const sides = ["left", "right", "bottom-left", "bottom-right"];
const pane = (page, side) => page.locator(`[data-chat-pane="${side}"]`);
const composer = (page, id) => page.locator(`[data-composer-tab="${id}"] textarea`);
const sidebarTab = (page, id) => page.locator(`[data-sidebar] [data-session="${id}"]`);

async function waitForLayout(page, tabs, focused, checkMain = true) {
  await page.waitForFunction(({ tabs, sides, focused, checkMain }) => {
    const panes = [...document.querySelectorAll("[data-chat-pane]")];
    return (!checkMain || window.__splitActiveTab === focused) && panes.length === tabs.length && sides.every((side, index) => {
      const el = panes.find((item) => item.dataset.chatPane === side);
      return el?.querySelector("[data-composer]")?.dataset.composerTab === tabs[index] &&
        el?.dataset.focused === String(tabs[index] === focused);
    });
  }, { tabs, sides: sides.slice(0, tabs.length), focused, checkMain });
}

async function splitMenu(page, id, first = false) {
  await sidebarTab(page, id).click({ button: "right" });
  return page.getByRole("menuitem", { name: first ? "오른쪽에 나란히 열기" : "분할 화면에 열기", exact: true });
}

async function drag(page, selector, axis, ratio) {
  const handle = page.locator(selector);
  const area = await page.locator('[data-chat-split="on"]').boundingBox();
  const from = await handle.boundingBox();
  assert.ok(area && from);
  const x = from.x + from.width / 2;
  const y = from.y + from.height / 2;
  await handle.dispatchEvent("mousedown", { clientX: x, clientY: y });
  await page.evaluate(({ x, y }) => {
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y }));
    window.dispatchEvent(new MouseEvent("mouseup"));
  }, { x: axis === "width" ? area.x + area.width * ratio : x, y: axis === "height" ? area.y + area.height * ratio : y });
}

async function run(profile) {
  const home = path.join(profile, "home");
  fs.mkdirSync(home);
  const disabled = path.join(profile, process.platform === "win32" ? "disabled.cmd" : "disabled");
  fs.writeFileSync(disabled, process.platform === "win32" ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(profile, "cli-overrides.json"), JSON.stringify({ codex: disabled, claude: disabled, agy: disabled }));
  fs.writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ language: "ko", warmTarget: "off", otter: false, notifyOnDone: "off" }));
  const now = Date.now();
  fs.writeFileSync(path.join(profile, "workspaces.json"), JSON.stringify({
    version: 1,
    workspaces: [{ id: "ws", name: "채팅 분할 검사", path: home, addedAt: now, lastUsedAt: now }],
    tabs: ids.map((id) => ({ id, title: id, workspaceId: "ws", provider: "claude", policy: "ask", sessionId: null,
      createdAt: now, updatedAt: now, open: true, cwd: home })),
    openTabIds: ids, activeTabId: ids[0],
  }));
  const bootstrap = path.join(profile, "main.mjs");
  fs.writeFileSync(bootstrap, `import { app, ipcMain } from 'electron';
    app.setPath('userData', ${JSON.stringify(profile)});
    app.setPath('home', ${JSON.stringify(home)});
    ipcMain.on('tab:set-visible', (_event, ids) => { globalThis.__visibleTabs = ids; });
    const handle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = (channel, fn) => handle(channel, channel === 'tab:activate' ? (event, id) =>
      globalThis.__activationQueue
        ? new Promise(resolve => globalThis.__activationQueue.push(() => resolve(fn(event, id))))
        : fn(event, id) : fn);
    app.on('browser-window-created', (_event, win) => {
      const show = win.showInactive.bind(win);
      win.webContents.setBackgroundThrottling(false);
      win.setIgnoreMouseEvents(true);
      win.show = () => { win.setBounds({ x: -10000, y: -10000, width: 1400, height: 900 }); show(); };
      win.focus = () => {};
    });
    await import(${JSON.stringify(pathToFileURL(path.join(repo, "out/main/index.js")).href)});`);
  const env = { ...process.env, USERPROFILE: home };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  const launch = () => _electron.launch({ args: [bootstrap], cwd: repo, env, timeout: 30000 });
  const errors = [];
  async function firstWindow(app) {
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.evaluate(async () => {
      window.sudal.workspaces.onChanged(({ model }) => { window.__splitActiveTab = model.activeTabId; });
      window.__splitActiveTab = (await window.sudal.workspaces.state()).model.activeTabId;
    });
    return page;
  }

  let app = await launch();
  let page;
  try {
    page = await firstWindow(app);
    const [a, b, c, d, e] = ids;
    await page.evaluate((id) => window.sudal.workspaces.activateTab(id), a);
    await waitForLayout(page, [a], a);
    await (await splitMenu(page, b, true)).click();
    await waitForLayout(page, [a, b], b);
    assert.equal(await pane(page, "left").locator('[data-right-panel="collapsed"]').count(), 1);
    assert.equal(await pane(page, "right").locator('[data-right-panel="collapsed"]').count(), 1);
    assert.equal(await page.locator("[data-chat-row-resizer]").count(), 0);
    const initialNode = await pane(page, "left").elementHandle();
    const initialRightNode = await pane(page, "right").elementHandle();

    // A pane removed before its activation arrives must not replace a remaining pane.
    await app.evaluate(() => { globalThis.__activationQueue = []; });
    await (await splitMenu(page, c)).click();
    await waitForLayout(page, [a, b, c], c, false);
    await pane(page, "bottom-left").locator("[data-unsplit]").click();
    await waitForLayout(page, [a, b], b, false);
    await (await splitMenu(page, d)).click();
    await waitForLayout(page, [a, b, d], d, false);
    await (await splitMenu(page, b)).click();
    await waitForLayout(page, [a, b, d], b, false);
    await pane(page, "bottom-left").locator("[data-unsplit]").click();
    assert.equal(await app.evaluate(() => globalThis.__activationQueue.length), 4);
    for (const requested of [c, b, d, b]) {
      await app.evaluate(() => globalThis.__activationQueue.shift()());
      await page.waitForFunction((id) => window.__splitActiveTab === id, requested);
      await waitForLayout(page, [a, b], b, false);
    }
    await app.evaluate(() => { globalThis.__activationQueue = null; });
    await waitForLayout(page, [a, b], b);
    assert.ok(await initialRightNode.evaluate((el) => el === document.querySelector('[data-chat-pane="right"]')));

    await composer(page, a).fill("왼쪽 대화의 초안");
    await waitForLayout(page, [a, b], a);

    await (await splitMenu(page, c)).click();
    await waitForLayout(page, [a, b, c], c);
    const [topLeft, tallRight, bottomLeft] = await Promise.all(sides.slice(0, 3).map((side) => pane(page, side).boundingBox()));
    assert.ok(tallRight.x > topLeft.x && bottomLeft.y > topLeft.y);
    assert.equal(bottomLeft.x, topLeft.x);
    assert.ok(tallRight.height > topLeft.height + bottomLeft.height);

    await (await splitMenu(page, d)).click();
    await waitForLayout(page, [a, b, c, d], d);
    const [left, right, lowerLeft, lowerRight] = await Promise.all(sides.map((side) => pane(page, side).boundingBox()));
    assert.equal(left.y, right.y);
    assert.equal(lowerLeft.y, lowerRight.y);
    assert.equal(right.x, lowerRight.x);
    assert.equal(left.x, lowerLeft.x);
    assert.ok(lowerLeft.y > left.y && right.x > left.x);
    assert.ok(await initialNode.evaluate((el) => el === document.querySelector('[data-chat-pane="left"]')));
    assert.deepEqual(await app.evaluate(() => globalThis.__visibleTabs), [a, b, c, d]);

    assert.equal(await (await splitMenu(page, e)).isDisabled(), true);
    await page.keyboard.press("Escape");
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await composer(page, d).click();
    await app.evaluate(() => { globalThis.__activationQueue = []; });
    await page.keyboard.press(`${modifier}+Alt+ArrowUp`);
    await waitForLayout(page, [a, b, c, d], b, false);
    await page.keyboard.press(`${modifier}+Alt+ArrowLeft`);
    await waitForLayout(page, [a, b, c, d], a, false);
    assert.equal(await app.evaluate(() => globalThis.__activationQueue.length), 2);
    await app.evaluate(() => {
      const queue = globalThis.__activationQueue;
      globalThis.__activationQueue = null;
      queue.forEach((activate) => activate());
    });
    await waitForLayout(page, [a, b, c, d], a);
    await page.keyboard.press(`${modifier}+Alt+ArrowDown`);
    await waitForLayout(page, [a, b, c, d], c);

    await sidebarTab(page, e).click();
    await waitForLayout(page, [a, b, e, d], e);
    await sidebarTab(page, c).click();
    await waitForLayout(page, [a, b, c, d], c);
    assert.equal(await composer(page, a).inputValue(), "왼쪽 대화의 초안");

    await drag(page, "[data-chat-split-resizer]", "width", 0.63);
    await drag(page, "[data-chat-row-resizer]", "height", 0.58);
    const saved = await page.evaluate(async () => {
      const deadline = performance.now() + 5000;
      let split;
      do {
        split = JSON.parse((await window.sudal.state.load())["chat.split"] ?? "{}");
        if (split.ratio === 63 && split.rowRatio === 58) return split;
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (performance.now() < deadline);
      return split;
    });
    assert.equal(saved.ratio, 63);
    assert.equal(saved.rowRatio, 58);
    await app.close();
    app = await launch();
    page = await firstWindow(app);
    await waitForLayout(page, [a, b, c, d], c);
    const restored = await pane(page, "left").boundingBox();
    const area = await page.locator('[data-chat-split="on"]').boundingBox();
    assert.ok(Math.abs(restored.width / (area.width - 4) - 0.63) < 0.01);
    assert.ok(Math.abs(restored.height / (area.height - 4) - 0.58) < 0.01);
    assert.equal(await composer(page, a).inputValue(), "왼쪽 대화의 초안");

    const leftAfterRestart = await pane(page, "left").elementHandle();
    await pane(page, "right").locator("[data-unsplit]").click();
    await waitForLayout(page, [a, c, d], c);
    assert.ok(await page.evaluate(async (id) => (await window.sudal.workspaces.state()).model.openTabIds.includes(id), b));
    await composer(page, d).click();
    await waitForLayout(page, [a, c, d], d);
    await page.evaluate((id) => window.sudal.workspaces.closeTab(id), d);
    await waitForLayout(page, [a, c], c);
    await pane(page, "right").locator("[data-unsplit]").click();
    await waitForLayout(page, [a], a);
    assert.ok(await leftAfterRestart.evaluate((el) => el === document.querySelector('[data-chat-pane="left"]')));
    assert.notEqual(await pane(page, "left").locator("[data-right-panel]").getAttribute("data-right-panel"), "collapsed");
    assert.deepEqual(errors, []);
    console.log("PASS: 2/3/4 panes, capacity, keyboard focus, resize and restart, pane removal, tab close, draft and DOM preservation");
  } catch (error) {
    if (page && !page.isClosed()) {
      console.error(await page.evaluate(() => [...document.querySelectorAll("[data-chat-pane]")].map((el) => {
        const input = el.querySelector("textarea");
        const rect = el.getBoundingClientRect();
        return { pane: el.dataset.chatPane, tab: el.querySelector("[data-composer]")?.dataset.composerTab,
          focused: el.dataset.focused, input: input && { disabled: input.disabled }, width: rect.width, height: rect.height };
      })));
    }
    throw error;
  } finally {
    await app.close();
  }
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "sudal-chat-split-"));
run(profile).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  if (path.dirname(path.resolve(profile)) !== path.resolve(os.tmpdir()) || !path.basename(profile).startsWith("sudal-chat-split-")) {
    throw new Error("Unexpected cleanup path");
  }
  await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
