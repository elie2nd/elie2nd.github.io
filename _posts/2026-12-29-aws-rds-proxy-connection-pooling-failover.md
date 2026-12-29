---
layout: post
title: "Amazon RDS Proxy 실무 가이드 — Lambda·EKS 환경의 DB 커넥션 고갈 방지와 Failover 시간 단축 설계"
date: 2026-12-29 09:00:00 +0900
categories: [AWS, Database, Operations]
tags: [AWS, RDS, Aurora, RDS Proxy, Connection Pooling, Pinning, Failover, IAM, Secrets Manager, CloudWatch, Terraform, Lambda, EKS]
description: "Lambda·오토스케일링 EKS에서 DB 커넥션이 고갈되는 이유부터 RDS Proxy와 애플리케이션 커넥션 풀(HikariCP·PgBouncer) 비교, 서울 리전(ap-northeast-2) 최신 요금(vCPU·ACU 기준·최소 과금), Connection Pinning 조건과 지표, IAM·Secrets Manager 인증 흐름, Multi-AZ Failover 동작과 풀 튜닝 파라미터, CloudWatch 핵심 지표 5개, Terraform·CLI 예시와 운영 체크리스트까지 공식 AWS 문서와 Price List API 기준으로 정리합니다."
---

## 들어가며

RDS나 Aurora를 쓰다 보면 한 번쯤은 `FATAL: too many connections`나 `remaining connection slots are reserved` 같은 에러를 만난다. 특히 **AWS Lambda**나 **오토스케일링되는 Amazon EKS**처럼 실행 단위가 수시로 늘고 줄어드는 환경에서 이 에러가 자주 난다. 애플리케이션 코드에는 아무 문제가 없는데도, 트래픽이 몰리는 순간 DB가 커넥션을 감당하지 못한다.

![Amazon RDS Proxy 커넥션 풀링 및 Failover 아키텍처](/assets/images/2026-12-29-aws-rds-proxy-connection-pooling-failover/rds-proxy-architecture.png)

이 글은 2026년 12월 현재 공식 AWS 문서와 **2026-12-18에 발행된 AWS Price List API의 서울 리전(`ap-northeast-2`) 요금**을 기준으로, RDS Proxy가 무엇을 해결하는지, 애플리케이션 커넥션 풀과는 어떻게 다른지, 어떤 함정을 조심해야 하는지, 그리고 Terraform으로 어떻게 구성하는지를 정리한다.

> 이 글의 다이어그램 번호 **Ⓐ~Ⓒ(Before)** 와 **①~⑥(After)** 는 아래 2번 절의 목록과 1:1로 대응한다.

## 1. 왜 Lambda·오토스케일링 EKS에서 커넥션이 고갈되는가

### 1-1. 클라이언트 수 × 커넥션 = DB 부하

RDS Proxy가 필요한 상황은 세 가지가 겹칠 때다.

- **짧은 수명 컨테이너·실행 환경** — Lambda는 invocation마다 실행 환경을 재사용하더라도 핸들러 바깥에 커넥션 풀을 두지 않으면 요청마다 새 DB 연결을 만든다. EKS Pod는 각자 작은 커넥션 풀(HikariCP 등)을 들고 있는데, 오토스케일링으로 Pod가 수백 개로 늘면 **Pod 수 × 풀 크기**가 그대로 DB로 향한다.
- **동시 실행 급증(connection churn)** — 트래픽이 몰리면 동시 실행 수만큼 새 연결이 한꺼번에 생기고, 요청이 끝나면 다시 끊긴다. AWS 문서는 이 패턴을 "connection churn"이라 부르며, DB 성능이 동시 연결 수 자체 때문에 떨어지거나 `max_connections` 한도를 넘어 클라이언트 에러로 이어진다고 설명한다.
- **TCP/TLS 핸드셰이크·인증 오버헤드** — 새 연결마다 TCP 핸드셰이크, TLS 협상, 인증이 일어난다. AWS 문서 기준으로 암호화 연결의 초기 셋업 비용은 상당하며, 초당 수백~수천 개 연결이 생겼다 끊기는 환경에서는 이 CPU를 비싼 DB 인스턴스가 쓰게 된다. RDS Proxy는 이 핸드셰이크 부담을 DB 대신 프록시 계층으로 옮긴다.

### 1-2. `max_connections`는 생각보다 작다

RDS for PostgreSQL과 Aurora PostgreSQL의 기본 `max_connections`는 `LEAST({DBInstanceClassMemory/9531392}, 5000)`이다. RDS for MySQL은 `{DBInstanceClassMemory/12582880}`(상한 16,000), MariaDB는 `LEAST({DBInstanceClassMemory/25165760}, 12000)`이다. `DBInstanceClassMemory`는 OS·RDS 관리 프로세스용 메모리를 제외한 값이라, 표에 적힌 메모리보다 작다.

예를 들어 16 GiB급 `db.r6g.large` PostgreSQL이면 이론값이 1,800개 안팎이지만, 커넥션마다 메모리와 CPU를 쓰기 때문에 실제로 그 수를 다 채우면 DB가 느려진다. Lambda 동시 실행이 1,000을 넘거나 Pod 100개가 각각 풀 10개를 열면 한도에 가깝게 다가간다. AWS 공식 문서도 "애플리케이션이 연결을 자주 열고 닫거나, 다수의 장기 연결을 유지한다면 RDS Proxy를 사용하라"고 권고한다.

### 1-3. Multi-AZ Failover 때 생기는 DNS 캐시·재연결 지연

Multi-AZ DB 인스턴스나 Aurora 클러스터의 Failover는 **DB 엔드포인트의 DNS를 새 Primary로 바꾸는 방식**으로 동작한다. 문제는 클라이언트(OS·애플리케이션·드라이버)가 DNS를 캐시한다는 점이다. TTL이 끝나기 전에는 새 Primary를 찾지 못하고, 기존 연결은 끊기며, 앱이 각자 재연결을 시도하면서 재연결 폭주가 겹친다. AWS는 RDS Proxy가 **DNS 캐시를 우회해 Failover 시간을 최대 66%까지 줄이고**, 애플리케이션 연결을 유지한다고 설명한다.

## 2. 전체 구조 — Before(Ⓐ~Ⓒ) → After(①~⑥)

다이어그램의 왼쪽(Ⓐ~Ⓒ)은 프록시가 없을 때의 문제, 가운데·오른쪽(①~⑥)은 RDS Proxy를 도입한 뒤의 흐름이다.

**Before — 직접 연결**

- **Ⓐ 요청·Pod마다 새 커넥션** — EKS Pod·Lambda가 동시 실행될 때마다 새 연결이 생긴다. TCP/TLS 핸드셰이크·인증을 DB가 부담하고, 짧은 수명 연결이 반복 생성·종료된다. 앱 내부 풀도 컨테이너마다 따로 존재해 전체 커넥션 수를 줄여 주지 못한다.
- **Ⓑ DB 커넥션 고갈** — `max_connections` 한도에 도달하면 `too many connections`가 난다. 커넥션이 메모리·CPU를 소모해 쿼리가 느려지고, 대기열과 에러로 요청이 실패한다.
- **Ⓒ Failover 지연** — DB 엔드포인트 DNS가 바뀌지만 클라이언트의 TTL 캐시 때문에 늦게 인식된다. 기존 연결은 끊기고 앱이 직접 재연결하며, 재연결 폭주가 장애 시간을 늘린다.

