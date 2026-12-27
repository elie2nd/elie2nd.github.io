---
layout: post
title: "Amazon S3 Lifecycle과 Intelligent-Tiering 비용 최적화 실무 가이드 — 서울 리전 기준 스토리지 계층 설계"
date: 2026-12-27 09:00:00 +0900
categories: [AWS, Storage, FinOps]
tags: [AWS, S3, Lifecycle, Intelligent-Tiering, Storage Class, Glacier, FinOps, Terraform, Storage Lens]
description: "S3 비용이 조용히 불어나는 네 가지 원인부터 서울 리전(ap-northeast-2) 스토리지 클래스별 단가·최소 저장 기간·최소 객체 크기·검색 비용 비교, Lifecycle과 Intelligent-Tiering 선택 기준, 128KB 소형 객체 함정, 버전 관리·미완료 멀티파트 정리, Terraform 예시, Storage Lens·CloudWatch·CLI 확인 명령, 운영 체크리스트까지 공식 AWS 문서와 요금 목록 기준으로 정리합니다."
---

## 들어가며

Amazon S3는 저장한 만큼만 내는 요금 구조라서 처음에는 부담이 거의 없다. 버킷을 만들고 객체를 넣으면 S3 Standard에 차곡차곡 쌓이고, 청구서에도 몇 달러 수준으로만 보인다.

문제는 시간이 지나면서 드러난다. 오래된 로그가 몇 년째 S3 Standard에 그대로 남아 있고, 중간에 끊긴 멀티파트 업로드 파트가 보이지 않는 채로 쌓이고, 버전 관리 버킷에서는 이전 버전이 계속 과금된다. 거기에 "싸진다고 해서" 128KB도 안 되는 작은 객체까지 Standard-IA로 일괄 전환하면 전환 요청 요금과 최소 과금 크기 때문에 오히려 청구서가 올라가기도 한다.

이 글에서는 **2026-12-14에 발행된 AWS Price List API의 서울 리전(`ap-northeast-2`) 공개 요금**과 공식 Amazon S3 문서에서 확인한 수치만 사용해, S3 스토리지 계층을 설계하는 기준을 정리한다. 비교 표 → 선택 기준 → Terraform 예시 → 확인 명령 → 운영 체크리스트 순서로 따라가면 된다.

## 1. 왜 S3 비용이 예상보다 빠르게 불어나는가

S3 요금은 객체 크기·보관 기간·스토리지 클래스에 따라 달라진다. 요금이 커지는 전형적인 패턴은 네 가지다.

- **무기한 Standard 보관** — 버킷을 만들고 아무 설정도 하지 않으면 모든 객체가 S3 Standard에 남는다. 서울 리전 Standard는 첫 50TB 구간이 GB·월당 `$0.025`다. 1TB(1,024GB)를 한 달 보관하면 `$25.60`인데, 같은 1TB를 Standard-IA로 두면 `$14.13`, Glacier Instant Retrieval이면 `$5.12`, Glacier Deep Archive면 `$2.05`다. 삭제하지 않고 방치한 지난 로그·백업이 이 차이를 그대로 만든다.
- **완료되지 않은 멀티파트 업로드 방치** — 큰 파일을 나눠 올리다 실패한 업로드는 `CompleteMultipartUpload`가 호출되지 않은 채 파트만 남는다. 이 파트들도 스토리지 요금 대상이고, CloudWatch `BucketSizeBytes`와 `NumberOfObjects` 계산에도 포함된다. AWS 문서는 `AbortIncompleteMultipartUpload` Lifecycle 규칙을 모범 사례로 권장한다.
- **오래된 버전 누적** — 버전 관리를 켠 버킷에서 `Expiration` 규칙만 설정하면 현재 버전이 지워지는 대신 **삭제 표시(delete marker)만 새로 생긴다**. 공식 트러블슈팅 문서의 예시처럼 객체 100개가 있던 버킷에 7일 뒤 현재 버전 만료 규칙이 동작하면 객체 수는 200개가 된다(원본 100개가 비현재 버전으로 남고 delete marker 100개가 추가). 비현재 버전도 같은 스토리지 클래스 요금으로 계속 청구된다.
- **잘못된 소형 객체 전환** — S3 Standard-IA와 S3 Glacier Instant Retrieval은 최소 과금 객체 크기가 128KB라서, 그보다 작은 객체는 128KB로 계산해 요금을 매긴다. 게다가 Lifecycle 전환은 객체 하나마다 요청 1건으로 계산된다. 작은 객체는 절감액보다 전환 요청 요금이 커질 수 있다. AWS는 2024년 9월부터 기본 동작으로 **128KB 미만 객체를 어떤 스토리지 클래스로도 전환하지 않도록** 바꿨다.

## 2. 전체 동작 흐름 (9단계)

아래 다이어그램은 **예측 가능한 접근 패턴(Lifecycle로 직접 계층 전환)**과 **예측 불가능한 접근 패턴(Intelligent-Tiering 자동 계층 이동)**을 나란히 비교한 것이다.

![Amazon S3 Lifecycle 및 Intelligent-Tiering 스토리지 계층 설계](/assets/images/2026-12-27-aws-s3-lifecycle-intelligent-tiering-cost/s3-storage-tiering-architecture.png)

다이어그램의 번호 ①~⑨는 아래 목록과 1:1로 대응한다.

