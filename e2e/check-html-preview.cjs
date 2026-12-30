// Run after building Sudal. The fixture has its own profile and never uses an agent.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createSocket } = require('node:dgram');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');

// A local receiver detects WebRTC traffic that a fetch-only test misses.
async function checkWebRTC(preview) {
  const socket = createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, '127.0.0.1', resolve);
    });
    let received = 0;
    socket.on('message', () => received++);
    const state = await preview.evaluate((view, port) => view.executeJavaScript(`(async () => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${port}' }] });
      try {
        pc.createDataChannel('test');
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise(resolve => setTimeout(resolve, 1000));
        return pc.iceGatheringState;
      } finally { pc.close(); }
    })()`), socket.address().port);
    assert.equal(received, 0, 'preview must not send STUN packets');
    assert.equal(state, 'complete');
  } finally {
    socket.close();
  }
}

async function checkLargeHtml({ project, page, app, active, preview, code, open, read }) {
  const mb = 1024 * 1024;
  const file = path.join(project, 'large.HTM');
  const write = (size, title) => {
    const tail = '--><link rel="stylesheet" href="style.css"><h1>' + title + '</h1>';
    fs.writeFileSync(file, '<!--' + 'a'.repeat(size - 4 - tail.length) + tail);
  };
  write(4 * mb, 'editable');
  await open(file);
  assert.equal((await read()).title, 'editable');
  assert.equal(await active.locator('[data-code-editor]').count(), 0, 'preview should not mount a hidden editor');
  await active.locator('[data-html-view="edit"]').click();
  await code.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('<h1>unsaved</h1>');
  await active.locator('[data-html-view="preview"]').click();
  assert.equal((await read()).title, 'unsaved');
  assert.equal(fs.statSync(file).size, 4 * mb);

  // If the file grew while the panel was closed, the draft wins until the user reloads.
  await page.locator('[data-editor-pane-hide]').click();
  await page.locator('[data-editor-pane]').waitFor({ state: 'detached' });
  write(4 * mb + 1, 'external');
  await open(file);
  await active.locator('[data-conflict]').waitFor();
  assert.equal((await read()).title, 'unsaved');
  await active.locator('[data-conflict-reload]').click();
  await active.locator('[data-html-preview-only]').waitFor();
  assert.equal((await read()).title, 'external');
  assert.equal(await active.locator('[data-code-editor], [data-html-view], [data-save-button], [data-attach-selection]').count(), 0);
  const url = await preview.evaluate(view => view.getURL());
  const neighbor = path.join(project, 'neighbor.txt');
  fs.writeFileSync(neighbor, 'another tab');
  await open(neighbor);
  await preview.waitFor({ state: 'detached' });
  assert.ok(await app.evaluate((_, url) => globalThis.released.includes(url), url));
  write(2 * mb, 'smaller');
  await open(file);
  assert.equal((await read()).title, 'smaller');
  assert.ok(await active.locator('[data-html-view="edit"]').isVisible());
  assert.equal(await active.locator('[data-html-preview-only]').count(), 0);

  // Without opening the code editor, grow past the limit again in the same tab.
  await open(neighbor);
  write(16 * mb, 'limit');
  await open(file, 1);
  await active.locator('[data-html-preview-only]').waitFor();
  const full = await read();
  assert.equal(full.title, 'limit');
  assert.equal(full.color, 'rgb(1, 2, 3)');
  assert.equal(full.origin, 'null');
  assert.equal(full.bridge, 'undefined');
  assert.equal(full.node, 'undefined');
  assert.ok(await active.locator('[data-open-in-browser]').isVisible());
  await open(neighbor);
  fs.unlinkSync(file);
  await open(file);
  await active.getByText('파일이 없습니다.', { exact: true }).waitFor();
  await open(neighbor);
  write(2 * mb, 'recreated');
  await open(file);
  assert.equal((await read()).title, 'recreated');
  assert.equal(await active.locator('[data-code-editor]').count(), 0);
  await open(neighbor);
  write(16 * mb, 'browser');
  fs.appendFileSync(file, ' ');
  await open(file);
  await active.getByText(/16MB/).waitFor();
  assert.equal(await preview.count(), 0);
  await active.locator('[data-open-in-browser]').click();
  const browser = page.locator('webview[partition="persist:sudal-browser"]:visible');
  await browser.waitFor();
  await page.waitForFunction(view => {
    try { return view.getURL().endsWith('/large.HTM') && !view.isLoading(); } catch { return false; }
  }, await browser.elementHandle());
  assert.equal(await browser.evaluate(view => view.executeJavaScript('document.querySelector("h1")?.textContent')), 'browser');
}