**After — RDS Proxy 경유**

1. **① 클라이언트 연결** — Lambda·EKS Pod는 DB 대신 **고정 IP의 프록시 엔드포인트**에 연결한다. 앱 내부 풀(HikariCP 등)은 작게 유지해도 되고, 프록시는 클라이언트 연결의 최대 수명을 24시간으로 제한한다.
2. **② 인증** — 클라이언트→프록시 구간은 IAM 인증 토큰(수명 15분, TLS 필요)으로, 프록시→DB 구간은 **Secrets Manager 자격증명** 또는 end-to-end IAM(`default_auth_scheme = IAM_AUTH`)으로 인증한다.
3. **③ RDS Proxy — 커넥션 풀·트랜잭션 멀티플렉싱** — 많은 클라이언트 연결을 적은 DB 커넥션으로 공유한다. 트랜잭션이 끝나면 다음 트랜잭션은 다른 DB 연결을 재사용한다. 세션 상태 변경을 감지하면 해당 세션을 한 연결에 고정(pinning)한다.
4. **④ DB 커넥션 상한** — `max_connections_percent`로 DB의 `max_connections` 중 프록시가 쓸 수 있는 비율을 제한한다. 풀이 포화되면 `connection_borrow_timeout`까지 대기하고, 그래도 안 되면 요청을 거절(load shedding)한다. `MaxDatabaseConnectionsAllowed`로 허용치를 모니터링한다.
5. **⑤ Multi-AZ Failover** — Standby가 새 Primary로 승격되면 프록시가 **같은 엔드포인트·IP**로 자동 라우팅한다. 유휴 앱 연결은 유지되고, 진행 중인 트랜잭션만 재시도하면 된다. Failover 시간은 최대 66% 단축된다.
6. **⑥ CloudWatch 지표** — `DatabaseConnections`, `ClientConnections`, `DatabaseConnectionsCurrentlySessionPinned`, `DatabaseConnectionsBorrowLatency`, `QueryDatabaseResponseLatency`로 풀 상태와 지연을 본다.

## 3. RDS Proxy vs 애플리케이션 커넥션 풀 (HikariCP · PgBouncer)

RDS Proxy는 "커넥션 풀"이라는 점에서 HikariCP나 PgBouncer와 겹쳐 보이지만, 푸는 문제의 층위가 다르다. 아래 표는 공식 문서와 각 프로젝트 문서에서 확인한 내용만 정리했다.

| 항목 | HikariCP (앱 내 JDBC 풀) | PgBouncer (별도 풀러) | Amazon RDS Proxy |
| --- | --- | --- | --- |
| 위치·형태 | 애플리케이션 프로세스 안의 라이브러리 | EC2·ECS·EKS 등에 직접 배포하는 PostgreSQL 프록시 | AWS가 관리하는 서버리스 프록시(대상 DB와 같은 VPC) |
| 커넥션 재사용 | 앱 스레드와 DB 연결을 풀링. 한 번에 한 클라이언트가 연결을 점유 | `pool_mode`에 따라 세션·트랜잭션·구문 단위로 서버 연결 공유(기본 `session`, `default_pool_size` 20) | **트랜잭션 단위 멀티플렉싱**이 기본. 많은 클라이언트가 적은 DB 연결을 공유 |
| 멀티플렉싱 | 없음(점유형 풀) | 트랜잭션 풀링에서 가능. 세션 상태·prepared statement 등 제약 | 가능. 상태 변경 시 자동 **pinning**으로 안전하게 전환 |
| 다중 인스턴스 집계 | Pod마다 풀이 따로 → Pod 수 × 풀 크기 | 풀러 인스턴스마다 따로 → 직접 HA 구성 필요 | 대상 DB당 프록시 1개가 여러 AZ에 분산 배포되어 자동 확장·HA |
| Failover 대응 | 드라이버·DNS 설정에 의존 | 백엔드 DNS에 의존 | DB 토폴로지를 추적해 **같은 엔드포인트·IP로 새 Primary에 자동 라우팅** |
| IAM DB 인증·Secrets Manager | 기본 미제공(드라이버 플러그인 등 별도 구성) | 기본 미제공(별도 인증 구성 필요) | **기본 통합**. IAM 인증 + Secrets Manager 또는 end-to-end IAM |
| TLS | 드라이버 설정 | 클라이언트/서버 TLS 설정 | `require_tls`로 강제, ACM 인증서 사용 |
| 운영 부담 | 없음(앱 의존성) | 배포·패치·모니터링·HA·용량 계획을 직접 | 관리형. 파라미터·지표·엔드포인트만 관리 |
| 비용 | 무료(오픈소스) | 풀러를 돌리는 컴퓨팅·운영 비용 | 대상 DB 크기에 비례한 시간 요금(아래 4번) |
| 주요 제약 | 인스턴스 밖으로 풀을 공유하지 못함 | 트랜잭션 풀링에서 세션 기능 제약 | pinning 조건, 계정당 20개, 단일 VPC, 일부 VPC·기능 제약 |

### 3-1. 언제 무엇을 고르나

**RDS Proxy가 맞는 경우**

- Lambda·서버리스 API처럼 연결이 자주 생겼다 끊기는 워크로드 (AWS 문서가 첫 번째 사용 사례로 꼽는다)
- EKS·ECS에서 Pod가 수백 개로 늘어나고, Pod마다 작은 풀을 들고 있어 **전체 커넥션 수를 중앙에서 제한**해야 하는 경우
- IAM과 Secrets Manager로 DB 자격증명을 중앙 관리하고, Lambda 실행 역할로 DB에 접근하게 하고 싶은 경우
- Multi-AZ Failover를 애플리케이션 코드 수정 없이 투명하게 넘기고 싶은 경우
- 읽기 복제본으로 읽기 트래픽을 보내되 DNS 캐싱으로 특정 복제본에 쏠리는 문제를 줄이고 싶은 경우(프록시의 reader 엔드포인트는 Aurora·Multi-AZ DB 클러스터에서 지원)

**애플리케이션 풀만으로 충분한 경우**

- 장기 실행 서비스(EC2·ECS·EKS)가 소수이고 인스턴스 수가 안정적이어서 **Pod 수 × 풀 크기가 이미 `max_connections` 안에 여유 있게** 들어오는 경우
- 쿼리 실행 시간이 한 자릿수 밀리초 이하로 매우 짧아 프록시 홉의 지연(공식 문서 기준 보통 한 자릿수 ms)이 눈에 띌 수 있는 경우
- 대상 DB가 작고(예: Aurora Serverless v2 최소 ACU) 프록시 최소 요금이 DB 컴퓨트 비용보다 커지는 경우
- PgBouncer의 특정 풀링 모드나 세션 제어가 꼭 필요한 경우

**함께 쓰는 것이 기본형**

