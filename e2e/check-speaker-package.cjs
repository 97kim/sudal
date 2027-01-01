// Run after packaging on the target platform. No window, microphone or model download.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

if (!process.versions.electron) {
  const mac = process.platform === 'darwin';
  const asar = path.resolve(process.env.SUDAL_E2E_ASAR || (mac
    ? 'release/mac-arm64/Sudal.app/Contents/Resources/app.asar'
    : 'release/win-unpacked/resources/app.asar'));
  assert.ok(fs.statSync(asar).isFile());
  const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(), '수달 화자-'));
  try {
    const env = { ...process.env, SUDAL_E2E_ASAR: fs.realpathSync(asar), SUDAL_TEST_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, timeout: 30000, stdio: 'inherit' });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'Packaged speaker check failed');
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
} else {
  const { app, safeStorage } = require('electron');
  app.setPath('userData', process.env.SUDAL_TEST_PROFILE);
  app.commandLine.appendSwitch('use-mock-keychain');
  app.whenReady().then(() => {
    const asar = process.env.SUDAL_E2E_ASAR;
    const worker = path.join(asar, 'out/main/speaker-worker.js');
    assert.ok(fs.existsSync(worker));
    const load = createRequire(worker);
    const binding = process.platform === 'darwin' ? 'sherpa-onnx-darwin-arm64' : 'sherpa-onnx-win-x64';
    assert.ok(load.resolve(binding).startsWith(asar + path.sep));
    assert.equal(typeof load(binding).createSpeakerEmbeddingExtractor, 'function');
    assert.ok(safeStorage.isEncryptionAvailable());
    const sample = 'sudal/campplus/v1:' + Buffer.alloc(192 * 4).toString('base64');
    const encrypted = safeStorage.encryptString(sample);
    assert.ok(encrypted.toString('base64').length <= 2048);
    assert.equal(safeStorage.decryptString(encrypted), sample);
    console.log('Packaged speaker module and profile encryption: passed');
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}
