// N12 · E2 일괄 실행 도구 테스트. 연습 서버·python3가 있으면 실제 N07까지 돈다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { RESULT_FIELDS, buildCases, classifyAnalysis, decodeResponses, parseArgs, rebuildRequest, runBatch, sourcesFromPcap } from './n12-e2-batch.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const evidence = JSON.parse(readFileSync(join(ROOT, 'docs/evidence/N05-N09-Gemini-integration-2026-11-17.json'), 'utf8'));
const [pilotA, pilotB] = evidence.final_pilot.conditions.map((c) => c.analysis);
const REQUEST = Buffer.from('424201010006000100020003', 'hex');
const SUM_6 = '42420181000400000006';
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function tmp() { const d = mkdtempSync(join(tmpdir(), 'n12-e2-')); dirs.push(d); return d; }
function write(dir, name, value) { const p = join(dir, name); writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value)); return p; }
const withMeta = (a, condition, repeat, extra = {}) => ({ ...structuredClone(a), condition, repeat, ...extra });

test('분석 판정: 정상 A/B는 클라이언트, 실패·모의·메타 없음·잘못된 명세·읽기 오류는 사유와 함께 클라이언트 없음', () => {
  const d = tmp();
  assert.equal(classifyAnalysis(write(d, 'a.json', withMeta(pilotA, 'A', 1))).status, 'client');
  assert.equal(classifyAnalysis(write(d, 'b.json', withMeta(pilotB, 'B', 3))).repeat, 3);
  const cases = [
    [withMeta(pilotA, 'A', 2, { success: false, spec: null, error: { code: 'HTTP_503', stage: 'model' } }), 'analysis_failed', /HTTP_503 \(stage model\)/],
    [withMeta(pilotA, 'A', 2, { model_called: false }), 'not_live_model', /model_called=false/],
    [withMeta(pilotA, 'A', 2, { runtime: { execution_backend: 'injected-test' } }), 'not_live_model', /backend=injected-test/],
    [{ ...pilotA }, 'missing_run_metadata', /condition=undefined|condition=null/],
    [withMeta(pilotA, 'C', 1), 'missing_run_metadata', /condition=C/],
    [withMeta(pilotA, 'A', 0), 'missing_run_metadata', /repeat=0/],
    [withMeta(pilotA, 'A', 1, { spec: {} }), 'spec_invalid', /./],
  ];
  cases.forEach(([analysis, code, pattern], i) => {
    const r = classifyAnalysis(write(d, `c${i}.json`, analysis));
    assert.equal(r.status, 'no_client', code);
    assert.equal(r.reason_code, code);
    assert.match(r.reason, pattern);
  });
  assert.equal(classifyAnalysis(write(d, 'broken.json', '{')).reason_code, 'read_error');
  assert.equal(classifyAnalysis(join(d, 'missing.json')).reason_code, 'read_error');
});

test('요청 재생성: 원래 바이트를 복원 명세로 해석해 같은 바이트로 다시 만든다(A·B)', () => {
  for (const a of [pilotA, pilotB]) {
    const r = rebuildRequest(a.spec, REQUEST);
    assert.equal(r.gap, undefined);
    assert.equal(r.identical, true);
    assert.equal(Buffer.concat(r.frames).toString('hex'), REQUEST.toString('hex'));
  }
});

test('요청 재생성: 붙어 온 메시지 2개를 2개 프레임으로 나눈다', () => {
  const r = rebuildRequest(pilotA.spec, Buffer.concat([REQUEST, REQUEST]));
  assert.equal(r.frames.length, 2);
});

test('명세 공백: 상수 불일치·덜 끝난 메시지·빈 요청은 보내지 않고 사유를 남긴다', () => {
  assert.match(rebuildRequest(pilotA.spec, Buffer.from('4343010100020001', 'hex')).gap, /Constant mismatch at magic/);
  assert.match(rebuildRequest(pilotA.spec, REQUEST.subarray(0, 8)).gap, /끝나지 않음/);
  assert.match(rebuildRequest(pilotA.spec, Buffer.alloc(0)).gap, /없음/);
});

test('응답 해석: 정상 응답은 해석, 오류 프레임은 사유와 함께 해석 실패', () => {
  assert.deepEqual(decodeResponses(pilotB.spec, SUM_6), { complete: true, messages: 1, reason: null });
  const err = decodeResponses(pilotB.spec, '424201ff000104');
  assert.equal(err.complete, false);
  assert.match(err.reason, /Constant mismatch at status/);
});

test('케이스 생성: 기본 half_close, 기대 바이트는 원천 그대로, 공백은 따로', () => {
  const built = buildCases(pilotA.spec, [
    { id: 's1', request_hex: REQUEST.toString('hex'), expected_hex: SUM_6, description: 'x' },
    { id: 's2', request_hex: '43430101', expected_hex: 'aa', description: 'y' },
  ], { testType: 'socket' });
  assert.equal(built.file.cases.length, 1);
  assert.equal(built.file.cases[0].half_close, true);
  assert.equal(built.file.cases[0].expect_hex, SUM_6);
  assert.deepEqual(built.gaps.map((g) => g.case_id), ['s2']);
});