// Flush on reload, recover the whole file (including edits past 4 MB) and remove the saved draft.
async function checkDraftRecovery({ project, profile, page, active, code, open, read }) {
  const file = path.join(project, 'tracked.html');
  const original = fs.readFileSync(file, 'utf8');
  const prefix = '<h1>복원</h1>';
  await open(file);
  await active.locator('[data-html-view="edit"]').click();
  await code.focus();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.insertText(prefix);
  await page.locator('[data-file-editor]:visible[data-dirty]').waitFor();
  await page.reload();
  assert.equal((await read()).title, '복원');
  assert.equal(await active.getAttribute('data-dirty'), 'true');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const dir = path.join(profile, 'editor-drafts');
  const bodies = fs.readdirSync(dir);
  assert.equal(bodies.length, 1);
  assert.ok(fs.readFileSync(path.join(dir, bodies[0]), 'utf8') === prefix + original);
  assert.ok(fs.statSync(path.join(profile, 'renderer-state.json')).size < 1024 * 1024);
  // A restored draft must survive a tab switch even before CodeMirror first mounts.
  await open(path.join(project, 'neighbor.txt'));
  await open(file);
  assert.equal((await read()).title, '복원');
  assert.equal(await active.locator('[data-code-editor]').count(), 0);
  await active.locator('[data-html-view="edit"]').click();
  await code.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('<h1>small</h1>');
  await active.locator('[data-save-button]').click();
  await active.locator('[data-save-msg]').waitFor();
  assert.equal(fs.readFileSync(file, 'utf8'), '<h1>small</h1>');
  assert.equal(await active.getByText('새 파일', { exact: true }).count(), 0);
  await page.reload();
  assert.equal((await read()).title, 'small');
  assert.equal(await active.getAttribute('data-dirty'), null);
  assert.equal(await active.getByText('새 파일', { exact: true }).count(), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
}

async function checkDraftConflicts({ project, page, active, code, open }) {
  for (const [name, external, text] of [
    ['removed.html', null, '<h1>recover</h1>'],
    ['empty.txt', 'x'.repeat(1024 * 1024 + 1), ''],
    ['binary.html', Buffer.from([0, 1, 2]), '<h1>text</h1>'],
    ['grown.html', 'x'.repeat(4 * 1024 * 1024 + 1), '<h1>draft</h1>'],
  ]) {
    const file = path.join(project, name);
    fs.writeFileSync(file, '<h1>before</h1>');
    await open(file, 1);
    await code.focus();
    await page.keyboard.press('ControlOrMeta+a');
    if (text) await page.keyboard.insertText(text);
    else await page.keyboard.press('Backspace');
    await page.locator('[data-file-editor]:visible[data-dirty]').waitFor();
    await page.locator('[data-editor-pane-hide]').click();
    await page.locator('[data-editor-pane]').waitFor({ state: 'detached' });
    if (external === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, external);
    await open(file, 1);
    await active.locator('[data-conflict]').waitFor();
    await code.waitFor();
    if (external === null) {
      await page.locator('[data-editor-tab][data-active] [data-editor-tab-close]').click();
      await page.locator('[data-editor-close-confirm] button').first().click();
      await page.waitForFunction(p => ![...document.querySelectorAll('[data-file-editor]')].some(el => el.dataset.fileEditor === p), file);
    } else {
      await code.press('ControlOrMeta+s');
      assert.ok(fs.readFileSync(file).equals(Buffer.from(external)));
      await active.locator('[data-conflict-overwrite]').click();
      await active.locator('[data-save-msg]').waitFor();
      assert.equal(await active.locator('[data-conflict]').count(), 0);
      assert.ok(await code.isVisible());
    }
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
}

// Generate the clip locally without a camera, an external codec tool, or a checked-in binary.
async function checkVideoPreview({ project, page, app, active, open }) {
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(20);
    try {
      const recorder = new MediaRecorder(stream, { mimeType: 'video/mp4;codecs=avc1.42E01E' });
      const clip = new Promise((resolve, reject) => {
        recorder.ondataavailable = e => resolve(e.data);
        recorder.onerror = e => reject(e.error);
      });
      recorder.start();
      for (let i = 0; i < 24; i++) {
        ctx.fillStyle = i % 2 ? '#649' : '#097';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      recorder.stop();
      return Array.from(new Uint8Array(await (await clip).arrayBuffer()));
    } finally { stream.getTracks().forEach(track => track.stop()); }
  });
  const file = path.join(project, '한 글 #1.MP4');
  const movie = Buffer.from(bytes);
  fs.writeFileSync(file, movie);
  const relativeSize = await page.evaluate(async ({ cwd, name }) => {
    const source = await window.sudal.files.previewVideo(cwd, name);
    if (!source?.url) return null;
    window.sudal.files.releaseVideoPreview(source.url);
    return source.size;
  }, { cwd: project, name: path.basename(file) });
  assert.equal(relativeSize, movie.length);
  const video = active.locator('[data-video-preview]');
  const ready = () => page.waitForFunction(() => {
    const v = document.querySelector('[data-video-preview]');
    return v?.readyState >= 2 && !v.seeking && v.videoWidth === 320 && v.videoHeight === 180;
  });
  await app.evaluate(({ ipcMain }) => {
    ipcMain.on('file:release-video-preview', (_, url) => globalThis.released.push(url));
  });
  await open(file);
  await ready();
  assert.equal(await active.locator('[data-save-button], [data-code-editor]').count(), 0);
  const first = await video.elementHandle();
  const url = await first.evaluate(async v => {
    if (!v.controls || !v.paused || !v.seekable.length) throw Error('expected paused, seekable video with controls');
    v.currentTime = 0.25;
    v.muted = true;
    await v.play();
    return v.src;
  });
  await page.waitForFunction(v => !v.paused && v.currentTime > 0.35, first);
  const broken = path.join(project, 'broken.webm');
  fs.writeFileSync(broken, 'not a video');
  await open(broken);
  const error = active.locator('[data-video-error]');
  await error.waitFor();
  assert.ok(await first.evaluate(v => v.paused && !v.hasAttribute('src')));
  assert.ok(await app.evaluate((_, url) => globalThis.released.includes(url), url));
  await open(file);
  await ready();
  assert.ok(await video.evaluate(v => v.paused && v.currentTime >= 0.35 && v.muted));
  assert.notEqual(await video.getAttribute('src'), url);
  await open(broken);
  await error.waitFor();
  fs.unlinkSync(broken);
  await error.locator('button').click();
  await active.getByText('파일이 없습니다.', { exact: true }).waitFor();
  assert.ok(fs.readFileSync(file).equals(movie));

  // Replace the hidden video with a valid, larger MP4 (a trailing free-space box).
  const pad = Buffer.alloc(3 * 1024 * 1024);
  pad.writeUInt32BE(pad.length, 0);
  pad.write('free', 4);
  const replacement = path.join(project, 'replacement.mp4');
  fs.writeFileSync(replacement, Buffer.concat([movie, pad]));
  fs.renameSync(replacement, file);
  await open(file);
  await ready();
  assert.ok(await video.evaluate(v => v.paused && v.currentTime === 0));
  const size = active.getByText('3.0 MB', { exact: true });
  await size.waitFor();

  // A delayed decoder error must also clear stale metadata in the active tab.
  await video.evaluate(v => v.dispatchEvent(new Event('error')));
  await error.waitFor();
  assert.equal(await size.count(), 0);
  await error.locator('button').click();
  await ready();
  await size.waitFor();

  await open(broken);
  await error.waitFor();
  fs.unlinkSync(file);
  await open(file);
  await active.getByText('파일이 없습니다.', { exact: true }).waitFor();
  fs.writeFileSync(file, movie);
  await error.locator('button').click();
  await ready();
  assert.equal(await error.count(), 0);
}

// SVGs use the ordinary image viewer, with an independent zoom for each file.
async function checkImageZoom(page, active) {
  const viewer = active.locator('[data-image-preview]');
  const viewport = viewer.locator('[data-image-viewport]');
  const zoom = viewer.locator('[data-image-zoom]');
  const fit = viewer.locator('[data-image-fit]');
  await viewer.locator('[data-image-dims]').waitFor();
  const image = await viewer.locator('img').elementHandle();
  const bounds = () => image.boundingBox();
  // Fractional display scaling can report 2399.99997 for a 2400px image.
  const expectWidth = async w => {
    const { width } = await bounds();
    assert.ok(Math.abs(width - w) < 1, `expected width ${w}, got ${width}`);
  };
  const original = await bounds();
  assert.ok(original.width < 2400 && original.width > 100);
  await fit.click();
  assert.equal(await zoom.textContent(), '100%');
  await expectWidth(2400);
  await viewer.locator('[data-image-zoom-in]').click();
  await expectWidth(3000);
  await viewer.locator('[data-image-zoom-out]').click();
  await expectWidth(2400);
  await page.keyboard.press('-');
  assert.equal(await zoom.textContent(), '90%', 'keyboard zoom after using the toolbar');
  await page.keyboard.press('0');
  await expectWidth(2400);

  const box = await viewport.boundingBox();
  const x = Math.round(box.x + box.width * 0.65);
  const y = Math.round(box.y + box.height * 0.4);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.synthesizePinchGesture', { x, y, scaleFactor: 1.25, gestureSourceType: 'mouse' });
    await viewer.getByText('125%', { exact: true }).waitFor();
    await expectWidth(3000);
  } finally {
    await cdp.detach();
  }
  await viewer.locator('[data-image-zoom-in]').click();
  assert.equal(await zoom.textContent(), '150%');
  await zoom.click();
  const wheel = opts => viewport.evaluate((el, init) => el.dispatchEvent(
    new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init })), opts);
  assert.ok(await wheel({ deltaX: 100, deltaY: 2 }), 'horizontal swipe should scroll');
  assert.equal(await wheel({ ctrlKey: true, deltaY: -120 }), false);
  await viewer.getByText('127%', { exact: true }).waitFor();
  await zoom.click();
  const before = await bounds();
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -120);
  await page.waitForFunction(img => img.clientWidth > 2400, image);
  const after = await bounds();
  assert.ok(Math.abs((x - before.x) / before.width - (x - after.x) / after.width) < 0.001);
  assert.ok(Math.abs((y - before.y) / before.height - (y - after.y) / after.height) < 0.001);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 45, { steps: 4 });
  await page.mouse.up();
  const panned = await bounds();
  assert.ok(Math.abs(panned.x - after.x - 60) < 2 && Math.abs(panned.y - after.y - 45) < 2);
  await zoom.click();
  await expectWidth(2400);
  await fit.click();
  await expectWidth(original.width);
  assert.deepEqual(await viewport.evaluate(el => [el.scrollLeft, el.scrollTop]), [0, 0]);
  await viewport.press('0');
  await expectWidth(2400);
  await viewport.press('-');
  assert.equal(await zoom.textContent(), '90%');
  await viewport.press('=');
  assert.equal(await zoom.textContent(), '100%');
  await page.mouse.dblclick(x, y);
  await expectWidth(original.width);

  const maximize = page.locator('[data-editor-maximize]');
  await maximize.click();
  await page.waitForFunction(([img, w]) => img.getBoundingClientRect().width > w, [image, original.width]);
  await zoom.click();
  await maximize.click();
  await expectWidth(2400);
}