EKS에서 RDS Proxy를 쓸 때도 HikariCP를 없앨 필요는 없다. AWS 문서는 앱 쪽 풀을 유지하면 **앱과 프록시 사이의 반복 연결 셋업 비용**을 줄일 수 있다고 설명한다. 이때 지켜야 할 선이 있다.

- **`maxLifetime` < 24시간** — RDS Proxy는 클라이언트 연결의 최대 수명을 24시간으로 강제한다(변경 불가). HikariCP 기본값은 30분이라 그대로 두면 안전하다.
- **`idleTimeout` < `IdleClientTimeout`** — 프록시의 클라이언트 유휴 타임아웃 기본값은 1,800초(30분)다. HikariCP 기본 `idleTimeout`은 10분이다.
- **풀 크기 × Pod 수가 아니라 프록시 풀이 DB 연결을 제한한다** — 앱 풀은 커넥션 셋업 비용을 줄이는 용도이고, DB 보호는 `max_connections_percent`가 맡는다.

## 4. 서울 리전(ap-northeast-2) RDS Proxy 요금

아래 수치는 AWS Price List API의 `AmazonRDS` 서울 리전 오퍼(`publicationDate` 2026-12-18T17:57:24Z)에서 `Proxy` 관련 사용량 유형을 직접 조회한 값과 AWS RDS Proxy 요금 페이지를 대조한 공개 목록 요금이다. 세금·약정 할인은 반영하지 않았다.

### 4-1. 과금 기준과 단가

| 구분 | 사용량 유형(UsageType) | 서울 리전 단가 | 기준 |
| --- | --- | --- | --- |
| 프로비저닝 인스턴스 (Aurora·RDS for PostgreSQL/MySQL/MariaDB/SQL Server) | `APN2-RDS:ProxyUsage` | **`$0.018` / vCPU·시간** | 연결된 DB 인스턴스의 vCPU 합계 |
| Aurora Serverless v2 (MySQL·PostgreSQL) | `APN2-RDS:Proxy-ASv2-Usage` | **`$0.025` / ACU·시간** | DB가 소비하는 ACU |

- **최소 청구 단위** — AWS RDS Proxy 요금 페이지의 지역별 요금 표는 프로비저닝 인스턴스에 **최소 2 vCPU**, Aurora Serverless v2에 **최소 8 ACU**를 최소 청구 기준으로 안내한다(2025-12 AWS 공식 Black Belt 자료에서도 같은 기준을 확인했다).
- **부분 시간 과금** — 1시간 미만은 **1초 단위로 과금**하되, 프록시 생성·시작·수정 같은 과금 상태 변경이 있으면 **10분 최소 요금**이 붙는다.
- **엔드포인트** — 기본 엔드포인트는 추가 요금이 없다. 읽기 전용·읽기/쓰기 엔드포인트를 추가하면 AWS PrivateLink 인터페이스 엔드포인트가 생겨 PrivateLink 요금이 따로 붙는다.
- **트래픽과 무관** — 요금은 연결 수나 요청 수가 아니라 **대상 DB의 크기(vCPU·ACU)**에 비례한다. 프록시가 존재하는 동안 트래픽이 없어도 계속 과금된다.

### 4-2. 월 비용 감각 (730시간 기준)

| 구성 | 계산 | 월 비용 |
| --- | --- | --- |
| RDS for PostgreSQL `db.r6g.large` 1대 (2 vCPU) | 2 × 730 × `$0.018` | **`$26.28`** |
| Aurora PostgreSQL `db.r6g.large` writer + reader 1대 (4 vCPU) | 4 × 730 × `$0.018` | **`$52.56`** |
| Aurora Serverless v2 — 최소 8 ACU 청구 | 8 × 730 × `$0.025` | **`$146.00`** |
| Aurora Serverless v2 — 평균 16 ACU | 16 × 730 × `$0.025` | **`$292.00`** |

같은 서울 리전 Price List에서 확인한 DB 컴퓨트 요금과 비교하면 감이 잡힌다.

- RDS for PostgreSQL `db.r6g.large`: `$0.27`/시간 → 월 약 `$197.10`. 프록시(`$26.28`)는 약 **13%** 수준이다.
- Aurora PostgreSQL `db.r6g.large` 2대: `$0.313`/시간 × 2 → 월 약 `$456.98`. 프록시(`$52.56`)는 약 **12%** 수준이다.
- Aurora Serverless v2(Aurora Standard): `$0.20`/ACU·시간(I/O-Optimized는 `$0.26`). 최소 0.5 ACU로 내려가면 DB 컴퓨트는 월 `$73`이지만, 프록시는 최소 8 ACU 기준 월 `$146`으로 **DB보다 프록시가 더 비싸진다.**

### 4-3. Aurora Serverless v2에서 특히 조심할 점

- **자동 일시정지(0 ACU)와 함께 쓸 수 없다.** AWS 문서는 "클러스터에 RDS Proxy가 연결되어 있으면 프록시가 클러스터의 각 DB 인스턴스에 열린 연결을 유지하므로 Aurora serverless 인스턴스가 자동으로 일시정지하지 않는다"고 명시한다. 개발·테스트용으로 0 ACU auto-pause를 켜 두었다면 프록시를 붙이는 순간 비용 절감 효과가 사라진다.
- **최소 8 ACU 청구** 때문에 작은 Serverless v2 클러스터(예: 최대 2~4 ACU)에서는 프록시가 컴퓨트보다 비쌀 수 있다. Lambda가 많은 프로덕션 클러스터이거나, 커넥션 고갈·Failover가 실제 문제일 때만 붙이는 것이 맞다.
- **프록시를 쓰지 않게 되면 삭제한다.** 프록시는 존재하는 동안 계속 과금된다. 테스트로 만든 프록시를 남겨 두면 매달 `$146`이 그대로 나간다.

## 5. 핵심 설계와 함정 (공식 문서 기준)

### 5-1. Connection Pinning — 멀티플렉싱을 망치는 주범

RDS Proxy는 트랜잭션이 끝나면 DB 연결을 풀에 돌려준다. 그런데 클라이언트가 **세션 상태를 바꾸는 SQL**을 실행하면, 프록시는 다른 클라이언트가 그 연결을 재사용하면 안 된다고 판단해 **세션을 그 연결에 고정(pinning)**한다. pinning된 연결은 세션이 끝날 때까지 다른 클라이언트가 쓸 수 없으므로 풀 효율이 떨어진다.

**모든 엔진 공통**

- 16 KB를 넘는 SQL 문 (statement text size > 16 KB)

**PostgreSQL**

- `SET` 명령(단, 명시적 트랜잭션 블록 안의 `SET LOCAL`과 `set_config(name, value, true)`는 예외. `set_config(..., true)`는 pin을 유발한다)
- `PREPARE`, `EXECUTE`, `DEALLOCATE`, `DISCARD`로 prepared statement 관리
- 임시 테이블·임시 시퀀스·임시 뷰 생성
- 커서 선언(`DECLARE`), `LISTEN`
- `auto_explain` 같은 라이브러리 모듈 로드
- `nextval`·`setval` 같은 시퀀스 함수 사용
- `pg_advisory_lock`, `pg_try_advisory_lock` 같은 세션 수준 advisory lock (`pg_advisory_xact_lock` 계열은 pin하지 않음)
- 파라미터를 기본값으로 되돌리는 `SET`/`set_config`
- 커넥션 풀의 reset 쿼리로 `DISCARD ALL`을 쓰는 경우 — 연결 반환 시 pin된다

