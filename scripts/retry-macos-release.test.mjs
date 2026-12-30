import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRunId, isRunnerAcquisitionFailure, retryMacRelease } from './retry-macos-release.mjs';

const repository = '97kim/sudal';
const root = 'repos/' + repository;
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

// #67에서 두 워크플로의 Windows 작업은 통과하고 macOS 러너만 미할당된 첫 시도.
const pullBuild = {
  ...initial, id: 52753637056, run_number: 79, event: 'pull_request', pull_requests: [{ number: 67 }],
  head_branch: 'feat/live-chat-input', head_sha: '90a1a62c33a773ad6dd18598c8e77ec019859c89',
};
const pullTest = {
  ...pullBuild, id: 52753637067, run_number: 247, name: 'test', path: '.github/workflows/test.yml', workflow_id: 379266559,
};
const pull = {
  state: 'open', base: { repo: { full_name: repository } },
  head: { repo: { full_name: repository }, ref: pullBuild.head_branch, sha: pullBuild.head_sha },
};
const testWin = { ...win, name: 'test (windows-latest)' };
const testMac = { ...mac, name: 'test (macos-latest)', id: 163276541006, labels: ['macos-latest'] };
const buildMac = { ...mac, id: 163276704810, labels: ['macos-26'] };

// main의 test #240 첫 시도에서 Windows는 성공하고 macOS는 러너를 받지 못했다.
const mainTest = {
  ...pullTest, id: 52330021556, run_number: 240, event: 'push', head_branch: 'main',
  head_sha: '77792ffaf11c795e47dc818d55b023c61a1b7d70', pull_requests: [],
};
const mainConfig = {
  event: { action: 'completed', workflow_run: mainTest },
  job: { ...testMac, id: 161846395947 }, otherJobs: [testWin],
};

