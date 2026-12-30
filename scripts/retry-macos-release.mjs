import { readFile, appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const MAX_RETRIES = 5;
const WAIT_TIMEOUT_MS = 65 * 60_000;
const POLL_MS = 30_000;
const BUILD = { name: 'release', path: '.github/workflows/release.yml', mac: 'build (mac)', win: 'build (win)' };
const TEST = { name: 'test', path: '.github/workflows/test.yml', mac: 'test (macos-latest)', win: 'test (windows-latest)' };
const RUNNER_UNAVAILABLE = /^The job was not acquired by Runner of type hosted even after multiple attempts\.?$/i;
// Github가 실제 잡에 표시한 할당 오류만 판별한다. 용량 경고( notice )나
// 일반적인 "Internal server error" 단독 문자열, timeout, 사용자 취소는 부족하다.

function trustedRelease(run, repository) {
  return run?.name === BUILD.name && run.path === BUILD.path &&
    run.head_repository?.full_name === repository &&
    ((run.event === 'workflow_dispatch' && run.head_branch === 'main') ||
      (run.event === 'push' && typeof run.head_branch === 'string' && /^v\d+\.\d+\.\d+(?:[-+].+)?$/.test(run.head_branch)));
}

function pullNumber(run) {
  const pulls = run?.pull_requests;
  if (!Array.isArray(pulls) || pulls.length !== 1) return null;
  const number = pulls[0]?.number;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function retryTarget(run, repository) {
  if (trustedRelease(run, repository)) return BUILD;
  if (run?.head_repository?.full_name !== repository || typeof run.head_branch !== 'string' || !run.head_branch) return null;
  const target = [BUILD, TEST].find(w => run.name === w.name && run.path === w.path);
  if (run.event === 'push' && run.head_branch === 'main' && target === TEST) return TEST;
  return run.event === 'pull_request' && pullNumber(run) ? target : null;
}

// 동일 워크플로에서 실행 그룹이 같은 작업끼리만 비교한다.
async function isLatestRun(run, root, request, filter, sameGroup) {
  const query = new URLSearchParams({ ...filter, per_page: 100 });
  const path = root + '/actions/workflows/' + run.workflow_id + '/runs?' + query;
  const { workflow_runs: recent } = await request(path);
  return Array.isArray(recent) && recent.some(r => r.id === run.id) &&
    !recent.some(r => r.id !== run.id && sameGroup(r) && (r.run_number > run.run_number || r.status !== 'completed'));
}

async function isCurrentMainTest(run, root, repository, request) {
  // test.yml은 main 푸시와 main의 수동 검사가 같은 실행 그룹을 쓴다.
  const latest = await isLatestRun(run, root, request, { branch: 'main' }, r =>
    r.head_repository?.full_name === repository && r.head_branch === 'main' &&
    (r.event === 'push' || r.event === 'workflow_dispatch'));
  if (!latest) return false;
  // 새 커밋의 검사가 아직 실행 목록에 나타나지 않았을 수도 있다.
  const branch = await request(root + '/branches/main');
  return branch.name === 'main' && branch.commit?.sha === run.head_sha;
}

async function isCurrentPullRun(run, root, repository, request) {
  const number = pullNumber(run);
  const filter = { event: 'pull_request', branch: run.head_branch };
  if (!await isLatestRun(run, root, request, filter, r => pullNumber(r) === number)) return false;

  // 대기 중 닫히거나 새 커밋이 올라온 PR의 예전 검사를 다시 시작하지 않는다.
  const pr = await request(root + '/pulls/' + number);
  return pr.state === 'open' && pr.base?.repo?.full_name === repository &&
    pr.head?.repo?.full_name === repository && pr.head.ref === run.head_branch && pr.head.sha === run.head_sha;
}

function endedUnsuccessfully(run) {
  return run.status === 'completed' && ['failure', 'cancelled'].includes(run.conclusion);
}

function sameRun(a, b) {
  return a.id === b.id && a.workflow_id === b.workflow_id && a.run_number === b.run_number &&
    a.name === b.name && a.path === b.path && a.event === b.event &&
    a.head_repository?.full_name === b.head_repository?.full_name &&
    a.head_branch === b.head_branch && a.head_sha === b.head_sha &&
    (a.event !== 'pull_request' || pullNumber(a) === pullNumber(b));
}

function sameAttempt(a, b) {
  return sameRun(a, b) && a.run_attempt === b.run_attempt && a.status === b.status && a.conclusion === b.conclusion;
}

export function checkRunId(job, repository) {
  const prefix = 'https://api.github.com/repos/' + repository + '/check-runs/';
  const url = job?.check_run_url;
  if (typeof url !== 'string' || !url.startsWith(prefix)) return null;
  const id = url.slice(prefix.length);
  return /^\d+$/.test(id) ? id : null;
}

export function isUnassignedMacJob(job) {
  return (job?.name === BUILD.mac || job?.name === TEST.mac) && job.status === 'completed' &&
    ['failure', 'cancelled'].includes(job.conclusion) &&
    (job.runner_id === 0 || job.runner_id === null) &&
    (job.runner_name === '' || job.runner_name === null) &&
    Array.isArray(job.steps) && job.steps.length === 0;
}

export function isRunnerAcquisitionFailure(job, annotations) {
  return isUnassignedMacJob(job) && Array.isArray(annotations) &&
    annotations.some(a => a.annotation_level === 'failure' &&
      typeof a.message === 'string' && RUNNER_UNAVAILABLE.test(a.message.trim()));
}

async function waitForAttempt(path, previous, { request, sleep, now }) {
  const deadline = now() + WAIT_TIMEOUT_MS;
  while (now() < deadline) {
    const run = await request(path);
    // 동일 run에 수동 재시도가 겹치거나 head가 변경된 경우 제어권을 놓는다.
    if (!sameRun(run, previous) || run.run_attempt > previous.run_attempt + 1) return null;
    if (run.run_attempt === previous.run_attempt + 1 && run.status === 'completed') return run;
    await sleep(POLL_MS);
  }
  throw new Error('재시도 결과 확인 시간 초과. 실행 중일 수 있으므로 추가 재시도하지 않습니다.');
}

export async function retryMacRelease({ event, repository }, deps) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '')) throw new Error('Invalid repository');
  const { request, sleep, now = Date.now, report = console.log } = deps;
  const initial = event?.workflow_run;
  const target = retryTarget(initial, repository);
  const mainTest = target === TEST && initial.event === 'push';
  let retries = 0;
  const finish = (reason) => {
    report(reason);
    return { retries, reason };
  };
  if (event?.action !== 'completed' || !target ||
      initial.run_attempt !== 1 || !endedUnsuccessfully(initial) ||
      !Number.isSafeInteger(initial.id) || !Number.isSafeInteger(initial.workflow_id) ||
      !Number.isSafeInteger(initial.run_number) || !/^[a-f0-9]{40}$/.test(initial.head_sha ?? '')) {
    return finish('자동 재시도 대상인 최초 실패/취소 이벤트가 아닙니다.');
  }

  const root = 'repos/' + repository;
  const runPath = root + '/actions/runs/' + initial.id;
  let run = await request(runPath);
  if (!sameAttempt(run, initial)) return finish('이미 실행 상태가 바뀌어 재시도하지 않습니다.');

  while (true) {
    if (run.status === 'completed' && run.conclusion === 'success') {
      if (mainTest) return finish('main 테스트 성공.');
      return finish(run.event === 'pull_request' ? 'PR ' + run.name + ' 검증 성공.' : '릴리스 성공.');
    }
    if (!endedUnsuccessfully(run)) return finish('실패/취소로 끝난 실행이 아닙니다.');

    const { total_count, jobs } = await request(runPath + '/attempts/' + run.run_attempt + '/jobs?per_page=100');
    if (!Array.isArray(jobs) || jobs.length !== total_count) return finish('잡 목록을 모두 확인할 수 없어 재시도하지 않습니다.');
    // 첫 시도에서 Windows 성공을 확인하면 이후 macOS 단독 재시도 목록에서는 빠져도 된다.
    const windows = jobs.filter(j => j.name === target.win);
    if ((run.run_attempt === 1 && windows.length === 0) || windows.length > 1 ||
        windows.some(j => j.status !== 'completed' || j.conclusion !== 'success')) {
      return finish('Windows 작업 성공을 확인할 수 없어 재시도하지 않습니다.');
    }
    // 함께 실패한 다른 잡은 자동 재시도 범위 밖이므로 멈춘다.
    if (jobs.some(j => j.name !== target.mac && ['failure', 'cancelled', 'timed_out', 'action_required'].includes(j.conclusion))) {
      return finish('macOS 이외의 실패가 있어 수동 확인이 필요합니다.');
    }
    const macs = jobs.filter(j => j.name === target.mac);
    if (macs.length !== 1 || !isUnassignedMacJob(macs[0])) {
      return finish('macOS 러너 미할당 상태가 아닙니다. 코드/테스트 오류 또는 일반 취소는 재시도하지 않습니다.');
    }
    const mac = macs[0];
    // PR 검증과 main 테스트는 표시 이름과 실제 요청한 플랫폼을 함께 확인한다.
    if ((mainTest || run.event === 'pull_request') && !(mac.labels?.length === 1 && /^macos-(latest|\d+)$/.test(mac.labels[0]))) {
      return finish('macOS 호스팅 러너를 요청한 작업인지 확인할 수 없습니다.');
    }
    const check = checkRunId(mac, repository);
    if (!check || !Number.isSafeInteger(mac.id)) return finish('잡 ID 또는 검사 ID를 확인할 수 없습니다.');
    const annotations = await request(root + '/check-runs/' + check + '/annotations?per_page=100');
    if (!isRunnerAcquisitionFailure(mac, annotations)) return finish('확인된 호스팅 러너 할당 실패 annotation이 없습니다.');
    if (retries >= MAX_RETRIES) {
      throw new Error('macOS 러너 할당 실패 자동 재시도 5회 소진. 기존 실행에서 수동 확인이 필요합니다.');
    }

    // 바로 재요청하지 않고 부하에 여유를 준다 (1, 2, 3, 4, 5분).
    report('macOS 호스팅 러너 미할당 확인: run ' + run.id + ', job ' + mac.id +
      ', 자동 재시도 ' + (retries + 1) + '/' + MAX_RETRIES);
    await sleep((retries + 1) * 60_000);

    if (mainTest) {
      if (!await isCurrentMainTest(run, root, repository, request)) {
        return finish('main의 최신 커밋과 검사인지 확인할 수 없어 재시도하지 않습니다.');
      }
    } else if (run.event === 'pull_request') {
      if (!await isCurrentPullRun(run, root, repository, request)) {
        return finish('열린 PR의 최신 실행이 아니므로 재시도하지 않습니다.');
      }
    } else {
      // 정식 릴리즈는 publish 동시 실행 그룹을 공유한다.
      if (!await isLatestRun(run, root, request, {}, r => trustedRelease(r, repository))) {
        return finish('다른 활성 릴리스 또는 더 새 릴리스가 있어 이전 릴리스를 자동 재시도하지 않습니다.');
      }
    }
    const current = await request(runPath);
    if (!sameAttempt(current, run)) return finish('다른 실행 또는 수동 재시도가 이미 시작됐습니다.');

    // GitHub의 개별 job 재시도는 해당 job에 의존하는 verify/publish도 원래
    // 조건대로 재개한다. 전체 workflow 또는 Windows 성공 잡은 재실행하지 않는다.
    // POST가 실패/응답 불명일 때 자동 반복하지 않는다.
    await request(root + '/actions/jobs/' + mac.id + '/rerun', 'POST');
    retries++;
    report('개별 macOS 잡 재시도 요청 수락: ' + mac.id);
    const next = await waitForAttempt(runPath, run, { request, sleep, now });
    if (!next) return finish('다른 재실행이 감지되어 제어 작업을 종료합니다.');
    run = next;
  }
}

async function main() {
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_run' || !process.env.GH_TOKEN) {
    throw new Error('GitHub workflow_run context and GH_TOKEN are required');
  }
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const repository = process.env.GITHUB_REPOSITORY;
  async function request(path, method = 'GET') {
    // 신뢰하는 고정 API 호스트와 검증한 ID만 사용한다. 응답 본문/토큰은
    // 실패 로그에 출력하지 않고, POST를 자동 재전송하지 않는다.
    const res = await fetch('https://api.github.com/' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: 'Bearer ' + process.env.GH_TOKEN,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) throw new Error('GitHub API ' + method + ' ' + path + ' failed: HTTP ' + res.status);
    if (method === 'POST') return;
    return res.json();
  }
  const lines = [];
  try {
    await retryMacRelease({ event, repository }, { request, sleep, report: line => { console.log(line); lines.push(line); } });
  } catch (error) {
    lines.push(error.message);
    throw error;
  } finally {
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