**MySQL·MariaDB**

- 테이블 잠금(`LOCK TABLE`, `LOCK TABLES`, `FLUSH TABLES WITH READ LOCK`)
- `GET_LOCK`으로 이름 있는 잠금 생성
- 사용자·시스템 변수 설정(일부 추적 변수 예외). 필요하면 세션 pinning 필터로 완화
- 임시 테이블 생성
- prepared statement(SQL 텍스트든 바이너리 프로토콜이든)
- `ROW_COUNT`, `FOUND_ROWS` 호출
- `/*! ... */`, `/*M! ... */` 실행 주석(executable comment)

**SQL Server** — MARS, DTC, 임시 테이블·트랜잭션·커서·prepared statement, 일부 `SET` 옵션.

**확인 지표** — CloudWatch `DatabaseConnectionsCurrentlySessionPinned`. `DatabaseConnections` 대비 이 값의 비율이 높으면 대부분의 연결이 pin되어 멀티플렉싱이 거의 안 되고 있다는 뜻이다.

**줄이는 방법**

- `SET` 등 초기화 SQL을 앱 코드에서 빼고 프록시의 **initialization query**(`init_query`)로 옮긴다. 모든 새 DB 연결에 같은 설정이 적용되므로 pin 없이 동일한 세션 상태를 만들 수 있다. (PostgreSQL 드라이버의 startup parameter로 넘길 수 있는 옵션은 그 방식을 쓰면 `SET` 왕복 자체가 없어진다.)
- PostgreSQL이라면 JDBC 드라이버의 서버 측 prepared statement를 끈다. PostgreSQL JDBC는 `prepareThreshold`(기본 5)가 0이면 서버 prepare를 쓰지 않는다. MySQL Connector/J는 `useServerPrepStmts` 기본값이 `false`다.
- MySQL 계열은 `session_pinning_filters = ["EXCLUDE_VARIABLE_SETS"]`로 변수 `SET`을 pin에서 제외할 수 있다. 다만 **PostgreSQL은 이 필터를 지원하지 않는다.** 게다가 필터는 `SET`이 사실상 무동작(기본값과 같은 값 설정)이거나 같은 트랜잭션 안에서만 상태가 쓰일 때에만 안전하다. 만능 해법으로 쓰면 안 된다.
- `DISCARD ALL`을 reset 쿼리로 설정한 풀 설정을 확인하고 제거한다.

### 5-2. Secrets Manager · IAM 인증 연동 흐름

RDS Proxy는 두 구간을 따로 인증한다.

| 구간 | 방법 | 비고 |
| --- | --- | --- |
| 클라이언트 → 프록시 | DB 사용자/비밀번호(시크릿과 매칭) 또는 **IAM 인증** | IAM 인증을 쓰려면 TLS 필요 |
| 프록시 → DB | **Secrets Manager의 자격증명** 또는 **end-to-end IAM** | end-to-end IAM은 MySQL·PostgreSQL·MariaDB에서 지원 |

**Standard IAM 인증(가장 흔한 조합)**

1. DB 사용자마다 Secrets Manager 시크릿을 하나 만든다(프록시당 최대 200개).
2. 프록시에 `auth { auth_scheme = "SECRETS", secret_arn = ..., iam_auth = "REQUIRED" }`를 설정한다.
3. 클라이언트는 AWS SDK의 RDS Signer로 **IAM 인증 토큰**을 만들어 비밀번호 자리에 넣는다. 이 토큰의 수명은 **15분**이고, 연결할 때마다 새로 만들 수 있다.
4. 클라이언트 IAM 주체에는 `rds-db:connect` 권한을 준다. 리소스 ARN은 `arn:aws:rds-db:<region>:<account>:dbuser:<db-resource-id>/<db-user>` 형식이다.
5. 프록시의 IAM 역할에는 `secretsmanager:GetSecretValue`와(CMK를 쓰면) `kms:Decrypt` 권한을 준다. 신뢰 정책의 Principal은 `rds.amazonaws.com`이다.

주의할 점이 있다. Standard IAM 인증에서 프록시는 Secrets Manager의 비밀번호로 DB에 붙기 때문에, **같은 DB 사용자에 `rds_iam` 역할까지 부여하면 IAM 인증과 비밀번호 인증이 섞여 연결이 불안정해질 수 있다.** 자주 끊기고 재연결되는 증상이 있으면 `rds_iam` 부여를 제거하고 비밀번호 인증만 쓰라고 AWS 문서는 안내한다.

**End-to-end IAM 인증**

- 프록시의 `default_auth_scheme`을 `IAM_AUTH`로 설정하면 클라이언트→프록시와 프록시→DB가 모두 IAM 인증이 된다. Secrets Manager 시크릿이 필요 없다.
- DB 사용자에 `rds_iam`을 부여하고, 프록시 IAM 역할에 `rds-db:connect`를 준다.
- 자격증명 회전 부담은 줄지만, 시크릿 기반 회전·감사 체계를 쓰고 있다면 기존 방식을 유지하는 편이 낫다.

**시크릿 회전 주의** — Secrets Manager 자동 회전에서 **alternating users(교대 사용자) 전략은 RDS Proxy가 지원하지 않는다.** 단일 사용자(single user) 전략을 쓴다. 프록시는 DB 자격증명을 직접 들고 있지 않고 Secrets Manager에서 가져오므로, 앱 코드는 시크릿을 읽을 필요조차 없다.

### 5-3. Multi-AZ Failover와 연결 유지

- 프록시는 같은 **IP 주소**에서 연결을 계속 받고, 새 Primary로 자동으로 라우팅한다. 그래서 클라이언트는 DNS 전파 지연, 로컬 DNS 캐시, 연결 타임아웃, "지금 writer가 누구인지"에 대한 불확실성에서 자유롭다.
- **유휴 애플리케이션 연결은 끊지 않고 유지**한다. 트랜잭션이나 SQL 문 실행 중이던 연결만 취소된다.
- writer가 내려가 있는 동안 들어온 요청은 프록시가 **대기**시킨다. 이 대기 시간도 `connection_borrow_timeout` 안에서 동작한다.
- Multi-AZ DB 클러스터(읽기 가능한 Standby 2개)는 통상 35초 이내 Failover로 설명된다. 일반 Multi-AZ DB 인스턴스·Aurora Failover에서는 **최대 66% 단축**이 공식 수치다.
- Blue/Green 배포의 switchover에서도 프록시가 전환을 인지해 새 환경으로 연결을 돌려 DNS 전파 지연을 없앤다.

### 5-4. 풀 튜닝 파라미터

아래 파라미터는 모두 **대상 그룹(target group)** 설정이다(콘솔의 connection pool settings, CLI `modify-db-proxy-target-group`).

