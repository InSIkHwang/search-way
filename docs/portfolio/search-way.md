# search-way

## 프로젝트 개요

**한 줄 소개** · 여러 날짜의 왕복 직항 요금을 Google 항공편과 네이버 항공권에서 비교하는 로컬 MCP 서버

여행 날짜가 유연할수록 두 사이트에서 출발일과 귀국일을 바꿔 가며 가격을 확인하는 일이 반복됩니다. search-way는 AI 도구를 연결하는 표준인 MCP(Model Context Protocol)를 통해 검색 조건을 한 번 받아 가능한 날짜 조합을 조회합니다. 사용자는 최저가순으로 일정을 비교하고, 관심 있는 일정의 원본 검색 페이지를 열 수 있습니다.

## 주요 기능

1. **조건에 맞는 왕복 일정 검색** · 출발·도착 공항, 출발 월 1~3개, 여행 기간 2~30일, 출발·귀국 요일을 지정할 수 있습니다. 성인 1명 기준 일반석 왕복 직항을 조회하며, 선택한 항공사 이름으로 수집 후보를 좁힐 수 있습니다.
2. **날짜별 두 제공처 요금 비교** · 각 날짜 조합에서 제공처별로 수집한 원화 최저가와 그중 더 낮은 가격을 확인할 수 있습니다. 결과는 최저가순이며, 원본 검색 링크와 수집 가능한 경우 가는 편·오는 편의 시간 및 항공사 정보가 함께 표시됩니다.
3. **검색 진행 상황 조회 및 취소** · 작업 ID로 처리한 날짜 조합 수, 제공처별 오류, 지금까지 모인 결과를 확인할 수 있습니다. 검색을 취소해도 저장된 부분 결과를 다시 조회할 수 있습니다.

## 프로젝트 구조와 동작 흐름

| 위치 | 역할 |
| --- | --- |
| `src/cli.ts`, `src/cli/`, `src/config/` | 브라우저 준비, 운영체제별 MCP 설정 출력, 서버 실행과 환경변수 처리 |
| `src/mcp/` | 표준 입출력(stdio)으로 MCP 클라이언트와 연결하고 검색 시작·조회·취소 도구 등록, 입력 검증과 응답 변환 |
| `src/domain/` | 검색 조건과 출발·귀국 날짜 조합 정의 및 생성 |
| `src/orchestrator/` | 제공처별 큐에 검색을 배정하고, 응답을 날짜별로 병합해 진행 상태 갱신 |
| `src/providers/` | Google 항공편과 네이버 항공권의 검색 화면을 읽고, 요금·통화·원본 링크·수집 시각과 선택적 구간 정보를 공통 `Quote` 형식으로 변환 |
| `src/jobs/` | 요청·상태·진행도·결과·오류를 담은 `SearchJob`을 작업 ID별 로컬 JSON으로 저장 |

### 대표 흐름 · 여러 날짜의 왕복 직항 비교

1. MCP 클라이언트가 `start_flexible_search`를 호출하면 Zod가 입력을 검증하고 공항 코드를 대문자로 정리합니다. `generateDatePairs`는 UTC 날짜 기준으로 `귀국일 = 출발일 + 여행 기간 − 1일`을 계산하고 요일 조건을 적용합니다. 예를 들어 3월 31일에 출발하는 5일 일정의 귀국일은 4월 4일입니다.
2. `createSearchOrchestrator`의 `start`가 작업 ID를 발급하고 초기 상태를 `queued`로 저장합니다. 클라이언트는 작업 ID와 전체 날짜 조합 수를 받은 뒤, 백그라운드에서 제공처별 큐가 두 사이트를 병렬로 조회합니다.
3. 제공처별 파서가 Google 검색 결과의 HTML과 네이버 검색 결과의 본문에서 직항 요금을 읽습니다. `mergePair`가 두 제공처의 응답이 끝난 날짜 조합마다 최저가를 고릅니다. 한쪽만 가격을 반환하면 해당 가격과 다른 쪽의 오류를 함께 저장합니다.
4. `get_search_status`는 저장된 작업을 읽고 `serializeSearchJob`으로 처리 현황, 가격순 결과와 제공처별 오류를 반환합니다. 검색 중에도 처리된 날짜 조합의 결과를 확인할 수 있습니다.

## 사용 기술

| 기술 | 사용 위치 | 담당 역할 |
| --- | --- | --- |
| Node.js 20 이상 · TypeScript | `src/`, `tsconfig.json` | 로컬 CLI와 서버를 실행하고 TypeScript를 ESM으로 컴파일 |
| MCP SDK | `src/mcp/server.ts` | 검색 도구 등록 및 표준 입출력을 통한 클라이언트 연결 |
| Zod | `src/mcp/validation.ts` | 공항 코드, 출발 월, 여행 기간, 요일과 작업 ID 검증 |
| Playwright | `src/providers/google/client.ts`, `src/providers/naver/client.ts` | Chromium과 Chrome으로 각 제공처의 검색 화면 조회 |
| ULID · JSON · `node:fs/promises` | `src/mcp/server.ts`, `src/jobs/store.ts` | 작업 ID 발급 및 검색 상태·결과의 파일 저장 |
| Vitest | `vitest.config.ts`, `tests/` | 익명화 샘플을 사용한 제공처 계약 테스트, 검색 통합 테스트, 빌드된 CLI와 서버의 stdio 스모크 테스트 |
| npm · npx | `package.json` | `prepack`에서 `tsc` 빌드를 실행하고 `dist/cli.js`를 공개 패키지의 실행 명령으로 제공 |

