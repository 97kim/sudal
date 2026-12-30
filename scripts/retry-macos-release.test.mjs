import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRunId, isRunnerAcquisitionFailure, retryMacRelease } from './retry-macos-release.mjs';

const repository = '97kim/sudal';
const root = 'repos/' + repository;
const path = root + '/actions/runs/52352013156';
const workflowPath = root + '/actions/workflows/400551413/runs?per_page=100';
const annotation = { annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' };
const notice = { annotation_level: 'notice', message: 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.' };
const initial = {
  id: 52352013156, name: 'release', path: '.github/workflows/release.yml',
  head_repository: { full_name: repository }, event: 'workflow_dispatch', head_branch: 'main',
  head_sha: '1dafafbdf578b29bbf49afcc24eafe339a91f3d7',
  workflow_id: 400551413, run_number: 76, run_attempt: 1, status: 'completed', conclusion: 'failure',
};
const mac = {
  id: 161921924161, name: 'build (mac)', status: 'completed', conclusion: 'cancelled',
  runner_id: 0, runner_name: '', steps: [],
  check_run_url: 'https://api.github.com/repos/' + repository + '/check-runs/161921924161',
};
const win = { name: 'build (win)', status: 'completed', conclusion: 'success' };
const runEvent = { action: 'completed', workflow_run: initial };

function fixture({ successfulAt = 2, jobPatch = {}, annotations = [annotation, notice],
  otherJobs = [win], retryJobs = otherJobs, event = runEvent, newer = false, manual = false, postError = false } = {}) {
  let attempt = 1;
  let time = 0;
  const calls = [];
  const messages = [];
  const run = () => ({ ...initial, run_attempt: attempt, conclusion: attempt >= successfulAt ? 'success' : 'failure' });
  const deps = {
    now: () => time,
    sleep: async ms => { time += ms; },
    report: m => messages.push(m),
    request: async (target, method = 'GET') => {
      calls.push({ target, method });
      if (target === path) return run();
      if (target === workflowPath) {
        if (manual) attempt++;
        return { workflow_runs: [run(), ...(newer ? [{ ...run(), id: 9, run_number: 77 }] : [])] };
      }
      if (target.startsWith(path + '/attempts/')) {
        const jobs = [{ ...mac, id: mac.id + attempt - 1, ...jobPatch }, ...(attempt === 1 ? otherJobs : retryJobs)];
        return { total_count: jobs.length, jobs };
      }
      if (target.includes('/annotations?')) return annotations;
      if (method === 'POST') {
        assert.equal(target, root + '/actions/jobs/' + (mac.id + attempt - 1) + '/rerun');
        if (postError) throw new Error('POST response unavailable');
        attempt++;
        return;
      }
      assert.fail('Unexpected request: ' + target);
    },
  };
  return { calls, messages, deps, event, run: () => retryMacRelease({ event, repository }, deps) };
}

test('실제 0.30.0 #76 러너 미할당 자료만 성공적으로 분류한다', () => {
  assert.equal(isRunnerAcquisitionFailure(mac, [annotation, notice]), true);
  assert.equal(checkRunId(mac, repository), String(mac.id));
  assert.equal(checkRunId({ ...mac, check_run_url: 'https://example.com/repos/97kim/sudal/check-runs/1' }, repository), null);
  assert.equal(checkRunId({ ...mac, check_run_url: 'https://api.github.com/repos/other/repo/check-runs/1' }, repository), null);
  for (const patch of [
    { name: 'build (win)' }, { status: 'in_progress' }, { conclusion: 'success' },
    { runner_id: 1 }, { runner_name: 'runner' }, { steps: [{ name: 'Set up job', conclusion: 'failure' }] },
    { steps: [{ name: 'Run yarn test', conclusion: 'failure' }] }, { steps: undefined },
  ]) assert.equal(isRunnerAcquisitionFailure({ ...mac, ...patch }, [annotation]), false);
  for (const ann of [[notice], [], [{ ...annotation, annotation_level: 'notice' }],
    [{ ...annotation, message: 'Internal server error.' }], [{ ...annotation, message: 'The operation was canceled.' }]]) {
    assert.equal(isRunnerAcquisitionFailure(mac, ann), false);
  }
});

test('macOS 잡 ID만 POST하고 해당 run의 성공을 확인한다', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), { retries: 1, reason: '릴리스 성공.' });
  assert.deepEqual(f.calls.filter(c => c.method === 'POST'), [
    { target: root + '/actions/jobs/' + mac.id + '/rerun', method: 'POST' },
  ]);
});

test('매번 최신 시도의 다른 macOS 잡 ID로 최대 5회만 재실행한다', async () => {
  const f = fixture({ successfulAt: Infinity });
  await assert.rejects(f.run(), /5회 소진/);
  assert.deepEqual(f.calls.filter(c => c.method === 'POST').map(c => c.target),
    Array.from({ length: 5 }, (_, i) => root + '/actions/jobs/' + (mac.id + i) + '/rerun'));
});

