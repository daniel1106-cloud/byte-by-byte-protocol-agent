# N12 · E2 일괄 실행: 복원 명세를 N07에 연결

담당 **유현석**. E1 2차 분석 결과(A/B 각 5회)마다 자동 생성 클라이언트를 만들어 N07로 평가하고, 클라이언트를 만들 수 없거나 케이스를 보낼 수 없는 이유를 남긴다. 스크립트: `scripts/n12-e2-batch.mjs`, 테스트: `scripts/n12-e2-batch.test.mjs`.

## 클라이언트를 만드는 방법

모델 코드를 실행하지 않는다. 분석 결과의 `spec`(wire-spec-v1)과 `scripts/wire-spec.mjs`만 쓴다. 이름이 모델마다 다른 필드에 값을 짝지을 필요가 없도록, **원래 요청 바이트를 복원 명세로 해석한 뒤 해석한 값으로 요청을 다시 만들어** 보낸다.

| 모드 | `test_type` | 케이스 원천 | 기대 응답 |
| --- | --- | --- | --- |
| `replay`(기본) | `socket` | 공개 캡처 `experiment/n10/sessions.pcap`의 세션별 클라이언트 바이트 | 같은 세션에서 서버가 실제로 보낸 바이트 |
| `vectors` | `unseen_input` | 평가 환경 파일 `{ "cases": [{ "id", "request_hex", "expected_hex", "description"? }] }` | 파일의 `expected_hex` |

- 요청을 다 보낸 뒤 쓰기 방향을 닫는다(`half_close`). 공개 N10 서버는 원래 바이트를 그대로 재생해도 half-close가 없으면 6세션 모두 `timeout`, 있으면 6세션 모두 바이트 일치였다(11/30, 아래 기록).
- 기대 응답은 복원 명세가 아니라 원천에서 가져온다. 복원 명세가 응답 형식까지 맞혔는지는 `응답 해석`(실제 응답이 복원 명세로 끝까지 해석된 케이스 수)으로 따로 센다.
- 숨은 입력(`vectors`)은 평가 담당이 자기 환경에서만 넣는다. 요약에는 입력 파일의 SHA-256, 케이스 수, 집계만 남긴다. 케이스 ID, 실패 세부 정보, 기대 바이트가 들어갈 수 있는 `*.cases.json`, N07 결과, `*.spec-gap.csv`는 평가 환경에 보관한다.

## 클라이언트 없음 · 명세 공백 사유

| 구분 | 코드 | 뜻 | N03 처리 |
| --- | --- | --- | --- |
| 클라이언트 없음 | `analysis_failed` | `success:false`(HTTP 503, `MODEL_TIMEOUT`, `OUTPUT_SCHEMA` 등). 원래 오류 코드·단계 기록 | E2 행 없음, 집계에 "클라이언트 없음"으로 세고 케이스는 0점 |
| 〃 | `not_live_model` | `model_called`가 아니거나 `execution_backend`가 `real`이 아님 | 〃 |
| 〃 | `missing_run_metadata` | `analysis_run_id`·`condition`(A/B)·`repeat`(1 이상)이 없음 | 〃 |
| 〃 | `spec_invalid` | `validateWireSpec` 실패(빈 명세, unknown 종류, 지원 안 되는 속성 등) | 〃 |
| 〃 | `read_error` | 파일을 읽지 못함 | 〃 |
| 케이스 명세 공백 | (케이스별 사유) | 원래 요청을 복원 명세로 해석·재생성할 수 없음(상수 불일치, 메시지가 끝나지 않음 등) | 보내지 않음. `<run_id>.spec-gap.csv`에 `fail` + `notes` "명세 공백: 사유" (N03 §2.5) |

모든 케이스가 명세 공백이면 상태가 "전 케이스 명세 공백"이다. 클라이언트는 있지만 아무것도 보내지 못한 경우다.

## 실행

E1 2차 분석 결과 10개를 한 폴더에 모은다(N09-live 결과 JSON 그대로). N05 이미지 안에서 실행한다.

```powershell
docker compose -f compose.n05.yaml run --rm n05 node scripts/n12-e2-batch.mjs --analyses-dir runs/e1-round2 --pcap experiment/n10/sessions.pcap --binary experiment/n10/n10-server --experiment E2 --out-dir runs/n12-e2/socket-라운드2
```