1. **① S3 Standard — 업로드 즉시 저장** — 기본 스토리지 클래스. 첫 50TB `$0.025/GB·월`, 450TB까지 `$0.024`, 그 초과 `$0.023`. 최소 저장 기간과 최소 과금 객체 크기는 없다.
2. **② 30일 후 → S3 Standard-IA 전환** — `object_size_greater_than = 131072` 필터로 128KB를 초과하는 객체만 전환 대상에 넣는다. Standard-IA는 `$0.0138/GB·월`, 검색 요금 `$0.01/GB`, 최소 저장 기간 30일, 최소 과금 크기 128KB다.
3. **③ 90일 후 → S3 Glacier Instant Retrieval 전환** — `$0.005/GB·월`, 검색 요금 `$0.03/GB`, 최소 저장 기간 90일, 최소 과금 크기 128KB. 밀리초 단위 즉시 조회가 가능하다. Standard-IA(30일)에서 여기로 오면 최소 기간을 채운 뒤(90일 시점) 전환하므로 조기 삭제 수수료가 없다.
4. **④ 365일 후 → S3 Glacier Deep Archive 전환, 730일 후 만료** — Deep Archive는 `$0.002/GB·월`로 가장 저렴하고, 최소 저장 기간은 180일, 표준 복원은 12시간 이내다. Glacier Flexible Retrieval을 먼저 거치는 워터폴도 가능하다. 730일이 되면 `Expiration`으로 만료한다(버전 관리 버킷에 남는 delete marker는 ⑥에서 정리).
5. **⑤ 미완료 멀티파트 업로드 정리 — `AbortIncompleteMultipartUpload`** — `DaysAfterInitiation = 7`로 두면 7일 안에 완료되지 않은 업로드 파트를 S3가 자동으로 삭제한다. 기존 업로드와 앞으로 생길 업로드에 모두 적용되고, 이미 완료된 객체에는 영향이 없다. 이 정리에는 조기 삭제 수수료가 붙지 않는다.
6. **⑥ 버전 관리 버킷 정리 — `NoncurrentVersionTransition` · `NoncurrentVersionExpiration`** — 이전 버전은 `NoncurrentVersionTransition`(예: 30일 후 Standard-IA)으로 저렴한 클래스로 보내고, `NoncurrentVersionExpiration`(예: 90일 후 영구 삭제, `newer_noncurrent_versions`로 최신 비현재 버전 개수 제한)으로 실제로 지운다.
7. **⑦ S3 Intelligent-Tiering 자동 이동** — 업로드 직후에는 Frequent Access(`$0.025/GB·월`)다. 30일 연속 무접근이면 Infrequent Access(`$0.0138`), 90일 연속 무접근이면 Archive Instant Access(`$0.005`)로 추가 요금 없이 자동 이동한다. 검색 요금과 최소 저장 기간이 없다.
8. **⑧ 선택형 Archive Access · Deep Archive Access 활성화** — 비동기 접근이 가능한 데이터에만 활성화한다. Archive Access(`$0.0045/GB·월`, 최소 90일)는 Glacier Flexible Retrieval과 같은 성능(Standard 복원 3~5시간)을, Deep Archive Access(`$0.002/GB·월`, 최소 180일)는 Glacier Deep Archive와 같은 성능(Standard 복원 12시간 이내)을 제공한다. 읽기 전에 `RestoreObject`로 복원해야 한다.
9. **⑨ 128KB 미만 객체는 자동 계층 이동·모니터링 대상에서 제외** — Intelligent-Tiering에 저장은 되지만 항상 Frequent Access 요금(`$0.025/GB·월`)으로 계산되고, 모니터링·자동화 요금(`$0.0025/1,000객체·월`)은 부과되지 않는다.

## 3. 서울 리전(ap-northeast-2) 스토리지 클래스 요금 비교

아래 표는 AWS Price List API의 서울 리전 공개 요금(`AmazonS3` offer 발행 2026-12-14, `AmazonS3GlacierDeepArchive` offer 발행 2026-12-10)과 공식 스토리지 클래스 비교 문서를 대조해 정리했다. 스토리지 단가는 첫 50TB 구간 기준이다.

| 스토리지 클래스 | 저장 요금 ($/GB·월) | 최소 저장 기간 | 최소 과금 객체 크기 | 검색·복원 비용 | 조회 지연 · 가용성 |
| --- | --- | --- | --- | --- | --- |
| S3 Standard | $0.025 (다음 450TB $0.024, 500TB 초과 $0.023) | 없음 | 없음 | 없음 | ms · ≥3 AZ · 99.99% |
| Intelligent-Tiering — Frequent Access | $0.025 (같은 구간 단가) | 없음 | 없음 | 없음 | ms · ≥3 AZ |
| Intelligent-Tiering — Infrequent Access | $0.0138 | 없음 | 없음 | 없음 | ms · ≥3 AZ |
| Intelligent-Tiering — Archive Instant Access | $0.005 | 없음 | 없음 | 없음 | ms · ≥3 AZ |
| Intelligent-Tiering — Archive Access (선택) | $0.0045 | 없음 | 없음 | 없음 (복원 후 읽기) | Standard 3~5시간 |
| Intelligent-Tiering — Deep Archive Access (선택) | $0.002 | 없음 | 없음 | 없음 (복원 후 읽기) | Standard 12시간 이내 |
| S3 Standard-IA | $0.0138 | 30일 | 128KB | 검색 $0.01/GB | ms · ≥3 AZ · 99.9% |
| S3 One Zone-IA | $0.011 | 30일 | 128KB | 검색 $0.01/GB | ms · 1 AZ · 99.5% |
| S3 Glacier Instant Retrieval | $0.005 | 90일 | 128KB | 검색 $0.03/GB | ms · ≥3 AZ · 99.9% |
| S3 Glacier Flexible Retrieval | $0.0045 | 90일 | 없음 (객체당 40KB 오버헤드) | Standard $0.011/GB · Bulk $0 · Expedited $0.033/GB | Expedited 1~5분 · Standard 3~5시간 · Bulk 5~12시간 |
| S3 Glacier Deep Archive | $0.002 | 180일 | 없음 (객체당 40KB 오버헤드) | Standard $0.022/GB · Bulk $0.005/GB | Standard 12시간 이내 · Bulk 48시간 이내 |

표를 읽을 때 놓치기 쉬운 조건은 다음과 같다.