test('다섯 번째 재실행이 성공하면 정상 종료한다', async () => {
  const f = fixture({ successfulAt: 6 });
  assert.deepEqual(await f.run(), { retries: 5, reason: '릴리스 성공.' });
});

test('첫 시도에서 Windows 빌드 한 건의 성공을 확인할 수 없으면 재실행하지 않는다', async () => {
  const prepare = { name: 'prepare', status: 'completed', conclusion: 'success' };
  for (const otherJobs of [
    [prepare], [win, win], [{ name: win.name, status: 'completed' }],
    [{ ...win, conclusion: null }], [{ ...win, conclusion: 'skipped' }],
    [{ ...win, status: 'in_progress' }], [{ name: win.name, conclusion: 'success' }],
  ]) {
    const f = fixture({ otherJobs });
    assert.equal((await f.run()).retries, 0);
    assert.ok(!f.calls.some(c => c.method === 'POST'));
  }
});

test('Windows 성공을 확인한 뒤에는 macOS만 포함된 재시도도 처리한다', async () => {
  const f = fixture({ successfulAt: 3, retryJobs: [] });
  assert.deepEqual(await f.run(), { retries: 2, reason: '릴리스 성공.' });
});

test('재시도 목록에 Windows 빌드가 다시 나타나면 그 결과도 확인한다', async () => {
  const f = fixture({ successfulAt: 3, retryJobs: [{ ...win, conclusion: null }] });
  assert.equal((await f.run()).retries, 1);
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});

test('테스트/컴파일 실패, 일반 취소, 동반 Windows 실패는 재실행하지 않는다', async () => {
  for (const opts of [
    { jobPatch: { conclusion: 'failure', runner_id: 42, steps: [{ name: 'Run yarn test', conclusion: 'failure' }] } },
    { annotations: [notice] },
    { otherJobs: [{ ...win, conclusion: 'failure' }] },
    { jobPatch: { check_run_url: 'https://example.com/check-runs/1' } },
  ]) {
    const f = fixture(opts);
    assert.equal((await f.run()).retries, 0);
    assert.equal(f.calls.filter(c => c.method === 'POST').length, 0);
  }
});

test('재시도 중 다른 원인의 실패가 나면 중단한다', async () => {
  const f = fixture({ successfulAt: Infinity });
  const request = f.deps.request;
  f.deps.request = async (target, method) => {
    const result = await request(target, method);
    if (target.includes('/attempts/2/jobs')) {
      result.jobs[0] = { ...result.jobs[0], runner_id: 11, steps: [{ name: 'Run yarn package', conclusion: 'failure' }] };
    }
    return result;
  };
  assert.equal((await f.run()).retries, 1);
});

test('신뢰하지 않는 이벤트나 후속 attempt 이벤트에서는 API도 호출하지 않는다', async () => {
  for (const patch of [
    { event: 'pull_request' }, { event: 'workflow_dispatch', head_branch: 'other' },
    { head_repository: { full_name: 'someone/fork' } }, { name: 'test' },
    { run_attempt: 2 }, { conclusion: 'success' }, { path: '.github/workflows/other.yml' },
  ]) {
    const f = fixture({ event: { ...runEvent, workflow_run: { ...initial, ...patch } } });
    assert.equal((await f.run()).retries, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('새 릴리스나 사람의 재실행과 경합하면 이전 잡을 재요청하지 않는다', async () => {
  for (const opts of [{ newer: true }, { manual: true }]) {
    const f = fixture(opts);
    assert.equal((await f.run()).retries, 0);
    assert.equal(f.calls.filter(c => c.method === 'POST').length, 0);
  }
});

test('쓰기 요청 실패/응답 불명은 재전송하지 않는다', async () => {
  const f = fixture({ postError: true });
  await assert.rejects(f.run(), /POST response unavailable/);
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});

test('재실행이 시작되지 않거나 완료되지 않으면 제한 시간 후 중단한다', async () => {
  const f = fixture({ successfulAt: Infinity });
  const request = f.deps.request;
  f.deps.request = async (target, method) => {
    const result = await request(target, method);
    if (target === path && result.run_attempt > 1) return { ...result, status: 'in_progress', conclusion: null };
    return result;
  };
  await assert.rejects(f.run(), /시간 초과/);
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});

test('재실행 POST 후 GitHub 상태 반영 지연/실행 중 상태를 기다리고 중복 POST하지 않는다', async () => {
  const f = fixture();
  const request = f.deps.request;
  let reads = 0;
  f.deps.request = async (target, method) => {
    const result = await request(target, method);
    if (target === path && result.run_attempt === 2) {
      reads++;
      if (reads === 1) return { ...initial };
      if (reads === 2) return { ...result, status: 'in_progress', conclusion: null };
    }
    return result;
  };
  assert.deepEqual(await f.run(), { retries: 1, reason: '릴리스 성공.' });
  assert.equal(reads, 3);
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});
