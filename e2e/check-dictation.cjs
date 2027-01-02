// Run after build. Web Audio provides a virtual microphone, never a hardware device.
// Optional: pass a Whisper or TinyASR model (original filename) and a WAV containing 음성 or speech.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');

(async () => {
  const speaker = process.argv[2] === '--speaker' ? process.argv.slice(3) : null;
  if (speaker) assert.equal(speaker.length, 6, 'Pass a speaker model, four owner WAVs and one other speaker WAV');
  const [model, wav] = speaker ? [] : process.argv.slice(2);
  assert.equal(Boolean(model), Boolean(wav), 'Pass both a model and a WAV, or neither');
  const models = {
    tinyKo: ['ko.tzf.gz', 'TinyASR KO', 38],
    tinyEn: ['en-es-it-pt.tzf.gz', 'TinyASR EN', 32],
    small: ['ggml-small-q5_1.bin', 'Whisper Small Q5', 190],
    balanced: ['ggml-small-q8_0.bin', 'Whisper Small Q8', 264],
    turbo: ['ggml-large-v3-turbo-q5_0.bin', 'Whisper Large v3 Turbo', 574],
  };
  const modelId = model ? Object.keys(models).find(id => models[id][0] === path.basename(model)) : 'turbo';
  assert.ok(modelId, 'Unknown model filename');
  const streaming = modelId.startsWith('tiny');
  const repo = path.resolve(__dirname, '..');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), speaker ? '수달 화자-' : 'sudal-dictation-'));
  const home = path.join(profile, 'home');
  fs.mkdirSync(home);
  const save = (file, data) => fs.writeFileSync(path.join(profile, file), JSON.stringify(data));
  const disabled = path.join(profile, process.platform === 'win32' ? 'off.cmd' : 'off');
  fs.writeFileSync(disabled, process.platform === 'win32' ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  save('cli-overrides.json', { codex: disabled, claude: disabled, agy: disabled });
  save('settings.json', { language: 'ko', warmTarget: 'off', otter: false, notifyOnDone: 'off' });
  const now = Date.now();
  const tab = id => ({ id, title: id, workspaceId: 'ws', provider: 'codex', policy: 'ask', sessionId: null,
    createdAt: now, updatedAt: now, open: true, cwd: home });
  save('workspaces.json', { version: 1, workspaces: [{ id: 'ws', name: 'Voice', path: home, addedAt: now, lastUsedAt: now }],
    tabs: [tab('tab-a'), tab('tab-b')], openTabIds: ['tab-a', 'tab-b'], activeTabId: 'tab-a' });
  const bootstrap = path.join(profile, 'main.mjs');
  fs.writeFileSync(bootstrap, `import { app, ipcMain } from 'electron';
    app.setPath('userData', ${JSON.stringify(profile)});
    app.setPath('home', ${JSON.stringify(home)});
    app.commandLine.appendSwitch('disable-background-timer-throttling');
    app.on('browser-window-created', (_, win) => {
      win.webContents.setBackgroundThrottling(false);
      win.setIgnoreMouseEvents(true);
      win.show = () => { win.setPosition(-10000, -10000); win.showInactive(); };
      win.focus = () => {};
    });
    globalThis.sends = 0;
    globalThis.calls = [];
    globalThis.preparations = [];
    globalThis.cancellations = [];
    globalThis.downloads = [];
    globalThis.initializations = [];
    globalThis.speakerSetups = [];
    globalThis.speakerChecks = [];
    const pending = new Map();
    globalThis.chunkBytes = 0;
    ipcMain.on('dictation:chunk', (_, id, pcm) => { globalThis.chunkBytes += pcm.byteLength; });
    ipcMain.on('dictation:prepare', (_, id, model) => globalThis.preparations.push({ id, model }));
    ipcMain.on('dictation:cancel', (_, id) => {
      globalThis.cancellations.push(id);
      pending.get(id)?.(false);
    });
    const pause = id => new Promise(resolve => pending.set(id, resolve)).finally(() => pending.delete(id));
    globalThis.complete = (id, ok) => pending.get(id)(ok);
    globalThis.answers = [];
    globalThis.aborts = [];
    const handle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = (channel, fn) => {
      if (channel === 'chat:permission') return handle(channel, (_, tab, id, answer) => {
        globalThis.answers.push({ tab, id, behavior: answer.behavior });
        return true;
      });
      if (channel === 'chat:abort') return handle(channel, (_, tab) => { globalThis.aborts.push(tab); return true; });
      if (channel === 'chat:send') return handle(channel, () => { globalThis.sends++; return { ok: true }; });
      if (!${Boolean(model)}) {
        if (channel === 'dictation:save-wake') return handle(channel, (e, value) => !globalThis.failSave && fn(e, value));
        if (${Boolean(speaker)} && channel === 'dictation:speaker-setup') return handle(channel, (e, id) => fn(e, id, false));
        if (${Boolean(speaker)} && channel === 'dictation:speaker-check') return handle(channel, fn);
        if (channel === 'dictation:speaker-setup') return handle(channel, (_, id, download) => {
          globalThis.speakerSetups.push(download);
          return !globalThis.speakerUnavailable;
        });
        if (channel === 'dictation:speaker-check') return handle(channel, async (_, id, pcm, samples) => {
          if (!(pcm instanceof ArrayBuffer) || !new Float32Array(pcm).some(x => x > 0.01)) return 'failed';
          globalThis.speakerChecks.push(samples.length);
          if (globalThis.waitForSpeaker) await new Promise(resolve => { globalThis.releaseSpeaker = resolve; });
          return globalThis.speakerAnswer ?? (samples.length === 3 ? 'match' : { sample: 'sample' + samples.length });
        });
        if (channel === 'dictation:status') return handle(channel, async e => {
          const { model } = await fn(e);
          const status = globalThis.ready === model ? 'ready' : globalThis.installed === model ? 'needsSetup' : 'missing';
          return { model, status };
        });
        if (channel === 'dictation:download') return handle(channel, async (e, id, model) => {
          globalThis.downloads.push(id);
          e.sender.send('dictation:progress', id, 50);
          if (!await pause(id)) return false;
          globalThis.installed = model;
          e.sender.send('dictation:progress', id, 100);
          return true;
        });
        if (channel === 'dictation:initialize') return handle(channel, async (_, id, model) => {
          globalThis.initializations.push(id);
          if (!await pause(id)) return 'failed';
          if (globalThis.installed !== model) return 'missing';
          globalThis.ready = model;
          return 'ready';
        });
        if (channel === 'dictation:transcribe') return handle(channel, async (_, id, pcm, language, model) => {
          globalThis.calls.push({ id, bytes: pcm.byteLength, language, model });
          if (globalThis.delay) await new Promise(resolve => { globalThis.resume = resolve; });
          return { text: '음성 입력' };
        });
      }
      return handle(channel, fn);
    };
    await import(${JSON.stringify(pathToFileURL(path.resolve(process.env.SUDAL_E2E_ASAR || repo, 'out/main/index.js')).href)});`);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
    SUDAL_E2E_MOCK_KEYCHAIN: '1', SUDAL_APPROVED_ROOTS: home };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  let app, page;
  try {
    // An older installation has Small Q5 on disk but no model preference in settings.
    const legacy = modelId === 'small';
    const localFile = path.join(profile, 'dictation', models[modelId][0]);
    if (legacy) {
      fs.mkdirSync(path.dirname(localFile));
      fs.copyFileSync(model, localFile);
    }
    if (speaker) {
      fs.mkdirSync(path.dirname(localFile), { recursive: true });
      fs.copyFileSync(speaker[0], path.join(profile, 'dictation', '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx'));
    }
    app = await _electron.launch({ args: [bootstrap], cwd: repo, env });
    page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    const composer = page.locator('[data-composer]');
    const input = composer.locator('textarea');
    const start = composer.locator('[data-dictation-start]');
    const cancel = composer.locator('[data-dictation-cancel]');
    const finish = composer.locator('[data-dictation-finish]');
    const phase = kind => composer.locator('[data-dictation="' + kind + '"]').waitFor();
    const idle = () => composer.locator('[data-dictation]').waitFor({ state: 'detached', timeout: 30000 });
    // The recording UI can render before the main process receives a one-way IPC event.
    const waitForMain = async (read, arg) => {
      const deadline = Date.now() + 10000;
      do {
        const value = await app.evaluate(read, arg);
        if (value) return value;
        await page.waitForTimeout(25);
      } while (Date.now() < deadline);
      assert.fail('Timed out waiting for IPC: ' + read);
    };
    let recordings = 0;
    const recording = async () => {
      await phase('recording');
      return waitForMain((_, i) => globalThis.preparations[i], recordings++);
    };
    const cancelled = id => waitForMain((_, key) => globalThis.cancellations.includes(key), id);
    const initializationAt = index => waitForMain((_, i) => globalThis.initializations[i], index);
    const complete = (id, ok) => app.evaluate((_, args) => globalThis.complete(...args), [id, ok]);
    const switchTo = async id => {
      await page.locator('[data-sidebar] [data-session="' + id + '"]').click();
      await page.locator('[data-composer-tab="' + id + '"]').waitFor();
    };
    await input.waitFor();
    await switchTo('tab-a');
    if (speaker) {
      await app.evaluate(() => { globalThis.ready = 'balanced'; });
      await page.evaluate(async clips => {
        document.hasFocus = () => true;
        const context = new AudioContext({ sampleRate: 16000 });
        window.clips = await Promise.all(clips.map(data =>
          context.decodeAudioData(Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer)));
        navigator.mediaDevices.getUserMedia = async () => {
          await context.resume();
          const out = context.createMediaStreamDestination();
          window.speak = i => new Promise(resolve => {
            const voice = context.createBufferSource();
            voice.buffer = window.clips[i];
            voice.connect(out);
            voice.onended = resolve;
            voice.start(context.currentTime + 0.1);
          });
          return out.stream;
        };
      }, speaker.slice(1).map(file => fs.readFileSync(file).toString('base64')));
      const wake = page.locator('[data-setting="wake-word"]');
      const listening = composer.locator('[data-wake-status="listening"]');
      await page.locator('nav button[title="설정"]').click();
      await wake.locator('[data-wake-personal]').check();
      await wake.locator('[data-wake-enroll]').click();
      for (let i = 0; i < 3; i++) {
        await wake.locator('[data-wake-samples="' + i + '"]').waitFor();
        await page.evaluate(i => window.speak(i), i);
      }
      await wake.locator('[data-wake-enabled]:checked').waitFor();
      const state = JSON.parse(fs.readFileSync(path.join(profile, 'renderer-state.json'), 'utf8'));
      const samples = JSON.parse(state['dictation.wake.v1']).speaker.samples;
      assert.equal(samples.length, 3);
      await wake.locator('[data-wake-test]').click();
      await wake.locator('[data-wake-testing]').waitFor();
      await page.evaluate(() => window.speak(3));
      await wake.locator('[data-wake-result="recognized"]').waitFor();
      assert.equal(await app.evaluate(() => globalThis.preparations.length), 0);
      // Exercise the real model even when the phrase matcher would already reject this voice.
      assert.equal(await page.evaluate(samples => window.sudal.dictation.speakerCheck(
        'other', window.clips[4].getChannelData(0).slice().buffer, samples), samples), 'mismatch');
      await page.locator('nav button[title="채팅"]').click();
      await listening.waitFor();
      await page.evaluate(() => window.speak(3));
      await recording();
      await input.press('Escape');
      await listening.waitFor();
      assert.equal(await app.evaluate(() => globalThis.sends), 0);
      assert.deepEqual(errors, []);
      console.log('Speaker enrollment, mismatch, wake and cancellation: passed');
      return;
    }
    assert.deepEqual(await page.evaluate(async () => Promise.all(['microphone', 'camera'].map(async name =>
      (await navigator.permissions.query({ name })).state))), ['granted', 'denied']);
    await page.evaluate(async base64 => {
      window.micTracks = [];
      const context = new AudioContext();
      const clip = base64 && await context.decodeAudioData(Uint8Array.from(atob(base64), c => c.charCodeAt(0)).buffer);
      navigator.mediaDevices.getUserMedia = async constraints => {
        if (constraints.video !== false || !constraints.audio) throw new Error('Expected an audio-only request');
        if (window.denied) throw new DOMException('Denied', 'NotAllowedError');
        if (window.hold) await new Promise(resolve => { window.grant = resolve; });
        await context.resume();
        const out = context.createMediaStreamDestination();
        const voice = clip ? context.createBufferSource() : context.createOscillator();
        if (clip) voice.buffer = clip;
        voice.connect(out);
        voice.start(context.currentTime + 0.1);
        window.ended = new Promise(resolve => { voice.onended = () => resolve(); });
        window.micTracks.push(out.stream.getAudioTracks()[0]);
        return out.stream;
      };
    }, wav ? fs.readFileSync(wav).toString('base64') : '');
    const released = () => page.evaluate(() => window.micTracks.every(t => t.readyState === 'ended'));
    const chooseModel = async id => {
      await page.locator('nav button[title="설정"]').click();
      const card = page.locator('[data-setting="dictation-model"]');
      const choices = card.locator('input');
      await card.waitFor();
      assert.equal(await choices.count(), Object.keys(models).length);
      for (const [, name, mb] of Object.values(models)) {
        assert.ok((await card.innerText()).includes(name));
        assert.ok((await card.innerText()).includes(mb + ' MB'));
      }
      const selector = 'input[value="' + id + '"]';
      await card.locator(selector).click();
      await card.locator(selector + ':checked').waitFor();
      await page.waitForFunction(async key => (await window.sudal.app.getSettings()).dictationModel === key, id);
      assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'))).dictationModel, id);
      await page.locator('nav button[title="채팅"]').click();
      await switchTo('tab-a');
    };
    const initial = legacy ? 'small' : 'balanced';
    const selection = () => page.evaluate(async () => (await window.sudal.app.getSettings()).dictationModel);
    assert.equal(await selection(), initial);
    await assert.rejects(page.evaluate(() => window.sudal.app.setSettings({ dictationModel: '../unknown' })));
    assert.equal(await selection(), initial);
    if (legacy) {
      assert.deepEqual(await page.evaluate(() => window.sudal.dictation.status()), { model: 'small', status: 'ready' });
      // Move only the test copy out of the way to exercise the install prompt too.
      fs.renameSync(localFile, path.join(profile, 'legacy.bin'));
    }
    await chooseModel(legacy ? 'balanced' : 'small');
    await chooseModel(modelId);
    const draft = '첫 문장. 여기를 바꾸세요. 끝.';
    await input.fill(draft);
    await start.click();
    await phase('setup');
    assert.ok((await composer.innerText()).includes(models[modelId][1]));
    assert.ok((await composer.innerText()).includes(models[modelId][2] + 'MB'));
    assert.equal(await page.evaluate(() => window.micTracks.length), 0);
    const download = composer.locator('[data-dictation-download]');
    if (model) {
      fs.mkdirSync(path.dirname(localFile), { recursive: true });
      if (legacy) fs.renameSync(path.join(profile, 'legacy.bin'), localFile);
      else fs.copyFileSync(model, localFile);
      // A verified local file exercises the whole setup flow without a network request.
      assert.deepEqual(await page.evaluate(() => window.sudal.dictation.status()), { model: modelId, status: 'ready' });
      await download.click();
      await composer.locator('[data-dictation="ready"]').waitFor({ timeout: 70000 });
    } else {
      await download.click();
      await composer.getByText(/50%/).waitFor();
      const interrupted = await waitForMain(() => globalThis.downloads[0]);
      await switchTo('tab-b');
      await cancelled(interrupted);
      await switchTo('tab-a');
      await start.click();
      await download.click();
      await phase('download');
      await input.fill('/');
      const commands = composer.locator('[role="listbox"]');
      await commands.waitFor();
      await input.press('Escape');
      await commands.waitFor({ state: 'hidden' });
      await phase('download');
      await input.fill(draft);
      const transfer = await waitForMain(() => globalThis.downloads[1]);
      await complete(transfer, true);
      await composer.getByText(/준비 중/).waitFor();
      assert.equal(await page.evaluate(() => window.micTracks.length), 0);
      assert.equal(await initializationAt(0), transfer);
      await complete(transfer, false);
      await phase('error');
      assert.match(await composer.locator('[role="alert"]').innerText(), /불러오지 못했습니다/);
      await composer.locator('[data-dictation-retry-init]').click();
      const setup = await initializationAt(1);
      await chooseModel('balanced');
      await cancelled(setup);
      await start.click();
      await phase('setup');
      assert.ok((await composer.innerText()).includes(models.balanced[1]));
      await cancel.click();
      await chooseModel(modelId);
      await start.click();
      // If the local file disappears, offer the download without starting it automatically.
      const retry = await initializationAt(2);
      await app.evaluate(() => { globalThis.installed = null; });
      await complete(retry, true);
      await phase('setup');
      await download.waitFor();
      assert.equal(await app.evaluate(() => globalThis.downloads.length), 2, 'retry must not download');
      await app.evaluate((_, id) => { globalThis.installed = id; }, modelId);
      await start.click();
      await complete(await initializationAt(3), true);
      await phase('ready');
      assert.equal(await app.evaluate(() => globalThis.ready), modelId);
      assert.equal(await app.evaluate(() => globalThis.downloads.length), 2, 'only initialization should be retried');
    }
    assert.equal(await page.evaluate(() => window.micTracks.length), 0);
    assert.deepEqual(await app.evaluate(() => globalThis.preparations), []);
    await input.evaluate(el => el.setSelectionRange(el.value.indexOf('여기'), el.value.indexOf(' 끝.')));
    await start.click();
    const preparation = await recording();
    assert.equal(preparation.model, modelId);
    assert.ok(await input.evaluate(el => el.readOnly));
    if (streaming) {
      assert.equal(await composer.locator('select').count(), 0);
      await page.waitForFunction(() => {
        const live = document.querySelector('[data-dictation-live]');
        return live && !live.querySelector('span') && live.textContent.length > 0;
      });
      assert.equal(await input.inputValue(), draft);
      console.log('Live', await composer.locator('[data-dictation-live]').innerText());
    } else {
      assert.equal(await composer.locator('select').evaluate(el => getComputedStyle(el).textAlignLast), 'center');
    }
    assert.match(await composer.innerText(), /2:00/);
    assert.doesNotMatch(await composer.innerText(), /전송/);
    if (wav) await page.evaluate(() => window.ended);
    else await page.waitForTimeout(450);
    await input.press('Enter');
    await idle();
    assert.equal(await input.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', repeat: true, cancelable: true, bubbles: true,
    }))), false);
    const result = await input.inputValue();
    if (wav) {
      console.log('Transcript', result);
      assert.match(result, modelId === 'tinyEn' ? /^첫 문장\. .*speech.* 끝\.$/i : /^첫 문장\. .*음성.* 끝\.$/);
    } else {
      assert.equal(result, '첫 문장. 음성 입력 끝.');
      const [call] = await app.evaluate(() => globalThis.calls);
      assert.equal(call.language, 'ko');
      assert.equal(call.model, modelId);
      assert.equal(call.id, preparation.id);
      assert.ok(call.bytes > 6000 && call.bytes < 64000);
    }
    assert.ok(await released());
    assert.equal(await input.evaluate(el => el.selectionStart), result.indexOf(' 끝.'));
    await input.press('ControlOrMeta+z');
    assert.equal(await input.inputValue(), draft);
    await input.press('ControlOrMeta+Shift+m');
    const shortcutRecording = await recording();
    await input.press('Escape');
    await idle();
    await cancelled(shortcutRecording.id);
    assert.equal(await input.inputValue(), draft);
    assert.ok(await released());

    await start.click();
    const beforeBlur = await recording();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await idle();
    await cancelled(beforeBlur.id);
    assert.ok(await released());
    assert.equal(await input.inputValue(), draft);
    await start.click();
    const disconnected = await recording();
    await page.evaluate(() => window.micTracks.at(-1).dispatchEvent(new Event('ended')));
    await phase('error');
    await cancelled(disconnected.id);
    assert.ok(await released());
    await cancel.click();
    await page.evaluate(() => { window.denied = true; });
    await start.click();
    await phase('error');
    assert.match(await composer.locator('[role="alert"]').innerText(), /마이크/);
    await cancel.click();
    await page.evaluate(() => { window.denied = false; window.hold = true; });
    await start.click();
    await page.waitForFunction(() => !!window.grant);
    await cancel.click();
    const count = await page.evaluate(() => { window.grant(); return window.micTracks.length; });
    await page.waitForFunction(n => window.micTracks.length > n && window.micTracks.at(-1).readyState === 'ended', count);
    await page.evaluate(() => { window.hold = false; });
    await start.click();
    const tabA = await recording();
    await switchTo('tab-b');
    assert.ok(await released());
    await start.click();
    const tabB = await recording();
    await cancelled(tabA.id);
    await input.press('Escape');
    await idle();
    await cancelled(tabB.id);
    assert.ok(await released());
    assert.equal(await input.inputValue(), '');
    await switchTo('tab-a');
    assert.equal(await input.inputValue(), draft);
    if (!model) {
      const cdp = await page.context().newCDPSession(page);
      for (const shortcut of [true, false]) {
        await input.fill('안');
        await input.evaluate(el => {
          window.committed = false;
          el.addEventListener('compositionend', () => { window.committed = true; }, { once: true });
        });
        await cdp.send('Input.imeSetComposition', { text: '녕', selectionStart: 1, selectionEnd: 1 });
        if (shortcut) await page.keyboard.press('ControlOrMeta+Shift+m');
        else await start.click();
        await recording();
        assert.equal(await input.inputValue(), '안녕');
        assert.ok(await page.evaluate(() => window.committed));
        await input.evaluate(el => el.blur());
        await page.keyboard.press('Escape');
        await idle();
        assert.equal(await input.inputValue(), '안녕');
      }
      await cdp.detach();
      await input.fill('이어서');
      await start.click();
      await recording();
      await composer.locator('select').selectOption('auto');
      await page.waitForTimeout(350);
      await input.evaluate(el => el.blur());
      await page.keyboard.press('ControlOrMeta+Shift+m');
      await idle();
      assert.equal(await input.inputValue(), '이어서 음성 입력');
      assert.equal(await app.evaluate(() => globalThis.calls.at(-1).language), 'auto');
      const pauseRecognition = async () => {
        await input.fill(draft);
        await app.evaluate(() => { globalThis.delay = true; globalThis.resume = null; });
        await start.click();
        await recording();
        assert.equal(await input.inputValue(), draft, 'restoring the original draft must survive re-rendering');
        assert.equal(await composer.locator('select').inputValue(), 'auto');
        await page.waitForTimeout(350);
        await finish.click();
        await phase('transcribing');
        await page.waitForFunction(() => !window.micTracks.some(t => t.readyState === 'live'));
        await waitForMain(() => !!globalThis.resume);
      };
      const resumeRecognition = () => app.evaluate(() => { globalThis.delay = false; globalThis.resume(); });
      await pauseRecognition();
      await switchTo('tab-b');
      await resumeRecognition();
      await switchTo('tab-a');
      assert.equal(await input.inputValue(), draft);
      await pauseRecognition();
      await page.locator('[data-search-button]').first().click();
      const search = page.locator('[data-search-palette] input');
      await search.fill('검색하던 내용');
      await resumeRecognition();
      await idle();
      assert.ok(await search.evaluate(el => el === document.activeElement));
      assert.equal(await search.inputValue(), '검색하던 내용');
      assert.equal(await input.inputValue(), draft + ' 음성 입력');
      await page.keyboard.press('Enter');
      if (await search.isVisible()) await page.keyboard.press('Escape');
      await search.waitFor({ state: 'hidden' });
      assert.equal(await app.evaluate(() => globalThis.sends), 0);

      // Esc closes the active search even if clicking an empty area moved focus to the body.
      for (const blur of [false, true]) {
        await pauseRecognition();
        await page.locator('[data-search-button]').first().click();
        await search.fill('인식 도중 검색');
        if (blur) await search.evaluate(el => el.blur());
        await page.keyboard.press('Escape');
        await search.waitFor({ state: 'hidden', timeout: 2000 });
        await phase('transcribing');
        await resumeRecognition();
        await idle();
        assert.equal(await input.inputValue(), draft + ' 음성 입력');
      }
      // Escape in the composer still cancels the unfinished recognition.
      await pauseRecognition();
      await input.press('Escape');
      await idle();
      await resumeRecognition();
      assert.equal(await input.inputValue(), draft);

      let sequence = 0;
      const emit = event => app.evaluate(({ BrowserWindow }, payload) =>
        BrowserWindow.getAllWindows()[0].webContents.send('chat:event', payload),
      { tabId: 'tab-a', sequence: ++sequence, event: { ...event, ts: Date.now() } });
      await emit({ type: 'status', status: 'running' });
      await start.click();
      await recording();
      await page.keyboard.down('Escape');
      await idle();
      await page.keyboard.down('Escape');
      await page.keyboard.up('Escape');
      assert.deepEqual(await app.evaluate(() => globalThis.aborts), []);

      await input.fill('승인 대기');
      await start.click();
      await recording();
      await emit({ type: 'permission_request', requestId: 'demo', toolUseId: 'demo', tool: 'Read',
        canAlwaysAllow: false, input: { file_path: 'sample.txt' } });
      await emit({ type: 'status', status: 'waiting_permission' });
      const prompt = page.locator('[data-permission-prompt]');
      await prompt.waitFor();
      await page.waitForTimeout(350);
      assert.ok(await input.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Enter');
      await idle();
      assert.equal(await input.inputValue(), '승인 대기 음성 입력');
      assert.deepEqual(await app.evaluate(() => globalThis.answers), []);
      await start.click();
      await recording();
      await prompt.locator('button').first().focus();
      await page.keyboard.press('Escape');
      await idle();
      assert.ok(await released());
      assert.deepEqual(await app.evaluate(() => globalThis.answers), []);
      assert.deepEqual(await app.evaluate(() => globalThis.aborts), []);
      assert.ok(await prompt.isVisible());
      await page.keyboard.press('Enter');
      assert.deepEqual(await app.evaluate(() => globalThis.answers), [{ tab: 'tab-a', id: 'demo', behavior: 'allow' }]);

      // Use the real AudioWorklet in a background test window. No hardware or speech model.
      const settings = page.locator('nav button[title="설정"]');
      const chat = page.locator('nav button[title="채팅"]');
      const wake = page.locator('[data-setting="wake-word"]');
      const listening = composer.locator('[data-wake-status="listening"]');
      const live = () => page.evaluate(() => window.micTracks.filter(t => t.readyState === 'live').length);
      const speak = (reverse = false) => page.evaluate(reverse => window.speak(reverse), reverse);
      const beforeWake = await app.evaluate(() => globalThis.calls.length);
      await page.evaluate(() => {
        window.front = true;
        document.hasFocus = () => window.front;
        window.denied = true;
      });
      await settings.click();
      await wake.waitFor();
      assert.equal(await live(), 0);
      await wake.locator('[data-wake-enroll]').click();
      assert.match(await wake.locator('[role="alert"]').innerText(), /마이크/);
      assert.ok(await released());
      await page.evaluate(() => { window.denied = false; window.hold = true; window.grant = null; });
      await wake.locator('[data-wake-enroll]').click();
      await page.waitForFunction(() => !!window.grant);
      await wake.locator('[data-wake-cancel]').click();
      const pendingTrack = await page.evaluate(() => { window.grant(); return window.micTracks.length; });
      await page.waitForFunction(n => window.micTracks[n]?.readyState === 'ended', pendingTrack);
      // The system permission dialog can take focus while getUserMedia is pending.
      await page.evaluate(() => { window.grant = null; });
      await wake.locator('[data-wake-enroll]').click();
      await page.waitForFunction(() => !!window.grant);
      const backgroundTrack = await page.evaluate(() => {
        window.front = false;
        window.dispatchEvent(new Event('blur'));
        window.grant();
        return window.micTracks.length;
      });
      await page.waitForFunction(n => window.micTracks[n]?.readyState === 'ended', backgroundTrack);
      await page.evaluate(() => {
        window.hold = false;
        const context = new AudioContext();
        navigator.mediaDevices.getUserMedia = async () => {
          await context.resume();
          const out = context.createMediaStreamDestination();
          window.micTracks.push(out.stream.getAudioTracks()[0]);
          window.speak = reverse => new Promise(resolve => {
            const voice = context.createOscillator();
            const frequencies = [360, 1900, 780, 3750, 1250];
            if (reverse) frequencies.reverse();
            const start = context.currentTime + 0.08;
            frequencies.forEach((hz, i) => voice.frequency.setValueAtTime(hz, start + i * 0.16));
            voice.connect(out);
            voice.onended = resolve;
            voice.start(start);
            voice.stop(start + 0.8);
          });
          return out.stream;
        };
        window.front = true;
        window.dispatchEvent(new Event('focus'));
      });
      await wake.locator('[data-wake-samples="0"]').waitFor();
      await wake.locator('[data-wake-cancel]').click();
      assert.ok(await released());
      await wake.locator('[data-wake-enroll]').click();
      for (let i = 0; i < 3; i++) {
        await wake.locator('[data-wake-samples="' + i + '"]').waitFor();
        await speak();
      }
      await wake.locator('[data-wake-enabled]:checked').waitFor();
      assert.ok(await released());
      await chat.click();
      await listening.waitFor();
      await page.evaluate(() => window.micTracks.at(-1).dispatchEvent(new Event('ended')));
      await composer.locator('[data-wake-status="microphone"]').waitFor();
      assert.ok(await released());
      await composer.locator('[data-wake-retry]').click();
      await listening.waitFor();
      const oldTrack = await page.evaluate(() => window.micTracks.length - 1);
      await switchTo('tab-b');
      await listening.waitFor();
      assert.equal(await live(), 1);
      assert.equal(await page.evaluate(i => window.micTracks[i].readyState, oldTrack), 'ended');
      await page.evaluate(() => { window.front = false; window.dispatchEvent(new Event('blur')); });
      await listening.waitFor({ state: 'hidden' });
      assert.ok(await released());
      await page.evaluate(() => { window.front = true; window.dispatchEvent(new Event('focus')); });
      await listening.waitFor();
      await input.fill('두 번째 탭');
      await page.locator('[data-search-button]').first().click();
      await search.fill('호출어가 포커스를 가져가지 않아야 함');
      await speak();
      await page.waitForTimeout(550);
      assert.ok(await search.evaluate(el => el === document.activeElement));
      assert.ok(await listening.isVisible());
      await page.keyboard.press('Escape');
      await search.waitFor({ state: 'hidden' });
      await speak(true);
      await page.waitForTimeout(550);
      assert.ok(await listening.isVisible());
      assert.equal(await input.inputValue(), '두 번째 탭');
      await speak();
      await recording();
      assert.equal(await live(), 1);
      assert.equal(await app.evaluate(() => globalThis.calls.length), beforeWake);
      await speak();
      await input.press('Enter');
      await listening.waitFor();
      assert.equal(await input.inputValue(), '두 번째 탭 음성 입력');
      assert.equal(await app.evaluate(() => globalThis.calls.length), beforeWake + 1);
      await listening.click();
      await listening.waitFor({ state: 'hidden' });
      assert.ok(await released());
      await settings.click();
      assert.equal(await wake.locator('[data-wake-enabled]').isChecked(), false);
      await wake.locator('[data-wake-test]').click();
      await wake.locator('[data-wake-testing]').waitFor();
      await speak();
      assert.match(await wake.locator('[data-wake-result="recognized"]').innerText(), /호출어 듣기/);
      assert.equal(await wake.locator('[data-wake-enabled]').isChecked(), false);
      assert.ok(await released());
      await wake.locator('[data-wake-enabled]').check();
      await chat.click();
      await listening.waitFor();
      await settings.click();
      assert.ok(await released());
      // Existing profiles stay unverified until three fresh speaker samples have succeeded.
      const personal = wake.locator('[data-wake-personal]');
      assert.equal(await personal.isChecked(), false);
      assert.deepEqual(await app.evaluate(() => globalThis.speakerSetups), []);
      await personal.check();
      await wake.locator('[data-wake-samples="0"]').waitFor();
      await wake.locator('[data-wake-cancel]').click();
      assert.equal(await personal.isChecked(), false);
      await personal.check();
      for (let i = 0; i < 3; i++) {
        const prompt = wake.locator('[data-wake-samples="' + i + '"]');
        await prompt.waitFor();
        if (i === 1) {
          await page.evaluate(() => { window.front = false; window.dispatchEvent(new Event('blur')); });
          await prompt.waitFor({ state: 'hidden' });
          assert.ok(await released());
          await page.evaluate(() => { window.front = true; window.dispatchEvent(new Event('focus')); });
          await prompt.waitFor();
        }
        await speak();
      }
      await wake.locator('[data-wake-enabled]:checked').waitFor();
      assert.ok(await personal.isChecked());
      assert.ok(await released());
      assert.deepEqual(await app.evaluate(() => globalThis.speakerChecks), [0, 1, 2]);
      await personal.uncheck();
      await personal.check();
      await chat.click();
      await listening.waitFor();
      assert.match(await listening.innerText(), /내 목소리/);
      assert.deepEqual(await app.evaluate(() => globalThis.speakerSetups), [true, true, false]);
      await page.locator('[data-search-button]').first().click();
      await search.fill('검색 중 화자 확인 차단');
      await speak();
      await page.waitForTimeout(550);
      assert.deepEqual(await app.evaluate(() => globalThis.speakerChecks), [0, 1, 2]);
      await page.keyboard.press('Escape');
      await search.waitFor({ state: 'hidden' });
      await app.evaluate(() => { globalThis.speakerAnswer = 'retry'; });
      await speak();
      await waitForMain(() => globalThis.speakerChecks.length === 4);
      await app.evaluate(() => { globalThis.speakerAnswer = 'mismatch'; });
      await speak();
      await waitForMain(() => globalThis.speakerChecks.length === 5);
      await page.waitForTimeout(200);
      assert.ok(await listening.isVisible());
      await app.evaluate(() => { globalThis.speakerAnswer = 'match'; globalThis.waitForSpeaker = true; });
      await speak();
      await waitForMain(() => globalThis.speakerChecks.length === 6);
      await switchTo('tab-a');
      await listening.waitFor();
      await app.evaluate(() => { globalThis.waitForSpeaker = false; globalThis.releaseSpeaker(); });
      await page.waitForTimeout(200);
      assert.ok(await listening.isVisible());
      await switchTo('tab-b');
      await listening.waitFor();
      await speak();
      await recording();
      await app.evaluate(() => { globalThis.speakerUnavailable = true; });
      await input.press('Escape');
      await composer.locator('[data-wake-status="wakeSpeakerError"]').waitFor();
      assert.ok(await released(), 'missing speaker model must not allow unrestricted listening');
      await settings.click();
      // Recognition tests should run the chat matcher without saving or starting dictation.
      const savedWake = () => JSON.parse(fs.readFileSync(path.join(profile, 'renderer-state.json'), 'utf8'))['dictation.wake.v1'];
      const saved = savedWake();
      const prepared = await app.evaluate(() => globalThis.preparations.length);
      await wake.locator('[data-wake-test]').click();
      await wake.locator('[role="alert"]').waitFor();
      assert.ok(await released());
      await app.evaluate(() => { globalThis.speakerUnavailable = false; });
      const testWake = async () => {
        await wake.locator('[data-wake-test]').click();
        await wake.locator('[data-wake-testing]').waitFor();
      };
      await testWake();
      await page.evaluate(() => { window.front = false; window.dispatchEvent(new Event('blur')); });
      await wake.locator('[data-wake-testing]').waitFor({ state: 'hidden' });
      assert.ok(await released());
      await page.evaluate(() => { window.front = true; window.dispatchEvent(new Event('focus')); });
      await wake.locator('[data-wake-testing]').waitFor();
      await wake.locator('[data-wake-cancel]').click();
      assert.ok(await released());
      // Compress the listening deadline and hold the model reply past it.
      await page.evaluate(() => {
        window.originalTimer = window.setTimeout;
        window.setTimeout = (fn, ms, ...args) => window.originalTimer(fn, ms === 15000 ? 2500 : ms, ...args);
      });
      await app.evaluate(() => { globalThis.waitForSpeaker = true; globalThis.releaseSpeaker = null; });
      await testWake();
      await speak();
      await waitForMain(() => !!globalThis.releaseSpeaker);
      await page.waitForTimeout(2600);
      await app.evaluate(() => { globalThis.waitForSpeaker = false; globalThis.releaseSpeaker(); });
      await wake.locator('[data-wake-result="recognized"]').waitFor();
      await testWake();
      await speak(true);
      await wake.locator('[data-wake-result="phraseMiss"]').waitFor();
      assert.ok(await released());
      await page.evaluate(() => { window.setTimeout = window.originalTimer; });
      await app.evaluate(() => { globalThis.speakerAnswer = 'timeout'; });
      await testWake();
      await speak();
      assert.match(await wake.locator('[role="alert"]').innerText(), /시간/);
      assert.ok(await released());
      for (const [answer, result] of [['mismatch', 'speakerMiss'], ['retry', 'noSpeech'], ['match', 'recognized']]) {
        await app.evaluate((_, answer) => { globalThis.speakerAnswer = answer; }, answer);
        const checks = await app.evaluate(() => globalThis.speakerChecks.length);
        await testWake();
        if (result === 'recognized') {
          await speak(true);
          await wake.locator('[data-wake-stage="listeningAfterMiss"]').waitFor();
          assert.equal(await app.evaluate(() => globalThis.speakerChecks.length), checks);
        }
        await speak();
        await wake.locator('[data-wake-result="' + result + '"]').waitFor();
        assert.ok(await released());
        assert.equal(await app.evaluate(() => globalThis.speakerChecks.length), checks + 1);
      }
      assert.equal(savedWake(), saved);
      assert.equal(await app.evaluate(() => globalThis.preparations.length), prepared);
      await app.evaluate(() => { globalThis.failSave = true; });
      await wake.locator('[data-wake-delete]').click();
      const alert = wake.locator('[role="alert"]');
      await alert.waitFor();
      assert.equal(await wake.locator('[data-wake-enabled]').isChecked(), false);
      assert.ok(await released());
      await app.evaluate(() => { globalThis.failSave = false; });
      await alert.locator('button').click();
      await wake.locator('[data-wake-enabled]').waitFor({ state: 'detached' });
      await chat.click();
      await switchTo('tab-a');
      assert.equal(await input.inputValue(), '승인 대기 음성 입력');
      assert.ok(await released());

      // Keep the audio thread recording while the renderer is busy, then finish
      // before the renderer can handle any of the queued PCM messages.
      await chooseModel('tinyKo');
      await app.evaluate(() => { globalThis.ready = 'tinyKo'; });
      await start.click();
      await phase('recording');
      const before = await waitForMain(() => globalThis.chunkBytes);
      await finish.evaluate(button => {
        const end = performance.now() + 400;
        while (performance.now() < end) { /* simulate a busy UI thread */ }
        button.click();
      });
      await idle();
      const call = await app.evaluate(() => globalThis.calls.at(-1));
      assert.equal(call.language, 'ko');
      assert.ok(call.bytes >= before + 0.2 * 16000 * 2, 'Queued audio was truncated at finish');
      assert.ok(await released());
    } else {
      assert.deepEqual(await page.evaluate(id =>
        window.sudal.dictation.transcribe('silence', new ArrayBuffer(32000), 'ko', id), modelId), { error: 'silent' });
      assert.deepEqual(await page.evaluate(async id => {
        const api = window.sudal.dictation;
        const pending = api.transcribe('cancel-worker', new Int16Array(16000 * 5).fill(1000).buffer, 'ko', id);
        await new Promise(resolve => setTimeout(resolve, 75));
        api.cancel('cancel-worker');
        return pending;
      }, modelId), { error: 'failed' });
    }
    assert.equal(await app.evaluate(() => globalThis.sends), 0);
    assert.deepEqual(errors, []);
    console.log('Voice typing, selection, undo, permission, cancellation, tab switching and no auto-send: passed');
  } catch (error) {
    console.error(await page?.locator('[data-composer]').innerText({ timeout: 1200 }).catch(() => ''));
    throw error;
  } finally {
    await app?.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