| 파라미터 | 기본값 | 범위 | 의미와 튜닝 포인트 |
| --- | --- | --- | --- |
| `max_connections_percent` | 100 | 1~100 (DB `max_connections`의 %) | 프록시가 DB에 열 수 있는 최대 연결의 상한. DB 전체 트래픽이 프록시를 통하면 100도 되지만, DBA·배치·다른 경로가 있으면 낮춘다. **최근 최대 사용량의 30% 이상 헤드룸**을 두라고 AWS는 권고한다. `MaxDatabaseConnectionsAllowed` 지표는 내부 모니터링용 예약 연결을 제외한 값이라 설정값보다 작을 수 있다 |
| `max_idle_connections_percent` | 50 (`max_connections_percent`의 50%, SQL Server 5%) | 0~`max_connections_percent` | 유휴 DB 연결을 풀에 얼마나 남길지. 높이면 스파이크 때 borrow 대기가 줄지만 유휴 연결이 DB 자원을 쓴다. 낮추면 idle 연결을 적극적으로 닫아 Aurora Serverless v2 비용·경합을 줄이지만 대기가 늘 수 있다 |
| `connection_borrow_timeout` | 120초 | 0~300초(5분) | 풀이 포화됐거나 Failover로 서버가 없을 때 DB 연결을 빌리기까지 기다리는 시간. 0은 풀에 이미 연결이 없으면 즉시 실패하므로 권장하지 않는다 |
| `idle_client_timeout` (`IdleClientTimeout`) | 1,800초(30분) | 60초~8시간 | 클라이언트 연결이 유휴 상태로 유지되는 시간. 연결이 오래 없으면 줄이고, 자주 연결이 생기면 늘린다. 별개로 **클라이언트 연결 최대 수명 24시간**은 강제된다 |
| `init_query` | 없음 | SQL 문 여러 개(`;` 구분) | 새 DB 연결마다 실행할 초기화 SQL. 앱의 `SET`을 여기로 옮겨 pin을 줄인다. 비밀번호 같은 민감 값은 넣지 않는다 |

**계층 간 타임아웃 정렬** — AWS 문서는 상위 계층(앱)의 타임아웃이 하위 계층(프록시)의 타임아웃보다 짧거나 같도록 맞추라고 권한다. 예를 들어 앱의 커넥션 획득 타임아웃(30초)이 프록시의 `connection_borrow_timeout`(120초)보다 짧아야, 프록시가 대기하는 동안 앱이 먼저 타임아웃으로 실패하는 불일치를 줄일 수 있다.

### 5-5. CloudWatch 핵심 지표 5개

RDS Proxy 지표는 `AWS/RDS` 네임스페이스의 `ProxyName`·`EndpointName`·`TargetGroup`·`Target`·`TargetRole` 차원으로 발행된다. 프록시는 여러 EC2 인스턴스 위에 분산될 수 있으므로 통계로 합산해서 본다.

| 지표 | 의미 | 통계 | 활용 |
| --- | --- | --- | --- |
| `DatabaseConnections` | 현재 DB 연결 수(셋업 중 포함) | `Sum` | `MaxDatabaseConnectionsAllowed`와 비교해 포화 여부 확인 |
| `ClientConnections` | 현재 클라이언트 연결 수(셋업 중 포함) | `Sum` | `ClientConnections / DatabaseConnections`로 멀티플렉싱 효율 확인 |
| `DatabaseConnectionsCurrentlySessionPinned` | 세션 상태 변경으로 pin된 DB 연결 수 | `Sum` | `DatabaseConnections` 대비 비율이 높으면 pinning 유발 SQL을 찾는다 |
| `DatabaseConnectionsBorrowLatency` | DB 연결을 빌리는 데 걸린 시간(마이크로초) | `Average` | 상승하면 풀 포화·Failover 대기. `connection_borrow_timeout`·`max_connections_percent` 검토 |
| `QueryDatabaseResponseLatency` | DB가 쿼리에 응답한 시간(마이크로초) | `Average` | DB 자체의 응답 지연. PostgreSQL Extended Protocol 워크로드 데이터는 포함하지 않는다 |

보조로 함께 보면 좋은 지표: `MaxDatabaseConnectionsAllowed`(현재 허용 상한), `DatabaseConnectionsSetupFailed`(DB 연결 실패), `ClientConnectionsSetupFailedAuth`(인증·TLS 설정 오류), `AvailabilityPercentage`(대상 그룹 가용 시간 비율), `QueryResponseLatency`(프록시가 요청을 받고 응답한 시간 — Extended Protocol 제외).

> **함정** — `QueryDatabaseResponseLatency`·`QueryRequests`·`QueryResponseLatency`는 PostgreSQL **Extended Protocol** 워크로드 데이터를 포함하지 않는다. JDBC 기본 설정처럼 extended protocol을 쓰는 PostgreSQL 앱에서는 이 지표가 비어 보일 수 있으니, DB 지표(Performance Insights·`DatabaseConnectionsBorrowLatency` 등)와 함께 봐야 한다.

### 5-6. 그 밖의 한도·제약

- 계정당 프록시 **20개**(Service Quotas로 증설 요청), 프록시당 시크릿 **200개**, 추가 엔드포인트 **20개**.
- 기본 엔드포인트는 프록시에 설정한 서브넷 중 **2개 AZ**에만 프로비저닝된다.
- 프록시는 DB와 **같은 VPC**에 있어야 하고 공인 접근이 안 된다. VPC 테넌시가 `dedicated`인 경우, `Enforce Mode` 암호화 제어가 켜진 VPC에서는 쓸 수 없다.
- 프록시 하나는 **대상 DB 인스턴스·클러스터 하나**에 연결된다. 같은 대상에 프록시를 여러 개 붙이는 것은 HA 목적으로 권장되지 않는다(프록시 자체가 Multi-AZ로 배포됨). 붙인다면 `max_connections_percent` 합계가 100을 넘지 않게 한다.
- 프록시는 `rdsproxyadmin` DB 사용자를 만든다. 손대면 프록시가 고장 난다.
- Aurora Serverless v1 클러스터, RDS Custom for SQL Server에는 쓸 수 없다. RDS DB 인스턴스의 읽기 복제본에는 프록시를 연결할 수 없고, reader 엔드포인트는 Aurora·Multi-AZ DB 클러스터에서만 지원된다.
- RDS Proxy에서는 IAM **global condition context key를 지원하지 않는다**(`aws:SourceIp` 같은 조건으로 프록시 접근을 제한하려는 정책은 동작하지 않는다).
- DB 파라미터 그룹 변경을 프록시에 반영하려면 인스턴스 재부팅(클러스터 파라미터는 클러스터 재부팅)이 필요하다.

## 6. 실전 예시 — Terraform과 CLI 점검

### 6-1. Terraform — IAM 역할·보안 그룹·프록시·대상 그룹·대상