- **Intelligent-Tiering 모니터링·자동화 요금** — `$0.0025/1,000객체·월`(100만 객체당 $2.50). 128KB 이상 객체에만 부과되고, 128KB 미만 객체는 모니터링 대상에서 빠진다. Intelligent-Tiering은 최소 저장 기간과 검색 요금이 없고, 계층 간 이동에 추가 요금도 없다.
- **Intelligent-Tiering의 Archive Access 티어** — Archive Access·Deep Archive Access로 보관된 객체에는 객체당 8KB(Standard 요금)와 32KB(해당 Glacier 요금)의 메타데이터 저장 비용이 추가된다. Archive Access를 90일로 설정하면 Archive Instant Access를 건너뛰고 바로 Archive Access로 가므로, 두 티어를 함께 쓰려면 Archive Access 일수를 그보다 길게(최대 730일) 잡는다.
- **Glacier Flexible Retrieval · Deep Archive의 40KB 오버헤드** — 아카이브된 객체마다 8KB는 S3 Standard 요금, 32KB는 해당 Glacier 클래스 요금으로 추가 청구된다. 작은 객체가 많은 버킷을 아카이브할수록 이 오버헤드가 커진다.
- **One Zone-IA는 단일 AZ** — S3 Standard-IA와 같은 내구성을 설계했지만 하나의 가용 영역에만 저장한다. AZ 손실 시 데이터를 잃을 수 있으므로, 다시 만들 수 있는 데이터나 복제본에만 쓴다.

### 3-1. 전환 요청 · 검색 · 조기 삭제 요금 (서울 리전)

| 항목 | 서울 리전 요금 |
| --- | --- |
| Lifecycle 전환 — Standard-IA · One Zone-IA · Intelligent-Tiering | $0.01 / 1,000객체 |
| Lifecycle 전환 — Glacier Instant Retrieval | $0.02 / 1,000객체 |
| Lifecycle 전환 — Glacier Flexible Retrieval | $0.03258 / 1,000객체 |
| Lifecycle 전환 — Glacier Deep Archive | $0.06 / 1,000객체 |
| 검색 — Standard-IA · One Zone-IA | $0.01 / GB |
| 검색 — Glacier Instant Retrieval | $0.03 / GB |
| 복원 — Glacier Flexible Retrieval | Standard $0.011/GB · Bulk $0 · Expedited $0.033/GB + Expedited 요청 $0.011/건 |
| 복원 — Glacier Deep Archive | Standard $0.022/GB · Bulk $0.005/GB |
| 조기 삭제(최소 저장 기간 잔여분) | Standard-IA $0.0138 · One Zone-IA $0.011 · Glacier Instant Retrieval $0.005 · Glacier Flexible Retrieval $0.0045 · Deep Archive $0.002 (GB·월) |
| Intelligent-Tiering 모니터링·자동화 | $0.0025 / 1,000객체·월 (128KB 이상) |
| S3 Storage Lens 고급 지표 | $0.20 / 100만 객체·월 (첫 25B 객체 구간) |

최소 저장 기간 전에 객체를 삭제·덮어쓰기·다른 클래스로 전환하면 남은 기간만큼의 스토리지 요금이 비례 계산되어 조기 삭제 수수료로 붙는다. 전환 규칙을 설계할 때는 "다음 전환 시점 − 현재 전환 시점"이 최소 저장 기간 이상이 되도록 일수를 잡아야 한다.

### 3-2. 1TB 기준 월 비용 감각

스토리지 사용량은 바이너리 GB(1GB = 2³⁰바이트)로 계산한다. 1TB(1,024GB)를 한 달 보관하는 비용으로 환산하면 차이가 분명하다.

| 보관 위치 | 월 비용 | Standard 대비 |
| --- | --- | --- |
| S3 Standard · Intelligent-Tiering Frequent Access | $25.60 | — |
| S3 Standard-IA · Intelligent-Tiering Infrequent Access | $14.13 | 약 45% 절감 |
| S3 Glacier Instant Retrieval · Intelligent-Tiering Archive Instant Access | $5.12 | 약 80% 절감 |
| S3 Glacier Flexible Retrieval · Intelligent-Tiering Archive Access | $4.61 | 약 82% 절감 |
| S3 Glacier Deep Archive · Intelligent-Tiering Deep Archive Access | $2.05 | 약 92% 절감 |

여기에 Intelligent-Tiering은 객체 수에 따른 모니터링 요금이 더해진다. 1TB를 1MB 객체 100만 개로 나눠 저장하면 모니터링 요금은 월 `$2.50`이고, 30일 뒤 Infrequent Access로 내려가는 절감액(`$11.47`)보다 작다. 반대로 **객체는 많은데 총용량이 작다면** 모니터링 요금이 절감액을 넘을 수 있으니, 접근 패턴을 안다면 Lifecycle이 낫다.

## 4. 실무 선택 기준 — Lifecycle vs Intelligent-Tiering

결론은 단순하다.

> **접근 패턴을 예측할 수 있으면 Lifecycle, 예측하기 어렵거나 들쭉날쭉하면 Intelligent-Tiering.**

| 기준 | Lifecycle | S3 Intelligent-Tiering |
| --- | --- | --- |
| 동작 방식 | 규칙에 적은 일수마다 S3가 지정한 클래스로 전환 | 접근 기록을 모니터링해 30일·90일 무접근 시 자동 이동 |
| 전환 시점 제어 | 직접 지정 (0일 전환도 가능) | 30일/90일 자동, Archive 티어는 90일~730일 사이에서 지정 |
| 도달 가능한 클래스 | Standard-IA, One Zone-IA, Intelligent-Tiering, Glacier IR/FR/DA | Frequent, Infrequent, Archive Instant + 선택형 Archive/Deep Archive Access |
| 추가 비용 | 전환 요청 요금 (1,000객체당 $0.01~$0.06) | 모니터링·자동화 $0.0025/1,000객체·월, 전환 요청 요금 |
| 최소 저장 기간 | 클래스별 30/90/180일 — 일찍 지우면 조기 삭제 수수료 | 없음 |
| 검색 요금 | Standard-IA·Glacier IR·FR·DA 모두 검색·복원 요금 있음 | 없음 |
| 128KB 미만 객체 | 전환 대상에서 기본 제외 (명시적 필터 필요) | 항상 Frequent Access 요금, 모니터링 제외 |
| 잘 맞는 경우 | 로그·백업처럼 수명 주기가 정해진 데이터, 큰 객체 위주 | 데이터 레이크·사용자 업로드·분석용 데이터처럼 접근이 불규칙한 데이터 |