초기 연동 조사에서는 브라우저 세션 없이 검색 결과를 안정적으로 재현하는 직접 HTTP 요청을 확보하기 어려웠습니다. 각 제공처의 검색 화면에서 직항 표시와 원화 가격을 확인할 수 있어 Playwright를 채택했습니다. [Google 연동 조사](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/docs/spikes/2026-07-14-google-findings.md) · [네이버 연동 조사](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/docs/spikes/2026-07-14-naver-findings.md)

## 기술적 구현 포인트

1. **브라우저 재사용과 검색 세션 격리** · 날짜 조합마다 브라우저 프로세스를 띄우는 비용을 줄이기 위해 제공처별 브라우저를 공유합니다. 개별 조회는 별도 브라우저 컨텍스트에서 실행하고, 공유 브라우저의 연결이 끊기면 다시 실행합니다.
2. **제공처별 동시 실행 제한과 장애 처리** · 모든 검색 작업이 제공처별 큐를 공유해 동시 요청 수를 제한합니다. 일시적 오류만 지수 지연을 적용해 재시도하며, 호출 제한에 걸린 제공처의 큐는 별도로 대기합니다. 요청이 마감 시간과 유예 시간을 넘겨도 실행 슬롯을 회수하고, 한 제공처에서 실패해도 다른 제공처에서 수집한 가격은 결과에 남깁니다.
3. **진행 중 결과를 보존하는 로컬 저장** · 날짜 조합이 끝날 때마다 결과와 진행도를 저장하고, 같은 작업에 대한 쓰기는 순서대로 처리합니다. 임시 파일에 기록한 뒤 작업 파일을 교체하며, 서버를 재시작하면 미완료 작업을 `failed`로 표시하고 중단 사유와 기존 결과를 보존합니다.

## 배포 사이트와 화면

공개 npm 패키지 `search-way` 1.0.0을 설치해 MCP 클라이언트에서 실행할 수 있습니다. [npm 배포 페이지](https://www.npmjs.com/package/search-way) · [GitHub 저장소](https://github.com/InSIkHwang/search-way)

[![npm 패키지 첫 화면](images/npm-package.png)](images/npm-package.png)

패키지 버전과 공개 배포 상태, 로컬 설치 명령을 확인할 수 있는 화면입니다.

[![npm의 MCP 검색 사용 예시](images/npm-mcp-search-example.png)](images/npm-mcp-search-example.png)

공개 사용 안내에서 검색 시작·조회·취소 도구와 부산에서 호찌민으로 가는 왕복 직항 검색 예시를 보여 줍니다.

## 검증 경로

| 확인 항목 | 파일과 주요 식별자 |
| --- | --- |
| 실행 및 배포 | [`README.ko.md`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/README.ko.md), [`package.json`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/package.json)의 `bin`, `prepack`, `publishConfig`, [`src/cli.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/cli.ts)의 `runCli`, [`src/cli/setup.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/cli/setup.ts)의 `setupBrowsers` |
| MCP 도구 및 입력 | [`src/mcp/server.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/mcp/server.ts)의 `runStdioServer`, `composeProductionStack`, `createMcpServer`, [`src/mcp/tools.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/mcp/tools.ts)의 `createMcpTools`, [`src/mcp/validation.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/mcp/validation.ts)의 `startFlexibleSearchInputSchema` |
| 날짜 생성 | [`src/domain/date-combinator.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/domain/date-combinator.ts)의 `generateDatePairs` |
| 큐·병합·응답 | [`src/orchestrator/index.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/orchestrator/index.ts)의 `createSearchOrchestrator`, [`src/orchestrator/queue.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/orchestrator/queue.ts)의 `SourceScheduler`, [`src/orchestrator/merge-results.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/orchestrator/merge-results.ts)의 `mergePair`, [`src/mcp/serialization.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/mcp/serialization.ts)의 `serializeSearchJob` |
| 제공처 연동 | [`src/providers/google/client.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/providers/google/client.ts)의 `ProductionGoogleBrowserFactory`, [`src/providers/google/parser.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/providers/google/parser.ts)의 `parseGoogleDirectRoundTrip`, [`src/providers/naver/client.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/providers/naver/client.ts)의 `ProductionNaverBrowserFactory`, [`src/providers/naver/parser.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/providers/naver/parser.ts)의 `parseNaverDirectRoundTrip` |
| 작업 저장 | [`src/jobs/types.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/jobs/types.ts)의 `SearchJob`, [`src/jobs/store.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/jobs/store.ts)의 `JsonJobStore.update`, `JsonJobStore.markInterrupted` |
| 오프라인 테스트 | [`tests/integration/search-flow.test.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/tests/integration/search-flow.test.ts), [`tests/mcp/stdio-smoke.test.ts`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/tests/mcp/stdio-smoke.test.ts), `tests/providers/`의 계약 테스트와 익명화 샘플 |

## 확인 필요

- 로컬 MCP 방식으로 제공되며 공개 웹 검색 화면은 확인되지 않았습니다. 화면 자료는 npm 배포 페이지와 공개 사용 예시입니다.
- 테스트와 실시간 항공권 검색은 실행하지 않았습니다. Google에서 항공사 필터를 적용하면 귀국편 시각을 읽은 행과 필터 적용 후 선택한 항공편이 일치하는지 실시간 확인이 필요합니다. [`captureInboundLegWithPlaywright`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/providers/google/client.ts) · [`parseGoogleDirectRoundTrip`](https://github.com/InSIkHwang/search-way/blob/82f25747927c5cc63a011585cc6be5524c061456/src/providers/google/parser.ts)