아래 예시는 RDS for PostgreSQL 인스턴스 하나를 대상으로, **클라이언트는 IAM 인증(`iam_auth = REQUIRED`)**, **프록시는 Secrets Manager 자격증명**으로 DB에 붙는 구성을 Terraform으로 만든 것이다. `var.db_secret_arn`, `var.private_subnet_ids`, `var.db_instance_identifier`, `var.app_security_group_id`, `var.db_security_group_id`는 기존 네트워크·DB 모듈에서 넘긴다고 가정했다.

```hcl
data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

# 1) 프록시가 시크릿을 읽을 수 있는 IAM 역할 (신뢰 주체: rds.amazonaws.com)
data "aws_iam_policy_document" "rds_proxy_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["rds.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "rds_proxy" {
  name               = "orders-rds-proxy-role"
  assume_role_policy = data.aws_iam_policy_document.rds_proxy_assume.json
}

data "aws_iam_policy_document" "rds_proxy_secret" {
  statement {
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.db_secret_arn]
  }

  # 시크릿을 고객 관리형 KMS 키(CMK)로 암호화한 경우에만 필요
  dynamic "statement" {
    for_each = var.kms_key_arn == "" ? [] : [var.kms_key_arn]
    content {
      effect    = "Allow"
      actions   = ["kms:Decrypt"]
      resources = [statement.value]
      condition {
        test     = "StringEquals"
        variable = "kms:ViaService"
        values   = ["secretsmanager.${data.aws_region.current.region}.amazonaws.com"]
      }
    }
  }
}

resource "aws_iam_role_policy" "rds_proxy_secret" {
  name   = "read-db-secret"
  role   = aws_iam_role.rds_proxy.id
  policy = data.aws_iam_policy_document.rds_proxy_secret.json
}

# 2) 프록시 보안 그룹 — 앱 SG에서 5432 인바운드, DB SG로 5432 아웃바운드
resource "aws_security_group" "rds_proxy" {
  name        = "orders-rds-proxy-sg"
  description = "Allow app to RDS Proxy and proxy to database"
  vpc_id      = var.vpc_id

  ingress {
    description     = "PostgreSQL from app"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [var.app_security_group_id]
  }

  egress {
    description     = "PostgreSQL to database"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [var.db_security_group_id]
  }

  tags = { Name = "orders-rds-proxy-sg" }
}
# DB 보안 그룹에는 aws_security_group.rds_proxy.id 에서 오는 5432 인바운드를 추가해야 한다.

# 3) RDS Proxy — 클라이언트는 IAM 인증, 프록시는 Secrets Manager 자격증명
resource "aws_db_proxy" "orders" {
  name                   = "orders-db-proxy"
  engine_family          = "POSTGRESQL"
  role_arn               = aws_iam_role.rds_proxy.arn
  vpc_subnet_ids         = var.private_subnet_ids # 서로 다른 AZ의 프라이빗 서브넷 2개 이상
  vpc_security_group_ids = [aws_security_group.rds_proxy.id]

  require_tls         = true
  idle_client_timeout = 1800 # 30분 (최대 8시간, 최대 연결 수명 24시간은 강제)
  debug_logging       = false

  auth {
    auth_scheme = "SECRETS"
    description = "orders_app user via Secrets Manager"
    iam_auth    = "REQUIRED"
    secret_arn  = var.db_secret_arn
  }

  tags = { Name = "orders-db-proxy" }
}

# 4) 기본 대상 그룹 — 풀 크기·대기 시간·초기화 쿼리
resource "aws_db_proxy_default_target_group" "orders" {
  db_proxy_name = aws_db_proxy.orders.name

  connection_pool_config {
    connection_borrow_timeout    = 120
    max_connections_percent      = 80 # DB max_connections의 80%까지만 사용(헤드룸 확보)
    max_idle_connections_percent = 40 # max_connections_percent의 50%가 기본값
    init_query                   = "SET application_name = 'orders-api'"
    # session_pinning_filters = ["EXCLUDE_VARIABLE_SETS"] # MySQL 계열 전용. PostgreSQL 미지원
  }

  lifecycle {
    replace_triggered_by = [aws_db_proxy.orders.id]
  }
}

# 5) 대상 등록 — RDS 인스턴스 또는 Aurora 클러스터 중 하나만 지정
resource "aws_db_proxy_target" "orders" {
  db_proxy_name         = aws_db_proxy.orders.name
  target_group_name     = aws_db_proxy_default_target_group.orders.name
  db_instance_identifier = var.db_instance_identifier
  # Aurora 클러스터 대상이면 위 대신: db_cluster_identifier = var.db_cluster_identifier

  lifecycle {
    replace_triggered_by = [aws_db_proxy.orders.id]
  }
}

# 6) Lambda(또는 EKS Pod Role)에 프록시로의 IAM 인증 권한 부여
data "aws_iam_policy_document" "lambda_rds_connect" {
  statement {
    effect  = "Allow"
    actions = ["rds-db:connect"]
    resources = [
      "arn:aws:rds-db:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:dbuser:${var.db_instance_resource_id}/orders_app",
    ]
  }
}
```

몇 가지 주의점.

- `aws_db_proxy_default_target_group`과 `aws_db_proxy_target`은 프록시가 다시 만들어지면 Terraform이 추적을 잃는다. 문서가 권하듯 `replace_triggered_by = [aws_db_proxy.orders.id]`를 붙인다.
- `aws_db_proxy`의 `auth` 블록에 `client_password_auth_type`(예: `POSTGRES_SCRAM_SHA_256`)을 추가할 수 있지만, 클라이언트가 IAM 인증만 쓰는 경우에는 필수가 아니다. 비밀번호 인증과 병행하면 설정한다.
- Aurora Serverless v2도 `aws_db_proxy`로 동일하게 만든다. `aws_db_proxy_target`의 `db_cluster_identifier`에 클러스터 ID를 넣는다.
- 예시는 Terraform AWS Provider v6(2026-12 기준 6.75) 기준이다. v5 이하에서는 `data.aws_region.current.region` 대신 `data.aws_region.current.name`을 쓴다.

### 6-2. Pinning 점검 SQL과 CLI 명령

**프록시·대상 그룹·대상 상태 확인**

```bash
# 프록시 목록과 엔드포인트
aws rds describe-db-proxies \
  --query 'DBProxies[].{Name:DBProxyName,Endpoint:Endpoint,Engine:EngineFamily,TLS:RequireTLS,Status:Status}' \
  --output table

# 풀 설정(connection pool config) 확인
aws rds describe-db-proxy-target-groups --db-proxy-name orders-db-proxy \
  --query 'TargetGroups[].ConnectionPoolConfig' --output json

# 대상 DB의 상태 확인
aws rds describe-db-proxy-targets --db-proxy-name orders-db-proxy \
  --query 'Targets[].{Type:TargetType,State:TargetHealth.State,Reason:TargetHealth.Reason}' \
  --output table
```

**CloudWatch 지표 즉시 확인**

```bash
aws cloudwatch get-metric-statistics \
  --namespace AWS/RDS \
  --metric-name DatabaseConnectionsCurrentlySessionPinned \
  --dimensions Name=ProxyName,Value=orders-db-proxy \
  --start-time "$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 60 --statistics Sum --output table
```

`DatabaseConnections`·`MaxDatabaseConnectionsAllowed`·`DatabaseConnectionsBorrowLatency`도 같은 방식으로 조회해 서로 비교한다.