실무에서는 버킷이나 prefix 단위로 섞어 쓰는 편이 낫다. 예를 들어 `logs/`는 보관 기간이 정해져 있으니 Lifecycle로 IA → Glacier IR → Deep Archive → 만료를 직접 지정하고, `raw/`처럼 들어오는대로 쌓이고 언제 읽힐지 모르는 데이터는 Intelligent-Tiering을 기본으로 두고 선택형 Archive 티어를 붙인다. 프리픽스별 접근 패턴이 궁금하면 S3 Storage Class Analysis(서울 리전 $0.10/100만 객체·월)로 30일 전환 후보를 분석할 수 있다.

### 4-1. 128KB 소형 객체 함정 — 숫자로 따져보기

Lifecycle 문서는 **"128KB 미만 객체는 어떤 스토리지 클래스로도 전환하지 않는다"**를 2024년 9월부터 기본 동작으로 적용하고 있다. 이 기본 동작은 `ObjectSizeGreaterThan`(Terraform `object_size_greater_than`) 필터를 직접 지정하면 무시된다. 문제는 필터 없이 "전체를 IA로" 같은 규칙을 만들 때다.

- **16KB 객체를 Standard-IA로 보내면** — Standard에서는 `16KB × $0.025/GB`로 월 약 `$0.00000038`이지만, Standard-IA는 최소 과금 크기 128KB를 적용해 `128KB × $0.0138/GB` = 월 약 `$0.00000168`이 된다. **약 4.4배 더 비싸다.** 여기에 전환 요청 요금 `$0.00001/객체`가 더해진다.
- **128KB를 겨우 넘는 130KB 객체를 Standard-IA로 보내면** — 월 절감액은 `130KB × ($0.025 − $0.0138)` ≈ `$0.00000139`다. 전환 요청 요금 `$0.00001`을 회수하는 데 약 **7개월**이 걸린다. 30일만 보관하고 지울 객체라면 절감액(`$0.0000417`)이 전환비(`$0.00001`)보다 크긴 하지만, 최소 저장 기간 30일을 못 채우고 지우면 조기 삭제 수수료가 붙는다.
- **1MB 객체를 Glacier Deep Archive로 보내면** — 전환 요청은 `$0.060 / 1,000객체` = `$0.00006/객체`, 월 절감액은 약 `$0.000022` 수준이라 약 3개월이면 회수된다. 작은 객체는 전환비 회수 기간이 길어지고, 여기에 Glacier 40KB 오버헤드까지 붙는다.

그래서 Lifecycle 규칙에는 `object_size_greater_than = 131072`(128KiB, 필터 값 미포함)처럼 최소 크기를 명시하는 것이 안전하다. 더 효과적인 방법은 **작은 객체를 큰 객체로 묶는 것**(로그 파일 합치기, 배치 단위 파일 쓰기)이다. 필터 값이 커질수록 전환 요청 요금의 비중도 함께 줄어든다.

> 참고: 객체 크기 필터의 `ObjectSizeGreaterThan`/`ObjectSizeLessThan`은 지정한 값을 **제외**한다. `131072`로 두면 정확히 128KiB인 객체는 전환되지 않는다.

### 4-2. 버전 관리 버킷 — `NoncurrentVersionTransition`과 `NoncurrentVersionExpiration`

버전 관리 버킷에서는 `Transition`과 `Expiration`이 **현재 버전에만** 적용된다. 이전 버전은 별도 규칙이 필요하다.

- `NoncurrentVersionTransition` — 객체가 비현재 버전이 된 뒤 `NoncurrentDays`가 지나면 지정한 클래스로 전환한다. 예: 30일 후 Standard-IA, 90일 후 Glacier Flexible Retrieval.
- `NoncurrentVersionExpiration` — `NoncurrentDays`가 지난 비현재 버전을 영구 삭제한다. `NewerNoncurrentVersions`(1~100)를 함께 지정하면 "더 최신인 비현재 버전이 N개 이상 존재하고, 일수도 넘었을 때"만 삭제한다. 이 값을 쓰려면 `Filter` 요소가 반드시 있어야 한다.
- `ExpiredObjectDeleteMarker` — 비현재 버전이 모두 사라진 뒤 남은 delete marker를 정리하려면 `Expiration`에 이 옵션을 둔다.
- 이전 버전을 전환할 때도 최소 저장 기간·128KB 최소 과금·40KB 오버헤드 규칙이 그대로 적용된다.

버전 관리 버킷에서 `Expiration`만 설정하면 delete marker만 늘고 과금은 줄지 않는다는 점을 꼭 기억하자. 오래된 비현재 버전을 지우는 규칙과 delete marker 정리 규칙을 한 쌍으로 둔다.

### 4-3. `AbortIncompleteMultipartUpload`는 필수 설정

멀티파트 업로드는 `InitiateMultipartUpload`로 시작해 `CompleteMultipartUpload`로 끝난다. 중간에 끊기면 업로드된 파트가 남고, 이 파트는 보이는 객체 목록에는 없지만 스토리지 요금은 계속 발생한다.