test('공개 연습 캡처에서 세션 5개를 뽑는다', () => {
  const s = sourcesFromPcap(join(ROOT, 'practice/n06/normal-sessions.pcap'));
  assert.equal(s.sources.length, 5);
  assert.equal(s.sources[0].request_hex, REQUEST.toString('hex'));
});

test('인자: 기본 replay·half-close, 필수 인자 검사', () => {
  const o = parseArgs(['--analyses', 'a.json,b.json', '--pcap', 'p', '--out-dir', 'o']);
  assert.deepEqual([o.mode, o.halfClose, o.analyses.length], ['replay', true, 2]);
  assert.equal(parseArgs(['--analyses', 'a', '--pcap', 'p', '--out-dir', 'o', '--no-half-close']).halfClose, false);
  assert.throws(() => parseArgs(['--analyses', 'a', '--out-dir', 'o']), /--pcap/);
  assert.throws(() => parseArgs(['--analyses', 'a', '--mode', 'vectors', '--out-dir', 'o']), /--vectors/);
});

test('dry-run: N07 없이 판정·케이스·명세 공백 CSV(23열)와 요약을 만든다', () => {
  const d = tmp();
  const bad = withMeta(pilotA, 'A', 2, { analysis_run_id: 'bad-magic' });
  bad.spec.request.fields[0].hex = '4343';
  const files = [write(d, 'a1.json', withMeta(pilotA, 'A', 1)), write(d, 'a2.json', bad), write(d, 'b1.json', withMeta(pilotB, 'B', 1, { success: false, spec: null, error: { code: 'MODEL_TIMEOUT' } }))];
  const out = join(d, 'out');
  const s = runBatch({ analyses: files, pcap: join(ROOT, 'practice/n06/normal-sessions.pcap'), outDir: out, dryRun: true });
  const byId = Object.fromEntries(s.analyses.map((r) => [r.analysis_run_id, r]));
  assert.equal(byId[pilotA.analysis_run_id].status, 'client');
  assert.equal(byId['bad-magic'].status, 'client_all_gap');
  assert.equal(byId[pilotB.analysis_run_id].reason_code, 'analysis_failed');
  const gapCsv = readFileSync(join(out, readdirSync(out).find((f) => f.endsWith('.spec-gap.csv'))), 'utf8').trim().split('\n');
  assert.equal(gapCsv[0], RESULT_FIELDS.join(','));
  assert.equal(RESULT_FIELDS.length, 23);
  assert.equal(gapCsv.length, 6);
  assert.match(gapCsv[1], /,fail,.*명세 공백: /);
  assert.equal(s.by_condition.B.no_client, 1);
  assert.throws(() => runBatch({ analyses: files, pcap: join(ROOT, 'practice/n06/normal-sessions.pcap'), outDir: out, dryRun: true }), /이미 있음/);
});

const BINARY = join(ROOT, 'runs/n06/practice-server');
test('vectors 요약은 케이스별 식별값과 실패 세부 정보를 생략한다', () => {
  const d = tmp();
  const vectors = write(d, 'vectors.json', {
    cases: [{ id: 'private-test-id', request_hex: '43430101', expected_hex: 'abcdef', description: 'private-test-description' }],
  });
  const out = join(d, 'out');
  const summary = runBatch({
    analyses: [write(d, 'a1.json', withMeta(pilotA, 'A', 1))],
    mode: 'vectors', vectors, outDir: out, dryRun: true, planned: 1,
  });
  assert.equal(summary.source.cases, 1);
  assert.match(summary.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(summary.analyses[0].spec_gap, 1);
  for (const name of ['summary.json', 'summary.md']) {
    assert.doesNotMatch(readFileSync(join(out, name), 'utf8'), /private-test|abcdef|Constant mismatch/);
  }
  const gapCsv = readdirSync(out).find((f) => f.endsWith('.spec-gap.csv'));
  assert.match(readFileSync(join(out, gapCsv), 'utf8'), /private-test-id/);
});

const skip = process.platform !== 'linux' || !existsSync(BINARY) || spawnSync('python3', ['--version']).status !== 0 ? 'Linux + runs/n06/practice-server + python3 필요' : false;

test('실제 연습 서버: A·B 클라이언트가 공개 세션 5/5, 응답 5/5 해석', { skip }, () => {
  const d = tmp();
  const s = runBatch({
    analyses: [write(d, 'a.json', withMeta(pilotA, 'A', 1)), write(d, 'b.json', withMeta(pilotB, 'B', 1))],
    pcap: join(ROOT, 'practice/n06/normal-sessions.pcap'), binary: BINARY, outDir: join(d, 'out'), experiment: 'practice',
  });
  for (const r of s.analyses) {
    assert.equal(r.status, 'evaluated', r.reason ?? '');
    assert.deepEqual([r.pass, r.cases_sent, r.responses_decoded], [5, 5, 5]);
  }
});