**PostgreSQL — pin을 유발하는 세션 찾기**

```sql
-- 현재 DB의 연결 상태 분포
SELECT state, count(*) AS connections
FROM pg_stat_activity
WHERE datname = 'orders'
GROUP BY state;

-- SET / PREPARE / 임시 테이블 / LISTEN 등 pin 유발 패턴을 실행한 세션 찾기
SELECT pid, state, query_start, left(query, 100) AS query
FROM pg_stat_activity
WHERE datname = 'orders'
  AND query ~* '^\s*(SET|PREPARE|EXECUTE|DEALLOCATE|DECLARE|CREATE\s+TEMP|LISTEN)'
ORDER BY query_start;

-- DB의 max_connections 확인 (프록시 max_connections_percent의 기준)
SHOW max_connections;
```

**MySQL — pin을 유발하는 세션 찾기**

```sql
-- 준비된 statement 수와 세션 변수 변경 여부 확인
SHOW GLOBAL STATUS LIKE 'Prepared_stmt_count';

SELECT id, user, db, command, time, state, LEFT(info, 100) AS query
FROM information_schema.processlist
WHERE db = 'orders'
  AND info IS NOT NULL
  AND info REGEXP '^(SET|PREPARE|LOCK TABLES|GET_LOCK|CREATE TEMPORARY)'
ORDER BY time DESC;
```

여기서 `SET`·`PREPARE`·`CREATE TEMPORARY` 같은 패턴이 자주 보이고 `DatabaseConnectionsCurrentlySessionPinned`가 `DatabaseConnections`에 가깝다면, 앱 코드·드라이버 설정·`init_query`를 먼저 손보는 것이 순서다.

**주요 서비스까지 한 번에 보는 CloudWatch 알람 예시**

- `DatabaseConnections` ≥ 0.8 × `MaxDatabaseConnectionsAllowed` → 경고
- `DatabaseConnectionsCurrentlySessionPinned` ≥ 0.5 × `DatabaseConnections` (5분 이상) → pinning 경고
- `DatabaseConnectionsBorrowLatency` 평균 > 수십 ms(파워 정상 기준 대비) → 풀 포화·Failover 경고
- `ClientConnectionsSetupFailedAuth` > 0 → 인증·TLS 설정 오류 조사
- `AvailabilityPercentage` < 100 → 대상 그룹 가용성 악화

## 7. 운영 체크리스트 & 흔한 실수

### 7-1. 흔한 실수와 대응

| 흔한 실수 | 무슨 일이 생기나 | 대응 |
| --- | --- | --- |
| RDS Proxy를 붙이면 모든 커넥션 문제가 사라진다고 기대 | pinning·풀 상한·`max_connections_percent`에 따라 여전히 대기·거절이 생긴다 | `DatabaseConnectionsCurrentlySessionPinned`와 `DatabaseConnectionsBorrowLatency`를 먼저 모니터링 |
| PostgreSQL에서 `session_pinning_filters`를 쓰려고 함 | PostgreSQL은 이 설정을 지원하지 않는다(MySQL 계열 전용) | `init_query`로 초기화 SQL을 옮기고, 드라이버의 서버 prepare를 끄고(`prepareThreshold=0` 등), `DISCARD ALL` reset 쿼리를 제거 |
| HikariCP `maxLifetime`을 24시간 이상으로 설정 | 프록시가 24시간에 클라이언트 연결을 강제로 끊어 앱에 예외가 난다 | 앱 풀 `maxLifetime` < 24시간(기본 30분이면 안전), `idleTimeout` < `IdleClientTimeout`(1,800초) |
| `max_connections_percent`를 100으로 둔 채 다른 직접 연결도 쓰기 | 프록시가 DB 연결을 모두 쓰고 DBA·배치 접속이 실패할 수 있다 | 프록시와 직접 연결을 합쳐 100%를 넘지 않게. AWS는 관측 최대 사용량의 30% 이상 헤드룸 권장 |
| Aurora Serverless v2 auto-pause(0 ACU)를 켜 두고 프록시를 붙임 | 프록시가 인스턴스마다 연결을 유지해 자동 일시정지가 되지 않는다 | 프록시가 필요 없는 개발·테스트 클러스터에서는 프록시를 제거 |
| Aurora Serverless v2에 프록시를 붙이고 비용을 0.5 ACU 기준으로 계산 | 프록시는 최소 8 ACU 기준으로 청구되어 월 `$146`이 기본으로 나옴 | 월 비용에 프록시 최소 요금을 먼저 넣고, 필요성을 판단 |
| 테스트용 프록시를 삭제하지 않음 | 트래픽이 없어도 프록시가 존재하는 동안 계속 과금 | `describe-db-proxies`로 목록 점검, 불필요한 프록시 삭제 |
| 같은 DB 사용자에 `rds_iam`과 비밀번호 인증을 섞음(standard IAM) | 연결이 자주 끊기고 재연결되는 불안정이 생길 수 있다 | standard IAM 조합에서는 `rds_iam` 부여 제거. end-to-end IAM이면 반대로 `rds_iam`이 필요 |
| Secrets Manager 시크릿 회전에 alternating users 전략 사용 | RDS Proxy가 지원하지 않는다 | single user 전략으로 회전. 시크릿은 DB 사용자별로 하나씩 |
| 프록시의 `init_query`에 민감 정보를 넣음 | 대상 그룹 설정 조회 권한이 있는 사람이 초기화 쿼리를 볼 수 있다 | 비밀번호·키는 넣지 않는다. 초기화 쿼리에는 `SET` 수준의 설정만 |
| 프록시를 HA 목적으로 여러 개 붙임 | 프록시 자체가 Multi-AZ로 배포된다. 여러 개는 풀 상한 충돌·비용 증가만 부른다 | 대상 DB당 프록시 1개. 꼭 나눌 때는 `max_connections_percent` 합계 < 100 |
| `QueryDatabaseResponseLatency`가 비어 있다고 DB가 멀쩡하다고 판단 | PostgreSQL Extended Protocol 워크로드는 이 지표에 포함되지 않는다 | DB 쪽 지표(`DatabaseConnectionsBorrowLatency`, Performance Insights, DB `DatabaseConnections`)와 함께 본다 |
| Lambda 핸들러 밖에서 커넥션을 재사용하지 않음 | 프록시를 써도 요청마다 프록시와 새 TLS 연결을 맺어 지연이 늘어난다 | 실행 환경 전역에서 연결·풀을 재사용하고, IAM 토큰만 필요 시 갱신. 앱 풀을 작게 유지 |

### 7-2. 도입 전 체크리스트

