#!/usr/bin/env node
// N12 · E2: 복원 명세(wire-spec-v1) 여러 개를 한 번에 N07 평가기에 연결하고, 실행할 수 없는 이유를 남긴다.
//
// 분석 결과 하나 = 자동 생성 클라이언트 하나. 클라이언트는 모델 코드를 실행하지 않고 scripts/wire-spec.mjs로
// 요청을 만든다. 케이스 입력은 두 가지다.
//   replay  (기본, test_type socket): 공개 캡처의 클라이언트 바이트를 복원 명세로 해석한 뒤 복원 명세로 다시 만들어
//           보낸다. 기대 응답은 같은 세션에서 서버가 실제로 보낸 바이트다. 정답·숨은 입력을 쓰지 않는다.
//   vectors (test_type unseen_input): 평가 환경의 입력 파일 {cases:[{id, request_hex, expected_hex}]}을 같은 방식으로
//           쓴다. 숨은 입력은 평가 담당이 자기 환경에서만 넣는다. 이 스크립트는 그 내용을 요약에 복사하지 않는다.
// 요청을 다 보낸 뒤 쓰기 방향을 닫는다(half_close). 공개 N10 서버는 원래 바이트를 재생할 때도 half-close가 있어야
// 응답을 마치고 연결을 닫는다(없으면 6/6 timeout, 있으면 6/6 일치). --no-half-close로 끌 수 있다.
// 복원 명세로 표현·재생성할 수 없는 케이스는 보내지 않고 N03 규칙대로 fail + notes "명세 공백"으로 따로 기록한다.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeMessage, encodeMessage, validateWireSpec } from './wire-spec.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const N07 = join(ROOT, 'scripts/n07-evaluate.py');
const STREAMS = join(ROOT, 'scripts/pcap-tcp-streams.py');
const MAX_FRAME = 4096;
const MAX_ANALYSIS_BYTES = 2 * 1024 * 1024;
// N03 results.csv 23열(#13의 RESULT_FIELDS와 같은 순서). 명세 공백 행에 쓴다.
export const RESULT_FIELDS = ['run_id', 'experiment', 'condition', 'repeat', 'client_version', 'client_origin', 'test_type',
  'net_delay_ms', 'loss_pct', 'case_id', 'verdict', 'expected_text', 'actual_text', 'expected_hex', 'actual_hex',
  'first_diff_offset', 'server_closed', 'error', 'elapsed_ms', 'description', 'started_at', 'code_commit', 'notes'];

export const NO_CLIENT_TEXT = {
  read_error: '분석 파일을 읽지 못함',
  analysis_failed: 'N09 분석 실패(명세 없음)',
  not_live_model: '실제 모델 결과가 아님(모의·미호출)',
  missing_run_metadata: '분석 ID·조건·회차 없음',
  spec_invalid: 'wire-spec-v1 검증 실패',
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });

/** 분석 결과 하나를 읽어 클라이언트를 만들 수 있는지 판정한다. 던지지 않는다. */
export function classifyAnalysis(file) {
  const out = {
    file, file_sha256: null, analysis_run_id: null, preparation_run_id: null, condition: null, repeat: null,
    model: null, spec_sha256: null, status: 'no_client', reason_code: null, reason: null, spec: null, unknowns: [],
  };
  let analysis;
  try {
    if (statSync(file).size > MAX_ANALYSIS_BYTES) throw new Error(`${MAX_ANALYSIS_BYTES}바이트 초과`);
    const raw = readFileSync(file);
    out.file_sha256 = sha256(raw);
    analysis = JSON.parse(raw.toString('utf8'));
    if (analysis?.n12_fixture && analysis.analysis) analysis = analysis.analysis;
    if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) throw new Error('JSON 객체가 아님');
  } catch (error) {
    return { ...out, reason_code: 'read_error', reason: error.message };
  }
  out.analysis_run_id = analysis.analysis_run_id ?? (analysis.task === 'N09-live' ? analysis.run_id : null) ?? null;
  out.preparation_run_id = analysis.preparation_run_id ?? null;
  out.condition = analysis.condition ?? null;
  out.repeat = analysis.repeat ?? null;
  out.model = analysis.model?.returned ?? analysis.model?.requested ?? null;
  out.unknowns = Array.isArray(analysis.unknowns) ? analysis.unknowns : [];
  if (analysis.spec !== undefined && analysis.spec !== null) out.spec_sha256 = sha256(JSON.stringify(analysis.spec));

  const reject = (code, reason) => ({ ...out, reason_code: code, reason });
  if (analysis.success === false) {
    const e = analysis.error ?? {};
    return reject('analysis_failed', `${e.code ?? 'ANALYSIS_FAILED'}${e.stage ? ` (stage ${e.stage})` : ''}${e.message ? `: ${String(e.message).slice(0, 200)}` : ''}`);
  }
  if (analysis.success !== true || analysis.model_called !== true || analysis.runtime?.execution_backend !== 'real') {
    return reject('not_live_model', `success=${analysis.success}, model_called=${analysis.model_called}, backend=${analysis.runtime?.execution_backend}`);
  }
  if (typeof out.analysis_run_id !== 'string' || !['A', 'B'].includes(out.condition) || !Number.isInteger(out.repeat) || out.repeat < 1) {
    return reject('missing_run_metadata', `analysis_run_id=${out.analysis_run_id}, condition=${out.condition}, repeat=${out.repeat}`);
  }
  try {
    validateWireSpec(analysis.spec);
  } catch (error) {
    return reject('spec_invalid', error.message);
  }
  return { ...out, status: 'client', spec: analysis.spec };
}

/**
 * 원래 클라이언트 바이트를 복원 명세로 메시지 단위로 해석하고, 해석한 값으로 요청을 다시 만든다.
 * 해석·재생성이 안 되면 gap 사유를 돌려준다(보내지 않음).
 */
export function rebuildRequest(spec, bytes) {
  const frames = [];
  let rest = Buffer.from(bytes);
  let identical = true;
  if (rest.length === 0) return { gap: '원래 요청 바이트가 없음' };
  while (rest.length > 0) {
    let decoded;
    try {
      decoded = decodeMessage(spec, 'request', rest.subarray(0, MAX_FRAME));
    } catch (error) {
      return { gap: `${frames.length + 1}번째 요청 메시지를 복원 명세로 해석하지 못함: ${error.message}` };
    }
    if (!decoded.complete) return { gap: `${frames.length + 1}번째 요청 메시지가 복원 명세로 끝나지 않음(남은 ${rest.length}바이트, 필요 ${decoded.needed}바이트)` };
    if (decoded.bytes_consumed === 0) return { gap: '복원 명세가 0바이트 메시지를 만듦' };
    let frame;
    try {
      frame = encodeMessage(spec, 'request', { ...decoded.values });
    } catch (error) {
      return { gap: `${frames.length + 1}번째 요청을 복원 명세로 다시 만들지 못함: ${error.message}` };
    }
    if (!frame.equals(rest.subarray(0, decoded.bytes_consumed))) identical = false;
    frames.push(frame);
    rest = rest.subarray(decoded.bytes_consumed);
  }
  return { frames, identical };
}

/** 받은 응답 바이트가 복원 명세의 응답 메시지 몇 개로 끝까지 해석되는지 센다. */
export function decodeResponses(spec, hex) {
  let rest = Buffer.from(hex ?? '', 'hex');
  let messages = 0;
  while (rest.length > 0) {
    try {
      const decoded = decodeMessage(spec, 'response', rest.subarray(0, MAX_FRAME));
      if (!decoded.complete || decoded.bytes_consumed === 0) return { complete: false, messages, reason: '응답이 복원 명세로 끝나지 않음' };
      messages += 1;
      rest = rest.subarray(decoded.bytes_consumed);
    } catch (error) {
      return { complete: false, messages, reason: error.message };
    }
  }
  return { complete: messages > 0, messages, reason: messages > 0 ? null : '응답 없음' };
}