- `AbortIncompleteMultipartUpload`의 `DaysAfterInitiation`은 **업로드 시작 시점** 기준으로 지난 일수를 지정한다. 7일로 두면 7일 안에 완료되지 않은 업로드의 파트를 S3가 삭제한다.
- 기존 업로드와 새 업로드에 모두 적용되고, `CompleteMultipartUpload`가 끝난 객체에는 아무 영향이 없다.
- 미완료 파트를 정리할 때는 S3 Lifecycle 조기 삭제 수수료도 붙지 않는다.
- 남아 있는 업로드는 `aws s3api list-multipart-uploads`로 확인할 수 있고, S3 Storage Lens의 무료 지표 `Incomplete multipart upload bytes`·`Incomplete multipart upload storage bytes greater than 7 days old`로 규모를 볼 수 있다.

### 4-4. Lifecycle은 비동기다 — "48시간"은 공식 보장이 아니다

Lifecycle을 설계할 때 가장 자주 오해하는 부분이 적용 시점이다. 공식 문서의 설명을 정리하면 다음과 같다.

- Lifecycle 규칙은 **하루 한 번** 평가되고, 전환·만료 날짜는 다음 날 00:00 UTC로 반올림된다.
- 전환과 만료는 **비동기 작업**이며, AWS 문서는 **완료 시간을 보장하지 않는다**고 명시한다. 객체가 만료 대상이 된 뒤 실제로 삭제되기까지 며칠, 때로는 몇 주가 걸릴 수 있다.
- 다만 **요금은 규칙 조건을 충족한 시점부터** 바뀐다. 만료 대상이 된 뒤 실제 삭제가 늦어져도 그 기간의 스토리지 요금은 부과되지 않고, 전환 대상이 된 뒤에는 목적지 클래스 요금이 적용된다. 이 규칙의 예외는 **Intelligent-Tiering으로의 전환**으로, 이 경우에는 객체가 실제로 전환된 뒤에 요금이 바뀐다.
- Glacier Flexible Retrieval·Deep Archive로의 전환은 규칙 조건을 충족한 시점부터 목적지 클래스 요금, 40KB 오버헤드, 최소 저장 기간 타이머가 함께 시작된다.
- 흔히 "Lifecycle 전환은 48시간이면 된다"고 알려져 있지만, 이는 공식 보장이 아니라 경험칙이다. 규제·계약상 정해진 마감일 삭제에는 Lifecycle만 의존하지 말고, S3 Inventory의 `Lifecycle Expiration Date` 필드로 대상 객체를 확인해 별도로 지우는 절차를 둔다.
- 규칙을 수정·비활성화·삭제하면 아직 처리되지 않은 예약 작업은 취소된다. 바꾸기 전에 `ListObjectsV2`·`ListObjectVersions`·`ListMultipartUploads`나 S3 Inventory로 실제 전환·만료 상태를 확인하는 것이 좋다.

## 5. 실전 Terraform 예시

### 5-1. Lifecycle 설정 — 로그 버킷(예측 가능한 패턴)

`aws_s3_bucket_lifecycle_configuration`은 버킷당 하나만 정의할 수 있다. 아래 예시는 `logs/` prefix에 대해 30일 Standard-IA → 90일 Glacier IR → 365일 Deep Archive → 730일 만료, 미완료 멀티파트 정리, 버전 관리 버킷의 이전 버전 정리를 한 번에 정의한다.

```hcl
variable "aws_region" {
  default = "ap-northeast-2"
}

resource "aws_s3_bucket_versioning" "logs" {
  bucket = aws_s3_bucket.logs.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "logs" {
  bucket = aws_s3_bucket.logs.id

  # 1) 현재 버전: 30일 Standard-IA → 90일 Glacier IR → 365일 Deep Archive → 730일 만료
  rule {
    id     = "logs-current-version"
    status = "Enabled"

    filter {
      and {
        prefix                   = "logs/"
        object_size_greater_than = 131072 # 128KiB 이하 객체는 전환하지 않음
      }
    }

    transition {
      days          = 30
      storage_class = "STANDARD_IA"
    }

    transition {
      days          = 90
      storage_class = "GLACIER_IR"
    }

    transition {
      days          = 365
      storage_class = "DEEP_ARCHIVE"
    }

    expiration {
      days = 730
    }
  }

  # 2) 미완료 멀티파트 업로드 정리 (필터 전체 버킷)
  rule {
    id     = "abort-incomplete-mpu"
    status = "Enabled"

    filter {
      prefix = ""
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  # 3) 버전 관리 버킷: 이전 버전 전환 + 영구 삭제
  rule {
    id     = "logs-noncurrent-versions"
    status = "Enabled"

    filter {
      and {
        prefix                   = "logs/"
        object_size_greater_than = 131072
      }
    }

    noncurrent_version_transition {
      noncurrent_days = 30
      storage_class   = "STANDARD_IA"
    }

    noncurrent_version_expiration {
      noncurrent_days           = 90
      newer_noncurrent_versions = 5
    }
  }

  depends_on = [aws_s3_bucket_versioning.logs]
}
```

일수 간격이 최소 저장 기간을 만족하는지 확인해야 한다. 위 예시는 Standard-IA에 60일(30일 → 90일, 최소 30일 이상), Glacier Instant Retrieval에 275일(90일 → 365일, 최소 90일 이상), Deep Archive에 365일(365일 → 730일, 최소 180일 이상) 머문다.

### 5-2. Intelligent-Tiering 설정 — 데이터 레이크 버킷(예측 불가 패턴)

Lifecycle로 객체를 Intelligent-Tiering에 넣고, `aws_s3_bucket_intelligent_tiering_configuration`으로 선택형 Archive Access 티어를 켠다. `tiering` 블록의 `days`는 Archive Access가 최소 90일, Deep Archive Access가 최소 180일이며 최대 730일이다.