function fixture({ successfulAt = 2, job = mac, jobPatch = {}, annotations = [annotation, notice],
  otherJobs = [win], retryJobs = otherJobs, event = runEvent, pr = pull, otherRuns = [],
  mainSha = mainTest.head_sha, newer = false, manual = false, postError = false } = {}) {
  const source = event.workflow_run;
  const path = root + '/actions/runs/' + source.id;
  const filter = source.event === 'pull_request' ? 'event=pull_request&branch=feat%2Flive-chat-input&'
    : source.name === 'test' ? 'branch=main&' : '';
  const workflowPath = root + '/actions/workflows/' + source.workflow_id + '/runs?' +
    filter + 'per_page=100';
  let attempt = 1;
  let time = 0;
  const calls = [];
  const messages = [];
  const run = () => ({ ...source, run_attempt: attempt, conclusion: attempt >= successfulAt ? 'success' : 'failure' });
  const deps = {
    now: () => time,
    sleep: async ms => { time += ms; },
    report: m => messages.push(m),
    request: async (target, method = 'GET') => {
      calls.push({ target, method });
      if (target === path) return run();
      if (target === root + '/pulls/67') return pr;
      if (target === root + '/branches/main') return { name: 'main', commit: { sha: mainSha } };
      if (target === workflowPath) {
        if (manual) attempt++;
        return { workflow_runs: [run(), ...otherRuns, ...(newer ? [{ ...run(), id: 9, run_number: source.run_number + 1 }] : [])] };
      }
      if (target.startsWith(path + '/attempts/')) {
        const id = job.id + attempt - 1;
        const jobs = [{ ...job, id, check_run_url: 'https://api.github.com/' + root + '/check-runs/' + id, ...jobPatch },
          ...(attempt === 1 ? otherJobs : retryJobs)];
        return { total_count: jobs.length, jobs };
      }
      if (target.includes('/annotations?')) return annotations;
      if (method === 'POST') {
        assert.equal(target, root + '/actions/jobs/' + (job.id + attempt - 1) + '/rerun');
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

for (const [source, job, windows] of [[pullTest, testMac, testWin], [pullBuild, buildMac, win]]) {
  const config = { event: { action: 'completed', workflow_run: source }, job, otherJobs: [windows] };
  test(`PR #67 ${source.name}에서 해당 macOS 작업만 재시도하고 다른 PR은 무시한다`, async () => {
    const unrelated = { ...source, id: 99, run_number: 999, status: 'in_progress', pull_requests: [{ number: 68 }] };
    const f = fixture({ ...config, successfulAt: 3, retryJobs: [], otherRuns: [unrelated] });
    assert.equal((await f.run()).retries, 2);
    assert.deepEqual(f.calls.filter(c => c.method === 'POST').map(c => c.target),
      [root + '/actions/jobs/' + job.id + '/rerun', root + '/actions/jobs/' + (job.id + 1) + '/rerun']);
    assert.equal(f.calls.filter(c => c.target === root + '/pulls/67').length, 2);
  });

  test(`PR ${source.name}의 Windows 성공과 macOS 할당 실패가 모두 확인돼야 한다`, async () => {
    for (const opts of [
      { otherJobs: [] }, { otherJobs: [{ ...windows, conclusion: 'failure' }] },
      { otherJobs: [windows === win ? testWin : win] }, { job: job === testMac ? buildMac : testMac },
      { jobPatch: { labels: ['ubuntu-24.04'] } }, { jobPatch: { labels: [] } },
      { jobPatch: { runner_id: 42, steps: [{ name: 'Run yarn test' }] } },
      { annotations: [notice] }, { annotations: [{ ...annotation, message: 'The operation was canceled.' }] },
    ]) {
      const f = fixture({ ...config, ...opts });
      assert.equal((await f.run()).retries, 0);
      assert.ok(!f.calls.some(c => c.method === 'POST'));
    }
  });
}

test('닫힌 PR, 변경된 커밋·브랜치, 다른 저장소, 새 실행 또는 수동 재시도는 이전 작업을 재실행하지 않는다', async () => {
  for (const opts of [
    { pr: { ...pull, state: 'closed' } }, { pr: { ...pull, head: { ...pull.head, sha: 'f'.repeat(40) } } },
    { pr: { ...pull, head: { ...pull.head, ref: 'other' } } },
    { pr: { ...pull, head: { ...pull.head, repo: { full_name: 'someone/fork' } } } },
    { newer: true }, { manual: true },
  ]) {
    const f = fixture({ event: { ...runEvent, workflow_run: pullBuild }, job: buildMac, ...opts });
    assert.equal((await f.run()).retries, 0);
    assert.ok(!f.calls.some(c => c.method === 'POST'));
  }
});

test('재시도 직전 PR 연결이 달라진 실행은 중단한다', async () => {
  const f = fixture({ event: { ...runEvent, workflow_run: pullBuild }, job: buildMac });
  const request = f.deps.request;
  let reads = 0;
  f.deps.request = async (target, method) => {
    const result = await request(target, method);
    if (target === root + '/actions/runs/' + pullBuild.id && ++reads === 2) {
      return { ...result, pull_requests: [{ number: 68 }] };
    }
    return result;
  };
  assert.equal((await f.run()).retries, 0);
  assert.equal(reads, 2);
  assert.ok(!f.calls.some(c => c.method === 'POST'));
});

test('포크·불명확한 PR·다른 워크플로·수동 테스트는 조회도 하지 않는다', async () => {
  for (const patch of [
    { head_repository: { full_name: 'someone/fork' } }, { pull_requests: [] },
    { pull_requests: [{ number: 67 }, { number: 68 }] }, { pull_requests: [{ number: '67' }] },
    { name: 'release' }, { path: '.github/workflows/other.yml' }, { event: 'pull_request_target' },
    { event: 'push' }, { head_branch: 'main', event: 'workflow_dispatch' },
  ]) {
    const f = fixture({ event: { ...runEvent, workflow_run: { ...pullTest, ...patch } } });
    assert.equal((await f.run()).retries, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('main test #240은 최신 커밋에서 macOS 테스트만 재실행한다', async () => {
  const f = fixture({ ...mainConfig, otherRuns: [{ ...pullTest, head_branch: 'main', status: 'in_progress' }] });
  assert.deepEqual(await f.run(), { retries: 1, reason: 'main 테스트 성공.' });
  assert.deepEqual(f.calls.filter(c => c.method === 'POST'), [
    { target: root + '/actions/jobs/161846395947/rerun', method: 'POST' },
  ]);
  assert.ok(!f.calls.some(c => c.target.includes('/pulls/')));
});

test('main에 새 커밋이나 새 검사가 있거나 수동 실행이 진행 중이면 재시도하지 않는다', async () => {
  const active = { ...mainTest, id: 7, run_number: 239, event: 'workflow_dispatch', status: 'in_progress' };
  for (const opts of [
    { mainSha: 'f'.repeat(40) }, { mainSha: null }, { newer: true }, { manual: true }, { otherRuns: [active] },
  ]) {
    const f = fixture({ ...mainConfig, ...opts });
    assert.equal((await f.run()).retries, 0);
    assert.ok(!f.calls.some(c => c.method === 'POST'));
  }
});

test('main이 첫 재시도 이후 변경되면 다음 재시도 직전에 중단한다', async () => {
  const f = fixture({ ...mainConfig, successfulAt: 3, retryJobs: [] });
  const request = f.deps.request;
  let reads = 0;
  f.deps.request = async (target, method) => {
    const result = await request(target, method);
    if (target === root + '/branches/main' && ++reads === 2) result.commit.sha = 'f'.repeat(40);
    return result;
  };
  assert.equal((await f.run()).retries, 1);
  assert.equal(reads, 2);
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});

test('main에서도 Windows 실패, 코드 오류, 일반 취소, 잘못된 러너는 재시도하지 않는다', async () => {
  for (const opts of [
    { otherJobs: [] }, { otherJobs: [{ ...testWin, conclusion: 'failure' }] },
    { jobPatch: { runner_id: 12, steps: [{ name: 'Run yarn test' }] } },
    { annotations: [notice] }, { jobPatch: { labels: ['ubuntu-24.04'] } },
  ]) {
    const f = fixture({ ...mainConfig, ...opts });
    assert.equal((await f.run()).retries, 0);
    assert.ok(!f.calls.some(c => c.method === 'POST'));
  }
});

test('main 푸시도 같은 저장소의 test.yml 첫 시도만 허용한다', async () => {
  for (const patch of [
    { head_repository: { full_name: 'other/fork' } }, { path: '.github/workflows/other.yml' },
    { name: 'release' }, { head_branch: 'dev' }, { event: 'workflow_dispatch' }, { run_attempt: 2 },
  ]) {
    const f = fixture({ ...mainConfig, event: { ...runEvent, workflow_run: { ...mainTest, ...patch } } });
    assert.equal((await f.run()).retries, 0);
    assert.deepEqual(f.calls, []);
  }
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
    if (target === root + '/actions/runs/' + initial.id && result.run_attempt > 1) return { ...result, status: 'in_progress', conclusion: null };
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
    if (target === root + '/actions/runs/' + initial.id && result.run_attempt === 2) {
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