1. **현재 상태 측정** — DB `DatabaseConnections`·`ConnectionAttempts`·`max_connections`와 앱의 Pod 수·풀 크기·Lambda 동시 실행 수를 같이 본다.
2. **대상 결정** — RDS 인스턴스인지 Aurora 클러스터인지, Provisioned인지 Serverless v2인지에 따라 프록시 요금 기준이 달라진다. 서울 리전 기준 월 비용(최소 2 vCPU / 8 ACU)을 먼저 계산한다.
3. **인증 방식 선택** — Standard IAM(클라이언트 IAM + Secrets Manager) 또는 end-to-end IAM(`IAM_AUTH`). DB 사용자에 `rds_iam`을 줄지 여부를 여기서 확정한다.
4. **네트워크** — 프록시를 DB와 같은 VPC의 서로 다른 AZ 프라이빗 서브넷 2개 이상에 두고, 앱 SG → 프록시 SG → DB SG 방향으로 5432(또는 3306)를 연다.
5. **풀 설정** — `max_connections_percent`는 최근 최대 사용량의 1.3배 이상, 남는 트래픽이 있으면 그만큼 낮춘다. `connection_borrow_timeout`은 앱의 커넥션 획득 타임아웃보다 길게 두지 않는다. PostgreSQL이면 `init_query`로 초기화 SQL을 옮긴다.
6. **앱 풀 정렬** — HikariCP `maxLifetime` < 24시간, `idleTimeout` < `IdleClientTimeout`. Lambda는 핸들러 밖에서 연결을 재사용한다.
7. **Pinning 점검** — 배포 후 `DatabaseConnectionsCurrentlySessionPinned / DatabaseConnections`가 낮은지 확인하고, 높으면 SQL 패턴·드라이버 prepare·`DISCARD ALL`을 점검한다.
8. **알람** — 포화(`DatabaseConnections` vs `MaxDatabaseConnectionsAllowed`), pin 비율, borrow latency, 인증 실패를 알람으로 건다.
9. **Failover 리허설** — Multi-AZ Failover를 테스트해 앱이 진행 중 트랜잭션만 재시도하고 유휴 연결은 유지되는지 확인한다.
10. **비용 점검** — CUR에서 `APN2-RDS:ProxyUsage`·`APN2-RDS:Proxy-ASv2-Usage`를 확인하고, 불필요한 프록시·추가 엔드포인트(PrivateLink 요금)가 없는지 본다.

## 정리

- **커넥션 고갈의 원인은 앱이 아니라 "클라이언트 수 × 커넥션"이다.** 짧은 수명의 Lambda·오토스케일링 EKS Pod가 `max_connections`에 도달하고, Multi-AZ Failover에서는 DNS 캐시와 재연결 폭주가 장애를 늘린다.
- **RDS Proxy는 트랜잭션 단위 멀티플렉싱으로 많은 클라이언트를 적은 DB 연결에 매핑한다.** 같은 엔드포인트·IP로 새 Primary에 자동 라우팅해 Failover 시간을 최대 66% 줄이고, 유휴 앱 연결을 유지한다.
- **서울 리전 요금(Price List API 2026-12-18 기준)** 은 프로비저닝 `$0.018`/vCPU·시간(최소 2 vCPU), Aurora Serverless v2 `$0.025`/ACU·시간(최소 8 ACU)이다. 1초 단위 과금에 생성·수정 시 10분 최소 요금이 붙는다. 트래픽과 무관하게 대상 DB 크기에 비례해 계속 과금되므로, 작은 Serverless v2 클러스터에서는 프록시가 DB보다 비쌀 수 있다.
- **Pinning은 멀티플렉싱의 최대 변수다.** PostgreSQL의 `SET`·prepared statement·임시 테이블·`DISCARD ALL`, MySQL의 prepared statement·변수 설정 등이 pin을 유발한다. `DatabaseConnectionsCurrentlySessionPinned`로 비율을 보고 `init_query`·드라이버 설정·리셋 쿼리로 줄인다. PostgreSQL은 `EXCLUDE_VARIABLE_SETS` 필터를 지원하지 않는다.
- **인증은 Standard IAM + Secrets Manager 또는 end-to-end IAM(`IAM_AUTH`)으로 정리한다.** IAM 토큰 수명은 15분이고 TLS가 필요하다. Standard IAM에서 `rds_iam`을 섞지 말고, 시크릿 회전은 single user 전략만 쓴다.
- **앱 커넥션 풀(HikariCP·PgBouncer)을 대체하는 것이 아니라 함께 쓴다.** 앱 풀은 프록시와의 반복 연결 비용을 줄이고, DB 보호는 프록시의 `max_connections_percent`가 맡는다. `maxLifetime` < 24시간, `idleTimeout` < `IdleClientTimeout`을 지킨다.

## 참고

- Amazon RDS Proxy 제품 페이지: https://aws.amazon.com/rds/proxy/
- Amazon RDS Proxy 요금: https://aws.amazon.com/rds/proxy/pricing/
- AWS Price List API, AmazonRDS (ap-northeast-2): https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/ap-northeast-2/index.json
- AWS Black Belt Online Seminar, Amazon RDS Proxy (2025-12): https://pages.awscloud.com/rs/112-TZM-766/images/AWS-Black-Belt_2025_RDS-Proxy-overview_1212_v1.pdf
- Amazon RDS 문서, Amazon RDS Proxy: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.html
- Amazon RDS 문서, Planning where to use RDS Proxy: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-planning.html
- Amazon RDS 문서, RDS Proxy concepts and terminology: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.howitworks.html
- Amazon RDS 문서, Avoiding pinning an RDS Proxy: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html
- Amazon RDS 문서, Monitoring RDS Proxy metrics with Amazon CloudWatch: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.monitoring.html
- Amazon RDS 문서, RDS Proxy connection considerations: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-connections.html
- Amazon RDS 문서, Best practices — Common usage scenarios: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-best-practices.usage-scenarios.html
- Amazon RDS 문서, Best practices — Configuration guidelines: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-best-practices.configuration.html
- Amazon RDS 문서, Creating a proxy for Amazon RDS: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-creating.html
- Amazon RDS 문서, Configuring IAM authentication for RDS Proxy: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-iam-setup.html
- Amazon RDS 문서, Setting up database credentials for RDS Proxy: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-secrets-arns.html
- Amazon RDS 문서, Connecting to a database through RDS Proxy: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-connecting.html
- Amazon RDS 문서, IAM database authentication: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.html
- Amazon RDS 문서, Quotas and constraints for Amazon RDS (Maximum number of database connections): https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Limits.html
- Amazon Aurora 문서, Scaling to Zero ACUs with automatic pause and resume: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html
- AWS Secrets Manager 문서, Set up automatic rotation for Amazon RDS secrets: https://docs.aws.amazon.com/secretsmanager/latest/userguide/rotate-secrets_turn-on-for-db.html
- Terraform Registry, aws_db_proxy: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/db_proxy
- Terraform Registry, aws_db_proxy_default_target_group: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/db_proxy_default_target_group
- Terraform Registry, aws_db_proxy_target: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/db_proxy_target
- HikariCP README: https://github.com/brettwooldridge/HikariCP
- PgBouncer configuration: https://www.pgbouncer.org/config.html
- PostgreSQL JDBC, Connecting to the Database (prepareThreshold 등): https://jdbc.postgresql.org/documentation/use/
- MySQL Connector/J, Configuration Properties (useServerPrepStmts): https://dev.mysql.com/doc/connector-j/en/connector-j-reference-configuration-properties.html