```hcl
resource "aws_s3_bucket_lifecycle_configuration" "lake" {
  bucket = aws_s3_bucket.lake.id

  rule {
    id     = "lake-to-intelligent-tiering"
    status = "Enabled"

    filter {
      prefix = ""
    }

    transition {
      days          = 0 # 자정 UTC 다음 시점부터 Intelligent-Tiering으로 전환
      storage_class = "INTELLIGENT_TIERING"
    }
  }
}

resource "aws_s3_bucket_intelligent_tiering_configuration" "lake" {
  bucket = aws_s3_bucket.lake.id
  name   = "LakeArchiveTiers"
  status = "Enabled"

  filter {
    prefix = "raw/"
  }

  tiering {
    access_tier = "ARCHIVE_ACCESS"
    days        = 180 # 90일로 두면 Archive Instant Access를 건너뛴다
  }

  tiering {
    access_tier = "DEEP_ARCHIVE_ACCESS"
    days        = 365 # 최소 180일, 최대 730일
  }
}
```

신규 객체를 처음부터 Intelligent-Tiering으로 저장하고 싶다면 버킷의 기본 스토리지 클래스를 `INTELLIGENT_TIERING`으로 바꾸면 된다. 현재는 콘솔·API·CLI(`aws s3api put-bucket-default-storage-class`)로 설정하며, 바꾼 뒤 새로 쓰는 객체에만 적용되고 이미 있는 객체는 Lifecycle로 옮겨야 한다.

```bash
aws s3api put-bucket-default-storage-class \
  --bucket my-lake-bucket \
  --default-storage-class-configuration DefaultStorageClass=INTELLIGENT_TIERING
```

### 5-3. 설정 확인 명령 (CLI · CloudWatch)

배포 후에는 설정이 의도대로 붙었는지 바로 확인한다.

```bash
# 1) Lifecycle 구성 확인 (규칙 · 필터 · 전환 · 만료 · 미완료 MPU · 비현재 버전)
aws s3api get-bucket-lifecycle-configuration \
  --bucket my-logs-bucket \
  --query "Rules[].{ID:ID,Status:Status,Filter:Filter,Transitions:Transitions,Expiration:Expiration,Abort:AbortIncompleteMultipartUpload,NoncurrentExpiration:NoncurrentVersionExpiration,NoncurrentTransition:NoncurrentVersionTransition}" \
  --output json

# 2) Intelligent-Tiering 구성 확인
aws s3api list-bucket-intelligent-tiering-configurations \
  --bucket my-lake-bucket \
  --output table

aws s3api get-bucket-intelligent-tiering-configuration \
  --bucket my-lake-bucket \
  --id LakeArchiveTiers \
  --output json

# 3) 아직 남아 있는 미완료 멀티파트 업로드 (Abort 규칙이 동작했는지)
aws s3api list-multipart-uploads \
  --bucket my-logs-bucket \
  --query "Uploads[].{Key:Key,Initiated:Initiated,Class:StorageClass}" \
  --output table

# 4) 버킷 버전 관리 상태
aws s3api get-bucket-versioning --bucket my-logs-bucket

# 5) 버킷 기본 스토리지 클래스
aws s3api get-bucket-default-storage-class --bucket my-lake-bucket
```

CloudWatch의 일일 스토리지 지표(`AWS/S3` 네임스페이스)는 모든 고객에게 추가 비용 없이 제공된다. `BucketSizeBytes`는 `StorageType` 차원으로 스토리지 클래스별 용량을 볼 수 있고(`StandardStorage`, `StandardIAStorage`, `GlacierInstantRetrievalStorage`, `GlacierStorage`, `DeepArchiveStorage`, `IntelligentTieringFAStorage`, `IntelligentTieringIAStorage`, `IntelligentTieringAIAStorage`, `IntelligentTieringAAStorage`, `IntelligentTieringDAAStorage` 등), `NumberOfObjects`(`AllStorageTypes`)와 함께 확인하면 전환 추이를 볼 수 있다.

```bash
aws cloudwatch get-metric-statistics \
  --namespace AWS/S3 \
  --metric-name BucketSizeBytes \
  --dimensions Name=BucketName,Value=my-logs-bucket Name=StorageType,Value=StandardIAStorage \
  --start-time 2026-12-01T00:00:00Z \
  --end-time 2026-12-27T00:00:00Z \
  --period 86400 \
  --statistics Average \
  --query "sort_by(Datapoints,&Timestamp)[].{Time:Timestamp,Bytes:Average}" \
  --output table
```

CloudWatch 일일 지표는 버킷 단위이고 스토리지 클래스별로 나뉘지만, 어느 prefix가 문제인지까지는 보여주지 않는다. 이때 S3 Storage Lens를 쓴다. 무료 지표는 14일 보관되고 모든 대시보드에 포함되며, 아래 비용 최적화 지표를 무료로 볼 수 있다.

- `StorageBytes` · `ObjectCount` — 전체 용량·객체 수(미완료 MPU·메타데이터·delete marker 포함)
- `CurrentVersionStorageBytes` · `NonCurrentVersionStorageBytes` — 현재·비현재 버전 비중
- `DeleteMarkerStorageBytes` — delete marker 비중
- `IncompleteMultipartUploadStorageBytes` · `IncompleteMPUStorageBytesOlderThan7Days` — 미완료 멀티파트 규모
- `Free` 지표는 14일 보관, 고급 지표(예: `TransitionLifecycleRuleCount`, `AbortIncompleteMPULifecycleRuleCount`, Intelligent-Tiering access tier별 분해)는 15개월 보관이며 서울 리전에서 `$0.20/100만 객체·월`(첫 25B 객체 구간)이다.

S3 Storage Lens 콘솔의 기본 대시보드에는 7일 이상 된 미완료 멀티파트 업로드를 정리하는 Lifecycle 규칙이 없는 버킷을 찾아주는 추천 항목도 있다.

## 6. 운영 체크리스트 & 흔한 실수

### 6-1. 흔한 실수와 대응