/** 케이스 원천 → N07 케이스 파일 + 명세 공백 목록. */
export function buildCases(spec, sources, { halfClose = true, testType }) {
  const cases = [];
  const gaps = [];
  let reencodeDiffers = 0;
  for (const source of sources) {
    const rebuilt = rebuildRequest(spec, Buffer.from(source.request_hex, 'hex'));
    if (rebuilt.gap) { gaps.push({ case_id: source.id, reason: rebuilt.gap, expected_hex: source.expected_hex, description: source.description }); continue; }
    if (!rebuilt.identical) reencodeDiffers += 1;
    cases.push({
      id: source.id,
      description: `${source.description ?? ''}${rebuilt.identical ? '' : ' [복원 명세로 다시 만든 요청이 원래 바이트와 다름]'}`.trim(),
      send_hex: rebuilt.frames.map((frame) => frame.toString('hex')),
      expect_hex: source.expected_hex,
      ...(halfClose ? { half_close: true } : {}),
    });
  }
  return {
    file: { name: `n12-e2-${testType}`, description: 'Requests rebuilt with a model wire-spec-v1; expected bytes from the source', defaults: { timeout_s: 3, chunk_delay_ms: 2 }, cases },
    gaps, reencode_differs: reencodeDiffers,
  };
}

/** 공개 캡처에서 세션별 (클라이언트 바이트, 서버 바이트)를 뽑는다. */
export function sourcesFromPcap(pcap) {
  const run = spawnSync('python3', ['-I', STREAMS, '--pcap', pcap], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw fail('PCAP', `캡처를 읽지 못함: ${run.stderr.trim()}`);
  const parsed = JSON.parse(run.stdout);
  const sources = [];
  const skipped = [];
  for (const session of parsed.sessions) {
    const request = session.client_to_server.payload_hex;
    const response = session.server_to_client.payload_hex;
    if (request === null || response === null || session.client_to_server.has_gaps || session.server_to_client.has_gaps) {
      skipped.push({ session_id: session.session_id, reason: '캡처에 빈 구간·충돌이 있어 바이트를 확정할 수 없음' });
      continue;
    }
    sources.push({ id: `session-${session.session_id}`, request_hex: request, expected_hex: response, description: `공개 캡처 세션 ${session.session_id} 재생` });
  }
  return { sources, skipped, pcap_sha256: parsed.pcap_sha256 };
}

export function sourcesFromVectors(file) {
  const raw = readFileSync(file);
  const parsed = JSON.parse(raw.toString('utf8'));
  if (!Array.isArray(parsed.cases) || parsed.cases.length === 0) throw fail('VECTORS', '입력 파일에 cases가 없음');
  const ids = new Set();
  const sources = parsed.cases.map((c, i) => {
    if (typeof c.id !== 'string' || !c.id || ids.has(c.id)) throw fail('VECTORS', `${i + 1}번째 케이스 id가 없거나 중복`);
    ids.add(c.id);
    for (const key of ['request_hex', 'expected_hex']) if (typeof c[key] !== 'string' || !/^(?:[0-9a-fA-F]{2})*$/.test(c[key])) throw fail('VECTORS', `${c.id}: ${key}가 hex가 아님`);
    return { id: c.id, request_hex: c.request_hex, expected_hex: c.expected_hex, description: typeof c.description === 'string' ? c.description : '' };
  });
  return { sources, skipped: [], vectors_sha256: sha256(raw) };
}

function gitCommit() {
  const head = spawnSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const dirty = spawnSync('git', ['-C', ROOT, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' });
  if (head.status !== 0) return null;
  return `${head.stdout.trim()}${dirty.stdout.trim() ? '-dirty' : ''}`;
}

export function n07SupportsConditions() {
  const help = spawnSync('python3', [N07, '--help'], { encoding: 'utf8' });
  return help.status === 0 && help.stdout.includes('--experiment') && help.stdout.includes('--client-version');
}

const csvCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

function percent(num, den) {
  if (!den) return { count: `${num}/${den}`, percent: null };
  return { count: `${num}/${den}`, percent: Math.round((num / den) * 1000) / 10 };
}

/** 한 번의 일괄 실행. */
export function runBatch(options) {
  const {
    analyses, mode = 'replay', pcap, vectors, binary, target, outDir, experiment = 'E2',
    testType = mode === 'vectors' ? 'unseen_input' : 'socket', halfClose = true, planned = 5, dryRun = false,
    netDelayMs = 0, lossPct = 0,
  } = options;
  if (!analyses?.length) throw fail('ARGS', '--analyses가 필요함');
  if (existsSync(outDir)) throw fail('ARGS', `${outDir}가 이미 있음(덮어쓰지 않음)`);
  if (!dryRun && !binary === !target) throw fail('ARGS', '--binary와 --target 중 하나만 지정');
  mkdirSync(outDir, { recursive: true });

  const source = mode === 'vectors' ? sourcesFromVectors(vectors) : sourcesFromPcap(pcap);
  const supports = dryRun ? null : n07SupportsConditions();
  const commit = gitCommit();
  const startedAt = new Date().toISOString();
  const rows = [];

  for (const file of analyses) {
    const info = classifyAnalysis(file);
    const row = {
      file, file_sha256: info.file_sha256, analysis_run_id: info.analysis_run_id, preparation_run_id: info.preparation_run_id,
      condition: info.condition, repeat: info.repeat, model: info.model, spec_sha256: info.spec_sha256,
      status: info.status, reason_code: info.reason_code, reason: info.reason,
      cases_planned: source.sources.length, cases_sent: 0, spec_gap: 0, reencode_differs: 0,
      pass: 0, fail: 0, error: 0, responses_decoded: 0, run_id: null, n07_exit_code: null, gaps: [],
    };
    rows.push(row);
    if (info.status !== 'client') continue;

    const built = buildCases(info.spec, source.sources, { halfClose, testType });
    row.spec_gap = built.gaps.length;
    row.reencode_differs = built.reencode_differs;
    if (mode === 'replay') {
      row.gaps = built.gaps.map((g) => ({ case_id: g.case_id, reason: g.reason }));
    }
    row.run_id = `e2-${testType}-${info.condition}${info.repeat}-${info.analysis_run_id.slice(0, 8)}`;
    if (built.gaps.length === source.sources.length) row.status = 'client_all_gap';

    // 명세 공백 행: 보내지 않은 케이스. N03 규칙대로 fail + notes "명세 공백".
    if (built.gaps.length) {
      const lines = [RESULT_FIELDS.join(',')];
      for (const gap of built.gaps) {
        const record = {
          run_id: row.run_id, experiment, condition: info.condition, repeat: info.repeat, client_version: info.analysis_run_id,
          client_origin: 'auto', test_type: testType, net_delay_ms: netDelayMs, loss_pct: lossPct, case_id: gap.case_id,
          verdict: 'fail', expected_hex: gap.expected_hex, description: gap.description, started_at: startedAt,
          code_commit: commit, notes: `명세 공백: ${gap.reason}`,
        };
        lines.push(RESULT_FIELDS.map((f) => csvCell(record[f])).join(','));
      }
      writeFileSync(join(outDir, `${row.run_id}.spec-gap.csv`), lines.join('\n') + '\n', { flag: 'wx' });
    }
    if (!built.file.cases.length || dryRun) {
      if (built.file.cases.length) writeFileSync(join(outDir, `${row.run_id}.cases.json`), JSON.stringify(built.file, null, 2) + '\n', { flag: 'wx' });
      continue;
    }

    const casesFile = join(outDir, `${row.run_id}.cases.json`);
    writeFileSync(casesFile, JSON.stringify(built.file, null, 2) + '\n', { flag: 'wx' });
    const outFile = join(outDir, `${row.run_id}.json`);
    const args = [N07, '--cases', casesFile, '--out', outFile, ...(binary ? ['--binary', binary] : ['--target', target])];
    if (supports) {
      args.push('--run-id', row.run_id, '--experiment', experiment, '--condition', info.condition, '--repeat', String(info.repeat),
        '--client-version', info.analysis_run_id, '--client-origin', 'auto', '--test-type', testType,
        '--net-delay-ms', String(netDelayMs), '--loss-pct', String(lossPct),
        '--notes', `auto client from wire-spec-v1; spec_sha256 ${info.spec_sha256}; ${built.gaps.length} spec-gap case(s) in ${row.run_id}.spec-gap.csv`);
    }
    const run = spawnSync('python3', args, { cwd: ROOT, encoding: 'utf8', timeout: 600_000 });
    row.n07_exit_code = run.status;
    if (!existsSync(outFile)) { row.status = 'n07_failed'; row.reason_code = 'n07_failed'; row.reason = (run.stderr || run.stdout).trim().slice(-500); continue; }
    const result = JSON.parse(readFileSync(outFile, 'utf8'));
    if (result.success !== true) { row.status = 'n07_failed'; row.reason_code = 'n07_failed'; row.reason = `N07 stage ${result.stage}: ${result.error?.message ?? ''}`; continue; }
    row.cases_sent = result.summary.total;
    row.pass = result.summary.pass;
    row.fail = result.summary.fail;
    row.error = result.summary.error;
    row.responses_decoded = result.results.filter((r) => decodeResponses(info.spec, r.actual_hex).complete).length;
    row.status = 'evaluated';
  }

  // N03 §2.5: N = 계획 케이스 수. 명세 공백은 fail로 세되 통신 성공에서는 뺀다.
  for (const row of rows) {
    const n = row.cases_planned;
    const failAll = row.fail + row.spec_gap;
    row.response_accuracy = row.status === 'no_client' ? percent(0, n) : percent(row.pass, n);
    row.communication_success = row.status === 'no_client' ? percent(0, n) : percent(row.pass + failAll - row.spec_gap, n);
  }
  const byCondition = {};
  for (const condition of ['A', 'B']) {
    const mine = rows.filter((r) => r.condition === condition);
    const n = source.sources.length;
    const den = planned * n;
    const pass = mine.reduce((s, r) => s + r.pass, 0);
    const comm = mine.reduce((s, r) => s + r.pass + r.fail, 0);
    byCondition[condition] = {
      planned_runs: planned, analyses_found: mine.length, no_client: mine.filter((r) => r.status === 'no_client').length,
      all_cases_gap: mine.filter((r) => r.status === 'client_all_gap').length,
      response_accuracy: percent(pass, den), communication_success: percent(comm, den),
      note: mine.length < planned ? `계획 ${planned}회 중 ${mine.length}개만 입력됨. 빠진 실행은 0으로 센다.` : null,
    };
  }

  const summary = {
    task: 'N12-E2-batch', experiment, test_type: testType, mode, experiment_score: experiment !== 'practice',
    started_at: startedAt, finished_at: new Date().toISOString(), code_commit: commit, dry_run: dryRun, half_close: halfClose,
    n07_condition_columns: supports, server: binary ? { binary, sha256: sha256(readFileSync(binary)) } : { target: target ?? null },
    source: mode === 'vectors' ? { kind: 'vectors', sha256: source.vectors_sha256, cases: source.sources.length } : { kind: 'pcap', file: pcap, sha256: source.pcap_sha256, cases: source.sources.length, skipped: source.skipped },
    by_condition: byCondition, analyses: rows,
  };
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  writeFileSync(join(outDir, 'summary.md'), renderMarkdown(summary), { flag: 'wx' });
  return summary;
}

const STATUS_TEXT = { evaluated: '평가함', client_all_gap: '전 케이스 명세 공백', no_client: '클라이언트 없음', n07_failed: 'N07 실행 실패' };

export function renderMarkdown(s) {
  const lines = [
    `# E2 ${s.test_type} 일괄 실행 요약`, '',
    `- 실험 ${s.experiment}, 입력 ${s.source.kind}${s.source.file ? ` \`${s.source.file}\`` : ''} (sha256 \`${s.source.sha256}\`, 케이스 ${s.source.cases}개)`,
    `- 코드 \`${s.code_commit}\`, ${s.started_at} ~ ${s.finished_at}${s.dry_run ? ', **dry-run(N07 미실행)**' : ''}`,
    `- 요청 뒤 half-close: ${s.half_close ? '켬' : '끔'}`,
    `- N07 조건 열(23열 CSV): ${s.n07_condition_columns === null ? '확인 안 함' : s.n07_condition_columns ? '사용' : '**미지원(#13 병합 필요). 조건 값은 이 요약에만 있음**'}`,
    '', '## 분석별', '',
    '| 조건 | 회차 | analysis_run_id | 상태 | 사유 | 보냄 | 명세 공백 | pass | fail | error | 응답 정답률 | 통신 성공률 | 응답 해석 |',
    '| --- | ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |',
  ];
  const sorted = [...s.analyses].sort((a, b) => `${a.condition}${a.repeat}`.localeCompare(`${b.condition}${b.repeat}`));
  for (const r of sorted) {
    const reason = r.reason ? `${r.reason_code}: ${String(r.reason).replace(/\|/g, '/').slice(0, 160)}` : r.gaps[0] ? `명세 공백 예: ${r.gaps[0].reason.replace(/\|/g, '/').slice(0, 120)}` : '';
    const pct = (p) => (p.percent === null ? p.count : `${p.count} (${p.percent}%)`);
    lines.push(`| ${r.condition ?? '?'} | ${r.repeat ?? '?'} | \`${r.analysis_run_id ?? basename(r.file)}\` | ${STATUS_TEXT[r.status] ?? r.status} | ${reason} | ${r.cases_sent} | ${r.spec_gap} | ${r.pass} | ${r.fail} | ${r.error} | ${pct(r.response_accuracy)} | ${pct(r.communication_success)} | ${r.responses_decoded}/${r.cases_sent} |`);
  }
  lines.push('', '## 조건별 (N03 §2.5, 계획 실행 수 × 케이스 수가 분모)', '', '| 조건 | 입력된 분석 | 클라이언트 없음 | 전 케이스 명세 공백 | 응답 정답률 | 통신 성공률 |', '| --- | ---: | ---: | ---: | --- | --- |');
  for (const [c, v] of Object.entries(s.by_condition)) {
    lines.push(`| ${c} | ${v.analyses_found}/${v.planned_runs} | ${v.no_client} | ${v.all_cases_gap} | ${v.response_accuracy.count} (${v.response_accuracy.percent ?? '-'}%) | ${v.communication_success.count} (${v.communication_success.percent ?? '-'}%) |`);
  }
  lines.push('', '응답 해석: 서버가 실제로 보낸 응답이 복원 명세의 응답 형식으로 끝까지 해석된 케이스 수. 명세 공백 케이스는 보내지 않았고 `*.spec-gap.csv`에 fail로 남겼다.', '');
  return lines.join('\n');
}

export function parseArgs(argv) {
  const o = { analyses: [], mode: 'replay', halfClose: true, dryRun: false, planned: 5, experiment: 'E2' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) throw fail('ARGS', `${key} 값이 없음`); return v; };
    if (key === '--analyses') o.analyses.push(...next().split(',').map((p) => p.trim()).filter(Boolean));
    else if (key === '--analyses-dir') { const dir = next(); o.analyses.push(...readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => join(dir, f))); }
    else if (key === '--mode') o.mode = next();
    else if (key === '--pcap') o.pcap = next();
    else if (key === '--vectors') o.vectors = next();
    else if (key === '--binary') o.binary = next();
    else if (key === '--target') o.target = next();
    else if (key === '--out-dir') o.outDir = next();
    else if (key === '--experiment') o.experiment = next();
    else if (key === '--test-type') o.testType = next();
    else if (key === '--planned') o.planned = Number(next());
    else if (key === '--net-delay-ms') o.netDelayMs = Number(next());
    else if (key === '--loss-pct') o.lossPct = Number(next());
    else if (key === '--no-half-close') o.halfClose = false;
    else if (key === '--dry-run') o.dryRun = true;
    else throw fail('ARGS', `모르는 인자 ${key}`);
  }
  if (!['replay', 'vectors'].includes(o.mode)) throw fail('ARGS', '--mode는 replay 또는 vectors');
  if (o.mode === 'replay' && !o.pcap) throw fail('ARGS', 'replay에는 --pcap 필요');
  if (o.mode === 'vectors' && !o.vectors) throw fail('ARGS', 'vectors에는 --vectors 필요');
  if (!o.outDir) throw fail('ARGS', '--out-dir 필요');
  if (!Number.isInteger(o.planned) || o.planned < 1) throw fail('ARGS', '--planned는 1 이상 정수');
  return o;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const summary = runBatch(parseArgs(process.argv.slice(2)));
    process.stdout.write(renderMarkdown(summary));
  } catch (error) {
    process.stderr.write(`n12-e2-batch: ${error.code ?? 'ERROR'}: ${error.message}\n`);
    process.exit(2);
  }
}