(async () => {
  const repo = path.resolve(__dirname, '..');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sudal-html-e2e-'));
  const home = path.join(profile, 'home');
  const project = path.join(home, 'project');
  fs.mkdirSync(path.join(project, 'pages'), { recursive: true });
  const restored = path.join(project, 'restored.html');
  const git = (...args) => execFileSync('git', args, { cwd: project, stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(restored, '<h1>Restore me</h1>');
  fs.writeFileSync(path.join(project, 'tracked.html'), '<!--' + 'a'.repeat(4 * 1024 * 1024 - 7) + '-->');
  git('add', 'restored.html', 'tracked.html');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=' + path.join(profile, 'no-hooks'), 'commit', '-m', 'fixture');
  fs.unlinkSync(restored);
  const file = path.join(project, 'pages', '한 글.HTML');
  const html = `<!doctype html>
<link rel="stylesheet" href="../style.css">
<h1>original</h1>
<script src="./page.js"></script>
<script>document.body.dataset.inline = 'ok'</script>`;
  fs.writeFileSync(file, html);
  fs.writeFileSync(path.join(project, 'style.css'), 'h1 { color: rgb(1, 2, 3) }');
  fs.writeFileSync(path.join(project, 'pages', 'page.js'), "document.querySelector('h1').textContent += '!'");
  const disabled = path.join(profile, process.platform === 'win32' ? 'disabled.cmd' : 'disabled');
  fs.writeFileSync(disabled, process.platform === 'win32' ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const now = Date.now();
  const save = (name, data) => fs.writeFileSync(path.join(profile, name), JSON.stringify(data));
  save('cli-overrides.json', { codex: disabled, claude: disabled, agy: disabled });
  save('settings.json', { language: 'ko', warmTarget: 'off', otter: false });
  save('trusted-folders.json', [project]);
  save('workspaces.json', {
    version: 1, workspaces: [{ id: 'ws', name: 'HTML', path: project, addedAt: now, lastUsedAt: now }],
    tabs: [{ id: 'tab', title: 'HTML', workspaceId: 'ws', provider: 'codex', policy: 'ask', sessionId: null, createdAt: now, updatedAt: now, open: true }],
    openTabIds: ['tab'], activeTabId: 'tab',
  });
  const bootstrap = path.join(profile, 'main.mjs');
  fs.writeFileSync(bootstrap, [
    "import { app } from 'electron';",
    "app.setPath('userData', " + JSON.stringify(profile) + ");",
    "app.setPath('home', " + JSON.stringify(home) + ");",
    "app.commandLine.appendSwitch('disable-background-timer-throttling');",
    "app.on('browser-window-created', (_, win) => { win.webContents.setBackgroundThrottling(false); win.setIgnoreMouseEvents(true); win.show = () => { win.setPosition(-10000,-10000); win.showInactive(); }; win.focus = () => {}; });",
    "await import(" + JSON.stringify(pathToFileURL(path.join(repo, 'out/main/index.js')).href) + ");",
  ].join('\n'));
  let app;
  try {
    const env = { ...process.env, USERPROFILE: home, HOME: home, CODEX_HOME: path.join(home, '.codex'), SUDAL_APPROVED_ROOTS: project, SUDAL_E2E_MOCK_KEYCHAIN: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_RENDERER_URL;
    app = await _electron.launch({ args: [bootstrap], cwd: repo, env, timeout: 30000 });
    const page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    const open = async (path, line) => {
      await app.evaluate(({ BrowserWindow }, req) =>
        BrowserWindow.getAllWindows()[0].webContents.send('control:open', req), { kind: 'file', tabId: 'tab', path, line });
      await page.waitForFunction(path => [...document.querySelectorAll('[data-file-editor]')]
        .some(el => el.dataset.fileEditor === path && el.clientHeight > 0), path);
    };
    const preview = page.locator('[data-html-preview]');
    const code = page.locator('[data-file-editor]:visible .cm-content');
    const read = async () => {
      await preview.waitFor();
      await page.waitForFunction(() => {
        const view = document.querySelector('[data-html-preview]');
        try { return view?.getURL().startsWith('sudal-html:') && !view.isLoading(); } catch { return false; }
      });
      return preview.evaluate(view => view.executeJavaScript(`({
        title: document.querySelector('h1')?.textContent,
        color: getComputedStyle(document.querySelector('h1')).color,
        inline: document.body.dataset.inline,
        origin: self.origin,
        bridge: typeof window.sudal,
        node: typeof window.require
      })`));
    };
    await page.locator('[data-composer-tab="tab"]').waitFor();
    await open(file);
    assert.deepEqual(await read(), { title: 'original!', color: 'rgb(1, 2, 3)', inline: 'ok', origin: 'null', bridge: 'undefined', node: 'undefined' });
    const { width, height } = await preview.boundingBox();
    assert.ok(width > 300 && height > 100, 'preview should fill the editor');
    const guestId = await preview.evaluate(view => view.getWebContentsId());
    assert.equal(await app.evaluate(({ webContents, session }, id) => {
      const partition = webContents.fromId(id).session;
      return !partition.isPersistent() && partition !== session.defaultSession && partition !== session.fromPartition('persist:sudal-browser');
    }, guestId), true);
    const policy = await preview.evaluate(view => view.executeJavaScript(`new Promise(resolve => {
      document.addEventListener('securitypolicyviolation', event => resolve(event.effectiveDirective), { once: true });
      fetch('https://example.invalid/data').catch(() => {});
    })`));
    assert.equal(policy, 'connect-src');
    await checkWebRTC(preview);
    const initial = await preview.evaluate(view => view.getURL());
    await app.evaluate(({ ipcMain }) => {
      globalThis.released = [];
      ipcMain.on('file:release-html-preview', (_, url) => globalThis.released.push(url));
    });
    const blocked = await preview.evaluate(view => view.executeJavaScript(`(async () => {
      const directives = new Set();
      document.addEventListener('securitypolicyviolation', e => directives.add(e.effectiveDirective));
      const image = new Image();
      image.src = 'https://example.invalid/test.png';
      const script = document.createElement('script');
      script.src = 'https://example.invalid/test.js';
      document.body.appendChild(script);
      const popup = window.open('https://example.invalid/') === null;
      const link = document.createElement('a');
      link.href = 'https://example.invalid/next';
      document.body.appendChild(link);
      const canceled = () => !link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      let handled = false;
      link.addEventListener("click", event => { handled = !event.defaultPrevented; }, { once: true });
      const navigation = canceled();
      link.href = 'data:text/plain,example';
      link.download = 'example.txt';
      const download = canceled();
      const svgLink = document.createElementNS('http://www.w3.org/2000/svg', 'a');
      svgLink.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', 'https://example.invalid/');
      document.body.appendChild(svgLink);
      const svg = !svgLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      link.removeAttribute('download');
      link.setAttribute('href', ' #section');
      const anchor = !canceled();
      await new Promise(resolve => setTimeout(resolve, 150));
      return { popup, navigation, download, svg, anchor, handled, directives: [...directives] };
    })()`));
    assert.ok(blocked.popup && blocked.navigation && blocked.download && blocked.svg);
    assert.ok(blocked.anchor && blocked.handled);
    assert.ok(blocked.directives.includes('img-src') && blocked.directives.includes('script-src-elem'));
    assert.equal((await preview.evaluate(view => view.getURL())).split('#')[0], initial);
    const images = await preview.evaluate(view => view.executeJavaScript(`(async () => {
      const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>';
      const blob = URL.createObjectURL(new Blob([icon], { type: 'image/svg+xml' }));
      try {
        return await Promise.all(['data:image/svg+xml,' + encodeURIComponent(icon), blob].map(async src => {
          const img = new Image();
          img.src = src;
          await img.decode();
          return img.naturalWidth;
        }));
      } finally { URL.revokeObjectURL(blob); }
    })()`));
    assert.deepEqual(images, [7, 7]);
    assert.equal(await code.isVisible(), false);
    assert.equal(await page.locator('[data-editor-tab]').count(), 1);
    await page.locator('[data-html-view="edit"]').click();
    await code.click();
    assert.ok(await app.evaluate((_, url) => globalThis.released.includes(url), initial));
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(html.replace('original', 'draft'));
    await page.locator('[data-html-view="preview"]').click();
    assert.equal((await read()).title, 'draft!');
    assert.equal(fs.readFileSync(file, 'utf8'), html);
    await open(path.join(project, 'style.css'));
    await code.waitFor();
    await open(file, 3);
    await code.waitFor();
    await page.waitForFunction(() => window.getSelection()?.toString() === '<h1>draft</h1>');
    await page.keyboard.press('ControlOrMeta+z');
    await page.locator('[data-html-view="preview"]').click();
    assert.equal((await read()).title, 'original!');
    await page.locator('[data-open-in-browser]').click();
    await page.locator('webview[partition="persist:sudal-browser"]').waitFor();
    assert.equal(await page.locator('[data-editor-tab]').count(), 3);
    const other = path.join(project, 'other.htm');
    fs.writeFileSync(other, '<h1>linked line</h1>');
    await open(other, 1);
    await code.waitFor();
    await page.waitForFunction(() => window.getSelection()?.toString() === '<h1>linked line</h1>');
    assert.equal(await preview.count(), 0);
    const markdown = path.join(project, 'note.md');
    fs.writeFileSync(markdown, '# Markdown');
    await open(markdown);
    await page.locator('[data-md-preview] h1').waitFor();
    await page.locator('[data-md-view="edit"]').click();
    await code.waitFor();
    await open(restored);
    await code.waitFor();
    await code.click();
    await page.keyboard.insertText('saved');
    await page.locator('[data-file-editor]:visible [data-save-button]').click();
    await page.locator('[data-file-editor]:visible [data-save-msg]').waitFor();
    assert.ok(fs.readFileSync(restored, 'utf8').includes('saved'));
    assert.ok(await code.isVisible(), 'restoring a deleted file must keep editing active');
    assert.equal(await preview.count(), 0);

    const xhtml = path.join(project, 'page.XHTML');
    const css = fs.existsSync(path.join(project, 'Style.css')) ? 'Style.css' : 'style.css';
    fs.writeFileSync(xhtml, `<html xmlns="http://www.w3.org/1999/xhtml">
      <head><link rel="stylesheet" href="${css}" /><script type="text/javascript" /></head>
      <body><h1>XML heading</h1></body></html>`);
    await open(xhtml);
    const xml = await read();
    assert.equal(xml.title, 'XML heading');
    assert.equal(xml.color, 'rgb(1, 2, 3)');
    assert.equal(await preview.evaluate(v => v.executeJavaScript('document.contentType')), 'application/xhtml+xml');
    const xmlUrl = await preview.evaluate(v => v.getURL());
    await preview.evaluate(v => v.dispatchEvent(new Event('render-process-gone')));
    await page.getByText('HTML 미리보기를 열 수 없습니다.', { exact: false }).waitFor();
    assert.ok(await app.evaluate((_, url) => globalThis.released.includes(url), xmlUrl));
    const active = page.locator('[data-file-editor]:visible');
    await active.locator('[data-html-view="edit"]').click();
    await active.locator('[data-html-view="preview"]').click();
    assert.equal((await read()).title, 'XML heading');
    const recoveredUrl = await preview.evaluate(v => v.getURL());
    const svg = path.join(project, 'image.svg');
    fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1600"><rect width="100%" height="100%" fill="#47868a"/></svg>');
    await open(svg);
    await checkImageZoom(page, active);
    assert.ok(await active.locator('[data-open-in-browser]').isVisible());
    assert.equal(await preview.count(), 0);
    assert.ok(await app.evaluate((_, url) => globalThis.released.includes(url), recoveredUrl));
    const scroll = () => active.locator('[data-image-viewport]').evaluate(el => [el.scrollLeft, el.scrollTop]);
    await active.locator('[data-image-viewport]').evaluate(el => el.scrollTo(320, 416));
    const position = await scroll();
    assert.ok(position.every(v => v > 0));
    const png = path.join(project, 'logo.png');
    fs.copyFileSync(path.join(repo, 'sudal-logo.png'), png);
    await open(png);
    await active.locator('[data-image-dims]').waitFor();
    await active.locator('[data-image-zoom]').click();
    await active.locator('[data-image-zoom-in]').click();
    assert.equal(await active.locator('[data-image-zoom]').textContent(), '125%');
    await open(svg);
    assert.equal(await active.locator('[data-image-zoom]').textContent(), '100%');
    assert.deepEqual(await scroll(), position, 'each image keeps its scroll position');
    await open(png);
    assert.equal(await active.locator('[data-image-zoom]').textContent(), '125%');
    const auto = path.join(project, 'auto.svg');
    fs.writeFileSync(auto, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%"/></svg>');
    await open(auto);
    await active.locator('[data-image-dims]').waitFor();
    assert.ok(await active.locator('[data-image-preview] img').isVisible());
    assert.ok(await active.locator('[data-image-fit]').isDisabled());
    await active.locator('[data-image-zoom-in]').click();
    assert.equal(await active.locator('[data-image-zoom]').textContent(), '125%');
    const corrupt = path.join(project, 'broken.png');
    fs.writeFileSync(corrupt, 'invalid PNG');
    await open(corrupt);
    await active.locator('[data-image-preview] [role="status"]').waitFor();
    assert.ok(await active.locator('[data-image-zoom-in]').isDisabled());
    await open(xhtml);
    assert.equal((await read()).title, 'XML heading');
    const closingUrl = await preview.evaluate(v => v.getURL());
    await page.locator('[data-editor-tab][data-active] [data-editor-tab-close]').click();
    await preview.waitFor({ state: 'detached' });
    assert.ok(await app.evaluate((_, url) => globalThis.released.includes(url), closingUrl));
    const fixture = { project, profile, page, app, active, preview, code, open, read };
    await checkVideoPreview(fixture);
    await checkLargeHtml(fixture);
    await checkDraftConflicts(fixture);
    await checkDraftRecovery(fixture);
    console.log('HTML/XHTML preview, size limits, isolation, draft, reveal, undo, recovery, browser tab, Markdown, video playback and image zoom: passed');
  } finally {
    await app?.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