| 흔한 실수 | 무슨 일이 생기나 | 대응 |
| --- | --- | --- |
| 버킷을 만든 뒤 Lifecycle을 전혀 걸지 않음 | 모든 객체가 S3 Standard로 영원히 남음 | 예측 가능한 prefix는 Lifecycle, 불규칙한 데이터는 Intelligent-Tiering을 기본으로 |
| 128KB 미만 객체를 일괄 IA로 전환 | 최소 과금 128KB로 16KB 객체가 약 4.4배 비싸지고 전환 요청 요금까지 붙음 | `object_size_greater_than = 131072` 필터, 작은 객체는 합치기 |
| 최소 저장 기간 전 삭제·전환 | Standard-IA/One Zone-IA 30일, Glacier IR/FR 90일, Deep Archive 180일의 잔여 기간이 조기 삭제 수수료로 청구 | 전환 간격 ≥ 최소 저장 기간, 만료 일수도 최소 기간 이후로 |
| 버전 관리 버킷에서 `Expiration`만 설정 | delete marker만 생기고 비현재 버전이 계속 과금, 객체 수는 증가 | `NoncurrentVersionExpiration`(+ `NoncurrentVersionTransition`)을 함께 설정 |
| `AbortIncompleteMultipartUpload` 누락 | 실패한 업로드 파트가 보이지 않는 채로 스토리지 요금 발생 | `DaysAfterInitiation = 7` 규칙을 모든 버킷에 기본 적용 |
| Lifecycle이 며칠 안에 끝나길 기대 | 공식 문서는 완료 시간을 보장하지 않음. 하루 1회 평가 + 비동기 처리 | Storage Lens·Event Notification·S3 Inventory로 추적. 요금은 조건 충족 시 반영(IT 전환만 예외) |
| 작은 객체를 Glacier FR·DA로 대량 전환 | 객체당 40KB 메타데이터 오버헤드 + 전환 요청 $0.03258~$0.06/1,000 | 1MB 이상 객체 위주로 전환, 작은 객체는 합친 뒤 아카이브 |
| Intelligent-Tiering 모니터링 요금을 계산하지 않음 | 객체 수 × `$0.0025/1,000`이 고정비로 추가 | 128KB 이상 객체 수가 많은지 확인. 총용량은 작고 객체만 많으면 Lifecycle이 유리 |
| Intelligent-Tiering이 128KB 미만 객체도 내려줄 것이라 기대 | 128KB 미만은 자동 계층 이동·모니터링 제외, Frequent Access 요금 고정 | 소형 객체가 많은 데이터는 IT 대상에서 빼거나 합치기 |
| Intelligent-Tiering의 Archive 티어를 90일로 설정 | Archive Instant Access를 건너뛰고 더 느린 Archive Access로 바로 감 | Archive Instant Access를 쓰려면 Archive Access 일수를 90일보다 길게 |
| Glacier IR·Standard-IA 검색 요금을 무시 | 검색 $0.01~$0.03/GB가 자주 읽는 데이터에서 스토리지 절감을 상쇄 | 자주 읽히는 데이터는 Standard·Intelligent-Tiering Frequent/AIA에 둠 |
| One Zone-IA를 복구 불가 데이터에 사용 | 단일 AZ 손실 시 데이터 손실, 가용성 99.5% | 다시 만들 수 있는 데이터·복제본에만 사용 |
| 규제 마감 삭제를 Lifecycle에만 의존 | 비동기 처리로 마감 후에도 객체가 남을 수 있음 | S3 Inventory의 `Lifecycle Expiration Date`로 확인하고 필요 시 별도 삭제 |
| Lifecycle 규칙 수정 전 실제 상태를 확인하지 않음 | 예약된 전환이 취소되거나 의도와 어긋남 | 수정·비활성화 전 `ListObjectsV2`·`ListObjectVersions`·`ListMultipartUploads`·Inventory로 확인 |

### 6-2. 비용 검증은 CUR에서 사용량 유형으로

Cost and Usage Report(CUR)의 `lineItem/UsageType`을 보면 어디서 요금이 나오는지 직접 확인할 수 있다. 서울 리전 기준으로 `APN2-TimedStorage-ByteHrs`(Standard), `APN2-TimedStorage-SIA-ByteHrs`, `APN2-TimedStorage-GIR-ByteHrs`, `APN2-TimedStorage-GlacierByteHrs`, `APN2-TimedStorage-GDA-ByteHrs`, `APN2-TimedStorage-INT-FA/IA/AIA/AA/DAA-ByteHrs`, `APN2-Monitoring-Automation-INT`, `APN2-EarlyDelete-*`, `APN2-Requests-Tier4`(Lifecycle 전환 요청) 같은 항목의 추이를 비교하면 Lifecycle·Intelligent-Tiering 적용 전후의 변화가 바로 보인다.

## 7. 적용 체크리스트

1. S3 Storage Lens 무료 지표로 스토리지 클래스별 바이트, 객체 수, 비현재 버전 바이트, 미완료 멀티파트 바이트, delete marker 바이트를 먼저 확인한다.
2. 데이터를 "수명 주기가 정해진 것(로그·백업)"과 "접근 패턴을 모르는 것(데이터 레이크·업로드)"으로 나눈다.
3. 전체 객체 크기 분포와 128KB 미만 객체 비중을 확인한다. Lifecycle 규칙에는 `object_size_greater_than = 131072` 필터를 명시한다.
4. Lifecycle 규칙에 현재 버전 전환·만료, `NoncurrentVersionTransition`·`NoncurrentVersionExpiration`, `AbortIncompleteMultipartUpload`를 함께 넣는다.
5. 전환 간격이 클래스별 최소 저장 기간(30/90/180일)을 만족하는지 검산한다.
6. 예측 불가 데이터는 Intelligent-Tiering으로 보내고, 비동기 접근이 가능할 때만 선택형 Archive Access(≥90일)·Deep Archive Access(≥180일)를 활성화한다.
7. 필요하면 버킷 기본 스토리지 클래스를 `INTELLIGENT_TIERING`으로 설정한다(`put-bucket-default-storage-class`).
8. Terraform `plan`에서 규칙 수와 필터를 확인한 뒤 `apply`하고, `get-bucket-lifecycle-configuration` · `get-bucket-intelligent-tiering-configuration`으로 확인한다.
9. 적용 며칠 뒤 Storage Lens와 CloudWatch `BucketSizeBytes`(StorageType별)로 전환 추이를, CUR의 `UsageType`으로 실제 요금 항목을 확인한다.
10. Lifecycle 규칙을 수정·비활성화·삭제하기 전에 LIST API·S3 Inventory로 이미 전환·만료된 범위를 확인한다.
11. 규제·계약 마감 삭제는 S3 Inventory의 `Lifecycle Expiration Date`로 별도 확인한다.