평가 담당의 숨은 입력:

```powershell
docker compose -f compose.n05.yaml run --rm n05 node scripts/n12-e2-batch.mjs --analyses-dir runs/e1-round2 --mode vectors --vectors 비공개경로/hidden.json --binary experiment/n10/n10-server --experiment E2 --out-dir runs/n12-e2/unseen-라운드2
```

- 분석 파일만 보고 사유를 먼저 확인하려면 `--dry-run`(N07을 돌리지 않음, 서버 불필요).
- `--target 127.0.0.1:포트`로 이미 띄운 서버를 쓸 수 있다. `--planned`(기본 5)는 조건별 계획 실행 수다.
- 출력 폴더는 새로 만들며 덮어쓰지 않는다. `summary.md`(분석별·조건별 표), `summary.json`, 분석별 `*.cases.json`, N07 결과 `*.json`/`*.csv`, `*.spec-gap.csv`.

## N07 조건 열

N07이 `--experiment`·`--client-version`을 지원하면(#13) `--run-id e2-<test_type>-<조건><회차>-<분석ID 앞 8자> --experiment E2 --condition A|B --repeat <회차> --client-version <analysis_run_id> --client-origin auto --test-type <socket|unseen_input>`을 넘겨 N03 23열 CSV가 나온다. 지원하지 않으면(#13 병합 전 main) N07 기본 11열 CSV가 나오고 조건 값은 `summary.json`에만 있다. 요약 첫머리에 어느 쪽인지 적힌다.

## 집계 (N03 §2.5)

분석 하나의 케이스 수 `N`은 원천 케이스 수(공개 캡처 6)다.

- 응답 정답률 `pass / N`, 통신 성공률 `(pass + fail − 명세 공백) / N` (명세 공백은 fail에 포함되지만 통신 성공에서 뺀다).
- 조건별: `Σpass / (계획 5회 × N)`, `Σ(pass + N07 fail) / (5 × N)`. 클라이언트 없음 실행과 입력되지 않은 실행도 분모에 들어간다.

## 11월 30일 확인 기록 (AI 실행, Linux·Node 22·Python 3.13, Docker 아님)

| 확인 | 결과 |
| --- | --- |
| `node --test scripts/n12-e2-batch.test.mjs` | 10/10 |
| 공개 연습 캡처 + 연습 서버, pilot A/B 명세(회차 정보를 붙인 사본) | A·B 각 5/5 pass, 응답 5/5 해석. 실패(`MODEL_TIMEOUT`)·모의·메타 없음 분석은 사유와 함께 클라이언트 없음 |
| 상수가 틀린 명세 | 5케이스 모두 명세 공백, 23열 spec-gap CSV |
| #13 N07(`3a60703`)과 연결 | N07 CSV 23열, 조건 열 `E2,A,1,<analysis_run_id>,auto,socket` 채워짐 |
| 공개 N10 캡처를 원래 바이트로 재생(명세 없이) | half-close 없음 6/6 timeout, half-close 6/6 바이트 일치 |
| 공개 N10에 연습 pilot 명세 | 6세션 모두 명세 공백(연습 명세라 예상된 결과, 점수 아님) |

이 확인은 공개 연습 자료와 공개 N10 입력만 썼고, 본 실험 정답·숨은 입력·E1 2차 결과는 쓰지 않았다.

## 한계

- `replay`는 캡처에 있는 요청만 다시 만든다. 클라이언트가 **새 값으로 요청을 만드는 능력**은 `vectors`(미관찰 입력)에서도 "새 요청 바이트를 복원 명세가 표현하고 그대로 다시 만드는가"로만 본다. 응용 입력(예: 숫자 목록)을 모델 필드 이름에 짝짓는 방식은 쓰지 않는다. 모델마다 필드 이름·경계가 달라서 짝짓기에 사람 판단이 들어가기 때문이다.
- wire-spec-v1은 요청·응답 메시지를 한 종류씩만 기술한다. 세션에 여러 종류의 메시지가 섞이면 첫 종류만 다룬 명세는 대부분 명세 공백이 된다. 이것이 사유로 남는다.
- 복원 명세로 다시 만든 요청이 원래 바이트와 다르면(예: 명세가 일부 바이트를 무시) 다시 만든 요청을 보내고 `description`에 표시한다.