## 정리

- S3 요금이 커지는 주범은 무기한 Standard 보관, 미완료 멀티파트 업로드, 오래된 버전 누적, 128KB 미만 소형 객체 오전환이다.
- 서울 리전 기준 스토리지 단가는 Standard `$0.025`, Intelligent-Tiering Infrequent `$0.0138`, Archive Instant `$0.005`, Glacier Instant Retrieval `$0.005`, Glacier Flexible Retrieval `$0.0045`, Glacier Deep Archive `$0.002`(GB·월, 첫 50TB 구간)이다. Intelligent-Tiering은 128KB 이상 객체에 대해 `$0.0025/1,000객체·월` 모니터링 요금이 붙는다.
- **접근 패턴을 예측할 수 있으면 Lifecycle, 예측하기 어렵거나 들쭉날쭉하면 Intelligent-Tiering**이다. Lifecycle은 전환 시점을 직접 잡을 수 있지만 전환 요청 요금과 최소 저장 기간·128KB 함정을 계산해야 한다.
- Lifecycle 규칙에는 `AbortIncompleteMultipartUpload`와 버전 관리 버킷의 `NoncurrentVersionTransition`·`NoncurrentVersionExpiration`을 반드시 함께 넣는다.
- Lifecycle은 비동기이고 완료 시간이 보장되지 않는다("48시간"은 공식 보장이 아님). 다만 요금은 규칙 조건 충족 시점부터 바뀌고(Intelligent-Tiering 전환만 예외), Storage Lens·CloudWatch `BucketSizeBytes`·CUR로 추이를 확인한다.

## 참고

- Amazon S3 요금: https://aws.amazon.com/s3/pricing/
- AWS Price List API, AmazonS3 (ap-northeast-2): https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/ap-northeast-2/index.json
- AWS Price List API, AmazonS3GlacierDeepArchive (ap-northeast-2): https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3GlacierDeepArchive/current/ap-northeast-2/index.json
- Amazon S3 문서, Understanding and managing Amazon S3 storage classes: https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-class-intro.html
- Amazon S3 문서, How S3 Intelligent-Tiering works: https://docs.aws.amazon.com/AmazonS3/latest/userguide/intelligent-tiering-overview.html
- Amazon S3 문서, Using S3 Intelligent-Tiering: https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-intelligent-tiering.html
- Amazon S3 문서, Managing the lifecycle of objects: https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html
- Amazon S3 문서, Transitioning objects using Amazon S3 Lifecycle: https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-transition-general-considerations.html
- Amazon S3 문서, Expiring objects: https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-expire-general-considerations.html
- Amazon S3 문서, Lifecycle configuration elements: https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-configuration-elements.html
- Amazon S3 문서, Setting an S3 Lifecycle configuration on a bucket: https://docs.aws.amazon.com/AmazonS3/latest/userguide/how-to-set-lifecycle-configuration-intro.html
- Amazon S3 문서, Examples of S3 Lifecycle configurations: https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-configuration-examples.html
- Amazon S3 문서, Configuring a bucket lifecycle configuration to delete incomplete multipart uploads: https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html
- Amazon S3 문서, Troubleshooting Amazon S3 Lifecycle issues: https://docs.aws.amazon.com/AmazonS3/latest/userguide/troubleshoot-lifecycle.html
- Amazon S3 문서, Understanding S3 Glacier storage classes for long-term data storage: https://docs.aws.amazon.com/AmazonS3/latest/userguide/glacier-storage-classes.html
- Amazon S3 문서, Setting the default storage class for a bucket: https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucket-default-storage-class.html
- Amazon S3 문서, Monitoring your storage activity and usage with Amazon S3 Storage Lens: https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage_lens.html
- Amazon S3 문서, Amazon S3 Storage Lens metrics glossary: https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage_lens_metrics_glossary.html
- Amazon S3 문서, Monitoring metrics with Amazon CloudWatch: https://docs.aws.amazon.com/AmazonS3/latest/userguide/cloudwatch-monitoring.html
- Amazon S3 문서, Metrics and dimensions: https://docs.aws.amazon.com/AmazonS3/latest/userguide/metrics-dimensions.html
- Amazon S3 API Reference, PutBucketIntelligentTieringConfiguration: https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutBucketIntelligentTieringConfiguration.html
- Amazon S3 API Reference, Tiering: https://docs.aws.amazon.com/AmazonS3/latest/API/API_Tiering.html
- Amazon S3 문서,  Understanding your AWS billing and usage reports for Amazon S3: https://docs.aws.amazon.com/AmazonS3/latest/userguide/aws-usage-report-understand.html
- AWS re:Post, Why isn't the lifecycle rule on my Amazon S3 bucket working even though I applied it more than one day ago?: https://repost.aws/knowledge-center/s3-lifecycle-rule-delay
- Terraform Registry, aws_s3_bucket_lifecycle_configuration: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/s3_bucket_lifecycle_configuration
- Terraform Registry, aws_s3_bucket_intelligent_tiering_configuration: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/s3_bucket_intelligent_tiering_configuration
