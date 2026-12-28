---
layout: post
title: "Amazon CloudWatch Logs 비용 최적화와 실무 운영 가이드 — Log Class·보존 기간·Logs Insights·Metric Filter 설계"
date: 2026-12-28 09:00:00 +0900
categories: [AWS, Observability, FinOps]
tags: [AWS, CloudWatch, CloudWatch Logs, Logs Insights, Metric Filter, Log Class, Essentials, Infrequent Access, Intelligent Tiering, Terraform, FinOps]
description: "CloudWatch Logs 비용이 조용히 불어나는 네 가지 원인부터 서울 리전(ap-northeast-2) 최신 요금과 Standard·Essentials(구 Infrequent Access) 로그 클래스 비교, Log Retention과 계정 수준 정책·Intelligent Tiering 저장 티어, Logs Insights 실전 쿼리 5개, Metric Filter·Alarm·SNS 설계, Subscription Filter·Export Task 기반 S3 장기 보관, Terraform과 CLI 예시, 운영 체크리스트까지 공식 AWS 문서와 2026-12-17 발행 Price List API 기준으로 정리합니다."
---

## 들어가며

Amazon CloudWatch Logs는 로그를 별도 서버 없이 모아 주고, 저장하고, 검색하고, 알림까지 만들 수 있다. 애플리케이션 로그를 켜는 데 드는 노력은 거의 없다. 문제는 **그 편리함이 기본값으로 무한 보존과 전체 로그 수집을 함께 켠다는 점**이다.

로그를 켠 지 몇 달이 지나면 청구서에 조용히 나타난다. 수집 요금이 대부분을 차지하고, 보존 정책을 걸지 않은 로그 그룹은 데이터를 계속 쌓아 저장 요금을 키운다. 여기에 대시보드가 새로고침할 때마다 Logs Insights 쿼리가 스캔하는 데이터까지 요금이 된다. 반대로 실시간 알림이 필요 없는 로그까지 Standard 클래스로 받으면 GB당 단가를 두 배로 내는 셈이다.

이 글은 **2026-12-17에 발행된 AWS Price List API의 서울 리전(`ap-northeast-2`) 공개 요금**과 2026년 12월 현재 공식 CloudWatch Logs 문서에서 확인한 내용만으로, 비용 구조를 정리하고 로그 클래스·보존 기간·쿼리·지표·아카이빙을 설계하는 기준을 다룬다. 비교 표 → 동작 흐름 → 실무 설계 4축 → Terraform·CLI → 체크리스트 순서로 따라가면 된다.

> 2026년 12월 기준으로 **Infrequent Access 로그 클래스가 Essentials로 이름이 바뀌었다.** 기능과 요금은 그대로이고, API는 `INFREQUENT_ACCESS`와 `ESSENTIALS`를 모두 받는다. 2026년 12월부터 `DescribeLogGroups` 같은 조회 API 응답은 `ESSENTIALS`로 표기한다. 이 글에서는 현행 이름인 Essentials를 쓰고, 괄호에 구 이름을 함께 적는다.

## 1. 왜 CloudWatch Logs 비용이 조용히 불어나는가

CloudWatch Logs 요금은 크게 네 축이다.

```
월 비용 ≈ 수집량(GB) × 클래스 단가
       + 저장량(GB·월) × 저장 티어 단가
       + Logs Insights 스캔량(GB) × 단가
       + Custom Metric·Alarm 수 × 단가
```

이 구조에서 요금이 커지는 전형적인 패턴은 네 가지다.

- **무기한 보존(기본값) 방치** — 로그 그룹을 만들고 아무것도 하지 않으면 보존 기간은 `Never expire`다. 로그는 계속 쌓이고 저장 요금은 매달 늘어난다. 저장은 압축된 바이트 기준이라 수집량보다 훨씬 작게 시작하지만, 줄지 않고 누적된다는 점이 문제다. 예를 들어 월 100GB를 수집하고 압축률이 0.15라면 한 달 저장량은 약 15GB다. 30일 보존이면 저장 요금은 월 `$0.47` 수준이지만, 보존 정책이 없으면 3년 뒤 540GB가 되어 월 `$16.96`가 넘는다. 수집 요금(`100GB × $0.76 = $76`)보다 작다고 무시할 수준이지만, 로그가 쌓일수록 계속 커지고 보존 정책 한 번 없으면 영원히 남는다.
- **과도한 DEBUG·INFO 로그 수집** — CloudWatch Logs 요금의 대부분은 수집(Ingestion)이다. 서울 리전 Standard 수집 단가는 GB당 `$0.76`이다. 요청마다 본문을 통째로 찍거나, 프로덕션에서 DEBUG를 켜거나, 여러 에이전트가 같은 로그를 중복 전송하면 그대로 GB가 된다. 수집량을 줄이는 것이 보존 기간을 줄이는 것보다 훨씬 큰 절감을 만든다.
- **Logs Insights 스캔 범위 무제한** — Logs Insights는 스캔한 로그 데이터 GB당 `$0.0076`이다. 한 번의 쿼리로 100GB를 읽으면 `$0.76`이고, 5GB를 읽는 위젯이 하루 12번 새로고침되면 한 달에 1,800GB를 스캔해 약 `$13.68`이 추가된다. 시간 범위를 넓히거나 로그 그룹 여러 개를 한꺼번에 고르면 스캔량이 그만큼 커진다.
- **Standard와 Essentials 미분리** — Standard 수집은 GB당 `$0.76`, Essentials(구 Infrequent Access)는 `$0.38`이다. 수집 단가만 딱 절반이다. 그런데 로그 그룹은 만들 때 클래스를 정하면 **나중에 바꿀 수 없다.** 처음에 Standard로 만든 로그 그룹은 실시간 알림에 쓰지 않아도 계속 Standard 단가로 수집한다.

여기에 부가 기능 요금도 붙는다. Live Tail은 분당 `$0.01`, 데이터 보호(민감정보 마스킹) 스캔은 GB당 `$0.12`, Custom Metric은 지표당 월 `$0.30`, 표준 알람은 알람당 월 `$0.10`이다. 모두 수집·저장 요금 위에 얹히는 값이라, 먼저 수집량과 클래스를 손보고 그다음에 부가 기능을 다듬는 순서가 효율적이다.

## 2. 전체 동작 흐름 (9단계)

아래 다이어그램은 **수집 → 로그 클래스 분리 → 보존·저장 티어 → 알림 → 분석 → S3 장기 보관**까지의 9단계 흐름을 한 장에 정리한 것이다.

![Amazon CloudWatch Logs 비용 최적화 및 관측성 아키텍처](/assets/images/2026-12-28-aws-cloudwatch-logs-insights-cost-monitoring/cloudwatch-logs-architecture.png)

다이어그램의 번호 ①~⑨는 아래 목록과 1:1로 대응한다.

1. **① 로그 수집** — Amazon EKS의 컨테이너 로그는 Fluent Bit·OpenTelemetry Collector로, AWS Lambda 로그는 서비스가 자동으로 `/aws/lambda/<함수명>` 로그 그룹에 전달한다. 이 단계에서 발생하는 GB가 수집 요금의 기준이 된다. Standard는 `$0.76/GB`, Essentials는 `$0.38/GB`다.
2. **② 로그 클래스 분리** — 실시간 모니터링·알림이 필요한 로그는 **Standard**, 사후 분석과 저장이 중심인 로그는 **Essentials(구 Infrequent Access)** 로 나눈다. Standard는 Metric Filter·Subscription Filter·Live Tail·Anomaly Detection·Embedded Metric Format(EMF)을 지원한다. Essentials는 Logs Insights 대부분의 명령과 S3 내보내기, 암호화, 교차 계정 기능은 지원하지만 Metric Filter·Subscription Filter·Live Tail·`GetLogEvents`/`FilterLogEvents`·EMF·함수/컨테이너 Insights 로그 수집은 지원하지 않는다. 클래스는 로그 그룹을 만든 뒤 바꿀 수 없다.
3. **③ Log Retention(보존 기간)** — 기본값 `Never expire`를 없애고 모든 로그 그룹에 `retention_in_days`를 명시한다. 30·90·180·365일 등이 흔한 기준이다. 계정 수준 보존 정책(`RETENTION_POLICY`)으로 전체 기본값을 잡고, 예외만 개별 로그 그룹·접두사 정책으로 둘 수 있다. 계정 정책은 최소 30일, 리전당 최대 20개, 생성 24시간 후 적용되며, 겹치면 가장 긴 보존 기간이 이긴다.
4. **④ Intelligent Tiering(저장 티어)** — 2026년 7월에 추가된 저장 요금 최적화 기능이다. 계정·리전 단위로 켜면 로그 데이터가 접근 패턴에 따라 **Standard(`$0.0314/GB·월`) → Infrequent Access(`$0.01884/GB·월`, 30일 연속 무접근) → Archive Instant Access(`$0.00628/GB·월`, 90일 연속 무접근)** 로 자동 이동한다. 활성화와 이동에는 추가 요금이 없고, 데이터를 읽으면 30일 동안 Standard로 복귀한다. **로그 클래스(수집 단가)와 저장 티어는 별개 개념**이라 Essentials 로그 그룹에도 똑같이 적용된다.
5. **⑤ Metric Filter → Custom Metric** — Standard 로그 그룹에 JSON 필터 패턴 `{ $.statusCode >= 500 }`을 걸면, 일치하는 이벤트마다 `Api5xxCount` 지표 값 1이 발행된다. `default_value = 0`을 두면 일치 이벤트가 없는 기간에도 0이 발행되어 알람이 끊기지 않는다. Custom Metric은 첫 10,000개까지 지표당 월 `$0.30`이다.
6. **⑥ Alarm + SNS** — `Api5xxCount`가 60초 기간 두 번 연속 임계치를 넘으면 알람이 울리도록 표준 알람(알람당 월 `$0.10`)을 건다. 알람 액션은 SNS 토픽으로 보내 이메일·Slack(AWS Chatbot)·Lambda로 연결한다. `treat_missing_data = notBreaching`으로 데이터가 없는 구간을 정상으로 처리한다.
7. **⑦ Logs Insights 분석** — 수집된 로그를 시간 범위·로그 그룹 단위로 쿼리한다. 스캔한 GB당 `$0.0076`이다. 5xx 집계, p95/p99 지연시간, requestId 추적, 에러 메시지 TOP 10처럼 장애 조사에 필요한 질문을 SQL 비슷한 쿼리로 던진다. 쿼리 언어 대부분은 Essentials에서도 지원하지만 `pattern`·`diff`·`unmask`·`filterIndex`는 Standard 전용이다.
8. **⑧ Subscription Filter → Firehose → S3** — 실시간 스트리밍으로 로그를 내보내 장기 보관한다. 보통 3분 이내에 전달되고, Standard 로그 그룹당 최대 5개까지 만들 수 있다. CloudWatch가 gzip으로 압축해 보내므로 Firehose에서 Parquet으로 변환(`$0.046/GB`)해 S3에 적재하고, S3 Lifecycle로 Glacier 전환·만료를 건다. Essentials 로그 그룹은 Subscription Filter를 지원하지 않는다.
9. **⑨ Export Task** — 과거 로그를 기간 단위로 S3에 일괄 내보낸다. 내보낼 수 있게 되기까지 최대 12시간 걸리고, 계정·리전당 동시에 하나만 실행할 수 있으며 필터링은 안 된다. AWS 문서는 지속적인 아카이빙에는 Export Task를 쓰지 말고 Subscription Filter를 쓰라고 권장한다. Standard·Essentials 모두 Export to S3는 지원한다.

## 3. 서울 리전(ap-northeast-2) 요금·로그 클래스 비교

아래 수치는 AWS Price List API의 `AmazonCloudWatch` 서울 리전 오퍼(`publicationDate` 2026-12-17T17:17:58Z)와 공식 Log classes 문서를 대조해 정리했다. 세금·프리 티어·Savings Plans 등 할인은 반영하지 않은 공개 목록 요금이다.

### 3-1. 로그 클래스 비교 — Standard vs Essentials(구 Infrequent Access)

| 항목 | Standard | Essentials(구 Infrequent Access) |
| --- | --- | --- |
| 수집 요금(서울) | `$0.76 / GB` | `$0.38 / GB` (50% 저렴) |
| 저장 요금 | Intelligent Tiering 티어별 요금 동일 | 저장 티어 요금 동일 |
| Logs Insights 스캔 요금 | `$0.0076 / GB` | 동일 |
| Metric Filter | 지원 | 미지원 |
| Subscription Filter | 지원 | 미지원 |
| Live Tail | 지원 | 미지원 |
| Anomaly Detection | 지원 | 미지원 |
| GetLogEvents · FilterLogEvents (`aws logs tail` 포함) | 지원 | 미지원(Logs Insights로만 조회) |
| Embedded Metric Format(EMF) | 지원 | 미지원 |
| Container Insights · Lambda Insights 로그 수집 | 지원 | 미지원 |
| Field indexing(필드 인덱스) | 지원(무료, 기본 인덱스 포함) | 미지원 |
| Logs Insights 명령 | 전체 | 대부분 지원(`pattern`·`diff`·`unmask`·`filterIndex` 제외) |
| Export to Amazon S3 | 지원 | 지원 |
| Scheduled Queries · 교차 계정 기능 · KMS 암호화 · 민감정보 마스킹 | 지원 | 지원 |
| 로그 그룹 생성 후 클래스 변경 | 불가 | 불가 |

정리하면 **Standard와 Essentials의 과금 차이는 수집 단가뿐이다.** 저장과 Logs Insights 스캔 단가는 두 클래스가 같다. 그러니 "오래 보관할 로그니까 Essentials"라는 기준은 틀리고, "**실시간 알림·구독 필터·Live Tail·EMF가 필요 없는 대용량 로그**"가 Essentials 후보다.

### 3-2. 서울 리전 CloudWatch Logs·CloudWatch 요금 표

| 항목 | 사용량 유형(UsageType) | 서울 리전 단가 |
| --- | --- | --- |
| Standard 로그 수집 | `APN2-DataProcessing-Bytes` | `$0.76 / GB` |
| Essentials(구 IA) 로그 수집 | `APN2-DataProcessingIA-Bytes` | `$0.38 / GB` |
| 저장 — Standard 티어 | `APN2-TimedStorage-ByteHrs` | `$0.0314 / GB·월` |
| 저장 — Infrequent Access 티어(Intelligent Tiering, 30일 무접근) | `APN2-TimedStorage-IA-ByteHrs` | `$0.01884 / GB·월` |
| 저장 — Archive Instant Access 티어(Intelligent Tiering, 90일 무접근) | `APN2-TimedStorage-AIA-ByteHrs` | `$0.00628 / GB·월` |
| Logs Insights 쿼리 | `APN2-DataScanned-Bytes` | `$0.0076 / GB 스캔` |
| Live Tail | `APN2-Logs-LiveTail` | `$0.01 / 분` (월 1,800분 무료) |
| Custom Metric | `APN2-CW:MetricMonitorUsage` | `$0.30 / 지표·월`(첫 10,000개), 다음 240,000개 `$0.10`, 다음 750,000개 `$0.05`, 100만 초과 `$0.02` |
| 표준 알람 | `APN2-CW:AlarmMonitorUsage` | `$0.10 / 알람·월` |
| 고해상도 알람(10초·30초) | `APN2-CW:HighResAlarmMonitorUsage` | `$0.30 / 알람·월` |
| 복합(Composite) 알람 | `APN2-CW:CompositeAlarmMonitorUsage` | `$0.50 / 알람·월` |
| 로그 쿼리 알람 | `APN2-CW:LogAlarmMonitorUsage` | `$0.10 / 알람·월` + 쿼리 스캔 요금 |
| 데이터 보호(민감정보 감지·마스킹) | `APN2-DataProtection-Bytes` | `$0.12 / GB` |
| 교차 계정·리전 로그 중앙화 | `APN2-CentralizedBytes` | `$0.05 / GB` |
| Vended 로그 수집(Standard) | `APN2-VendedLog-Bytes` | `$0.76 / GB`(첫 10TB), 다음 20TB `$0.38`, 다음 20TB `$0.152`, 50TB 초과 `$0.076` |
| Vended 로그 S3·Firehose 전달 | `APN2-S3-Egress-Bytes` · `APN2-FH-Egress-Bytes` | `$0.38 / GB`(첫 10TB), 다음 20TB `$0.228`, 다음 20TB `$0.114`, 50TB 초과 `$0.076` |
| Firehose Parquet 변환 | `APN2-S3-Egress-InputBytes` | `$0.046 / GB` |

- **무료 티어** — 매달 로그 5GB(수집·보관·Logs Insights 스캔을 합산), Custom Metric 10개, 표준 알람 10개, Live Tail 1,800분, Contributor Insights 규칙 1개가 무료다. 로그 5GB는 수집·저장·스캔을 합쳐서 한도가 적용된다.
- **저장은 압축 바이트 기준**이다. CloudWatch Logs는 전형적으로 원본의 약 0.15 비율로 압축한다고 AWS 블로그가 설명한다. 실제 비율은 로그 형식에 따라 달라지므로 비용 계산은 CUR의 실제 저장 바이트로 검증하는 것이 좋다.
- **Fargate·EKS·Lambda 등이 남기는 Vended 로그**(VPC Flow Logs, CloudFront, WAF 등 AWS 서비스가 대신 만들어 주는 로그)는 수집·전달 요금이 따로 있고 구간별 할인이 있다. 애플리케이션이 직접 쓰는 Custom 로그와 구분해서 봐야 한다.

### 3-3. 100GB/월 기준 비용 감각

월 100GB를 수집한다고 가정하고 서울 리전 단가로 계산하면 다음과 같다.

| 구분 | 계산 | 월 비용 |
| --- | --- | --- |
| 수집 — Standard | 100 × `$0.76` | `$76.00` |
| 수집 — Essentials | 100 × `$0.38` | `$38.00` (절감 `$38.00`) |
| 저장 — 30일 보존, 압축률 0.15 | 15GB × `$0.0314` | `$0.47` |
| 저장 — 보존 정책 없이 3년 | 540GB × `$0.0314` | `$16.96` |
| Logs Insights — 100GB 1회 스캔 | 100 × `$0.0076` | `$0.76` |
| Metric Filter 1개 + 표준 알람 1개 | `$0.30` + `$0.10` | `$0.40` |

이 표가 말하는 바는 분명하다. **수집 요금이 압도적이고, 저장은 보존 정책이 없을 때만 문제가 된다.** 100GB를 Standard로 받으면 월 `$76`이지만 Essentials로 받으면 `$38`이다. 반면 30일 보존 저장은 `$0.47`이라 수집의 1%도 안 된다. Logs Insights는 한 번의 쿼리로는 작지만, 대시보드 새로고침과 넓은 시간 범위가 겹치면 월 `$13.68`처럼 커질 수 있다.

그래서 최적화 우선순위는 다음과 같다.

1. **수집량 자체를 줄인다** — 프로덕션 로그 레벨을 정리하고, 요청·응답 본문 같은 큰 필드를 빼고, 에이전트 중복 수집을 없앤다.
2. **Essentials로 보낼 수 있는 로그를 분리한다** — 실시간 알림·구독이 필요 없는 고용량 로그의 수집 단가를 절반으로 낮춘다.
3. **모든 로그 그룹에 보존 기간을 건다** — 무기한 보존을 없애고, 필요하면 계정 수준 정책으로 기본값을 잡는다.
4. **저장 티어를 자동화한다** — 긴 보존이 필요한 로그는 Intelligent Tiering으로 30일·90일 뒤 저장 단가를 낮춘다.
5. **쿼리·지표·아카이빙을 다듬는다** — 시간 범위와 로그 그룹을 좁히고, 필요한 알림만 만들고, 장기 보관은 S3로 넘긴다.

### 3-4. 로그 클래스 선택 기준과 전환 방법

**Standard를 골라야 하는 로그**

- 5xx 알람처럼 Metric Filter로 지표를 만들어야 하는 API·애플리케이션 로그
- Subscription Filter로 Firehose·Lambda·Kinesis에 실시간 전달해야 하는 로그
- Live Tail로 장애 중 로그를 실시간으로 따라가야 하는 로그
- EMF로 지표를 본문에서 뽑거나 Container Insights·Lambda Insights 로그를 받아야 하는 경우
- `aws logs tail`이나 `FilterLogEvents`·`GetLogEvents` API로 조회하는 운영 도구가 붙어 있는 로그
- 자주 쓰는 필드(requestId, traceId 등)에 필드 인덱스를 걸어야 하는 로그

**Essentials(구 Infrequent Access)가 맞는 로그**

- DEBUG·상세 액세스 로그처럼 양은 많고 평소에는 거의 읽지 않는 로그
- 장애 후 사후 분석·포렌식 조사 중심이라 Logs Insights로만 조회해도 되는 로그
- S3로 내보내 장기 보관할 목적이지만 CloudWatch에서도 가끔 조회하고 싶은 로그
- 알림·구독 필터·Live Tail이 필요 없고, `aws logs tail` 같은 도구를 쓰지 않는 로그

**전환할 때 주의할 점**

- 로그 그룹의 **클래스는 생성 후 변경할 수 없다.** 콘솔·API 모두 지원하지 않는다. Terraform에서 `log_group_class`를 바꾸면 리소스가 **교체(replace)** 될 수 있으니 `terraform plan`을 반드시 확인한다. 기존 로그를 살리려면 새 이름의 Essentials 로그 그룹을 만들고, 에이전트·애플리케이션의 출력 대상을 새 로그 그룹으로 바꾼 뒤, 기존 로그 그룹은 보존 기간을 짧게 두거나 S3로 내보낸 뒤 정리한다.
- Terraform AWS Provider 문서의 `log_group_class` 허용 값은 `STANDARD`, `INFREQUENT_ACCESS`, `DELIVERY`다. AWS API는 `ESSENTIALS`도 받지만, 공급자 버전에 따라 허용 값이 다를 수 있으므로 현재 문서에 적힌 `INFREQUENT_ACCESS`를 쓰고 주석으로 동의어임을 남기는 편이 안전하다.
- **Infrequent Access 로그 클래스와 Infrequent Access 저장 티어는 다르다.** 로그 클래스는 수집 단가와 기능, 저장 티어는 Intelligent Tiering이 자동으로 옮기는 저장 요금 구간이다.

## 4. 실무 운영 설계 4축

### 4-1. Log Retention(보존 기간) 일괄 설정과 누락 방지

로그 그룹을 만들 때 보존 기간을 지정하지 않으면 **로그는 만료되지 않는다.** 개별 로그 그룹에 보존 기간을 거는 방법과, 계정 전체에 기본값을 걸 방법을 함께 쓴다.

**개별 로그 그룹 보존 기간**

- `PutRetentionPolicy` 또는 Terraform `retention_in_days`로 설정한다.
- 개별 설정 가능한 값: `1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653`일. Terraform에서는 `0`이 "만료하지 않음"이다. CLI에서 만료하지 않게 하려면 `DeleteRetentionPolicy`를 쓴다.
- 보존 기간이 지나면 이벤트가 삭제 대상으로 표시되지만, 실제 삭제는 **최대 72시간**까지 걸릴 수 있다. 삭제 표시가 된 시점부터 저장 요금은 부과되지 않는다.
- `deletion_protection_enabled = true`를 걸어 두면 실수로 로그 그룹을 지우는 일을 막을 수 있다. 감사·규제 로그에는 켜 두는 것이 좋다.

**계정 수준 보존 정책**

- `PutAccountPolicy`의 `RETENTION_POLICY` 유형으로 계정·리전 단위 기본 보존 기간을 정한다. `selectionCriteria`에 `LogGroupNamePrefix`를 주면 특정 접두사 로그 그룹에만 적용되고, 생략하면 계정 전체에 적용된다.
- 정책 문서에는 `retentionInDays`와 `enforcementMode`를 넣는다. `RETROACTIVE`는 기존 로그 그룹에도 적용하고, `NEW_ONLY`는 앞으로 만들어지는 로그 그룹에만 적용한다.
- 계정 정책은 **최소 30일**부터 지정할 수 있고, 리전당 최대 20개까지 만들 수 있다. 겹치는 정책이 있으면 **가장 긴 보존 기간을 가진 정책**이 적용되고, `NEVER_EXPIRE`는 가장 긴 것으로 취급한다.
- **로그 그룹에 설정한 보존 기간보다 계정 정책이 우선한다.** 10년 보존 로그 그룹에 90일 계정 정책을 만들면 90일보다 오래된 데이터가 삭제된다. 만들기 전에 `--dry-run`으로 어떤 로그 그룹이 더 짧아지는지, 데이터가 많은 로그 그룹 20개는 무엇인지 미리 확인한다.
- 정책은 만든 뒤 **24시간 후에 적용**된다. 만드는 데는 `logs:PutAccountPolicy`와 `logs:PutRetentionPolicy` 권한이 모두 필요하다.

**누락 확인**

`DescribeLogGroups`에서 `retentionInDays`가 비어 있으면 만료하지 않는 로그 그룹이다. 아래 CLI로 목록을 뽑고, Terraform이나 일괄 스크립트로 보존 기간을 건다.

```bash
# 보존 기간이 없는(무기한) 로그 그룹 찾기
aws logs describe-log-groups \
  --query 'logGroups[?retentionInDays==null].[logGroupName,logGroupClass,storedBytes]' \
  --output table

# 찾은 로그 그룹에 90일 보존 기간 일괄 적용
for g in $(aws logs describe-log-groups \
  --query 'logGroups[?retentionInDays==null].logGroupName' --output text); do
  aws logs put-retention-policy --log-group-name "$g" --retention-in-days 90
done
```

신규 로그 그룹은 Terraform·CloudFormation 템플릿에 `retention_in_days`를 필수 인자로 두고, 코드 리뷰에서 빠졌는지 확인하는 것이 가장 확실하다.

### 4-2. Logs Insights 실전 쿼리 패턴 5개

Logs Insights는 로그 그룹과 시간 범위를 고른 뒤 쿼리를 보내는 방식이다. 아래 예시는 구조화(JSON) 로그에서 흔히 쓰는 필드 `statusCode`, `path`, `durationMs`, `requestId`, `level`, `errorCode`, `errorMessage`가 자동으로 발견된다고 가정한다. 텍스트 로그라면 `parse`로 필드를 먼저 꺼낸다.

**① 5xx 에러를 5분 단위로 집계**

```
fields @timestamp, statusCode, path
| filter statusCode >= 500
| stats count(*) as errors by bin(5m) as time
| sort time asc
```

5분 버킷으로 에러 추이를 보고, 장애 시점에 로그 그룹이나 시간 범위를 좁혀 다시 실행한다. `bin(300s)`는 초 단위 상한(60초) 때문에 60초로 잘리므로 `bin(5m)`처럼 분 단위를 쓴다.

**② 경로별 지연시간 p95 · p99**

```
fields @timestamp, path, durationMs
| filter ispresent(durationMs)
| stats pct(durationMs, 95) as p95,
        pct(durationMs, 99) as p99,
        count(*) as requests
  by path
| sort p99 desc
| limit 20
```

평균은 느린 꼬리를 감춘다. 사용자 영향은 p95·p99로 보는 것이 낫고, 경로별로 정렬해 어디가 병목인지 좁힌다.

**③ requestId로 요청 한 건 추적**

```
fields @timestamp, level, requestId, statusCode, durationMs, message
| filter requestId = "req-7f3c2a91"
| sort @timestamp asc
| limit 200
```

`requestId = "..."`처럼 등호(`=`)나 `IN`으로 필터하면 필드 인덱스가 자동으로 적용된다. 공식 문서 기준으로 표준(Standard) 로그 그룹은 `requestId` 같은 필드에 인덱스 정책을 만들 수 있고, 인덱스가 적용된 이벤트는 `=`·`IN` 필터에서 스캔을 줄인다. `like`나 정규식은 인덱스를 쓰지 못하니 정확한 값을 알면 `=`를 쓴다.

**④ 상위 에러 메시지 TOP 10**

```
fields @timestamp, level, errorCode, errorMessage
| filter level = "ERROR"
| stats count(*) as occurrences by errorCode, errorMessage
| sort occurrences desc
| limit 10
```

JSON이 아닌 한 줄 텍스트 로그라면 `parse`로 필드를 꺼내 같은 집계를 만든다.

```
parse @message "ERROR * *" as errorCode, errorMessage
| stats count(*) as occurrences by errorCode, errorMessage
| sort occurrences desc
| limit 10
```

**⑤ 로그 스트림별 발생량 — 비용 주범 찾기**

```
fields @logStream
| stats count(*) as events, sum(strlen(@message)) as bytes by @logStream
| sort bytes desc
| limit 20
```

어느 파드·로컬 스트림이 로그를 많이 만드는지 먼저 찾으면, 로그 레벨 조정이나 샘플링 대상이 바로 보인다.

**스캔 범위를 줄이는 팁**

- **시간 범위를 가장 좁게** 잡는다. "지난 1주"보다 "장애 시작 30분 전부터 2시간"이 훨씬 싸고 빠르다.
- **로그 그룹을 필요한 것만 고른다.** 한 쿼리에 `--log-group-names`로 최대 50개까지 넣을 수 있지만, 넣을수록 스캔량이 커진다. 계정 전체를 훑어야 할 때는 `filterIndex`(Standard 전용)나 접두사 선택을 쓴다.
- **`fields`에 필요한 필드만 넣고, `filter`를 먼저 둔다.** `parse`를 먼저 두면 모든 이벤트를 파싱한 뒤 거르게 되어 쿼리가 느려진다. 다만 **과금되는 스캔량 자체는 시간 범위·선택한 로그 그룹·인덱스 사용 여부가 결정**하고, 명령 순서는 처리 속도에 더 큰 영향을 준다.
- **실행 전에 스캔량을 예측한다.** Logs Insights QL의 `estimate` 명령은 선택한 로그 그룹과 시간 범위에서 쿼리가 스캔할 바이트를 실행 없이 돌려준다.
- **`limit`으로 결과를 제한하고, 뒤가 필요 없으면 `limit any`로 조기 종료**한다. 오래 걸리는 쿼리는 `aws logs stop-query`로 멈춘다. 이미 스캔한 데이터는 과금된다.
- **대시보드 위젯의 새로고침 주기를 늘린다.** 새로고침마다 쿼리가 새로 실행되고 스캔 요금이 붙는다. 콘솔 페이지를 닫기 전에는 실행 중인 쿼리를 취소한다.
- **필드 인덱스를 활용한다.** Standard 로그 그룹은 추가 비용 없이 필드 인덱스를 쓸 수 있고, 2026년 9월부터는 자주 필터링하는 필드를 자동으로 인덱싱한다(자동 인덱싱 필드는 20개 한도에 포함되지 않는다). 인덱스 정책은 정책을 만든 뒤 수집된 이벤트에만 적용되고, 30일 동안 유지된다.

### 4-3. Metric Filter + Alarm + SNS 조합

Metric Filter는 Standard 로그 그룹에만 붙일 수 있다. 로그 이벤트 일부를 CloudWatch 지표로 바꿔 알람을 울리는 가장 가벼운 방법이다.

```json
{
  "timestamp": "2026-12-28T09:00:00Z",
  "level": "ERROR",
  "service": "order-api",
  "statusCode": 503,
  "path": "/api/orders",
  "requestId": "req-7f3c2a91",
  "durationMs": 1842,
  "message": "upstream timeout"
}
```

위 같은 JSON 로그에서 5xx만 세는 필터 패턴은 아래와 같다.

```
{ $.statusCode >= 500 }
```

문자열 필드라면 `{ $.level = "ERROR" }`, 두 조건을 함께 걸려면 `{ ($.statusCode >= 500) && ($.level = "ERROR") }`처럼 쓴다. 패턴은 대소문자를 구분하고, JSON 숫자 필드에는 `>`·`<`·`>=`·`<=`·`=`·`!=` 비교 연산자를 쓸 수 있다. 필터는 만든 뒤 수집되는 이벤트부터만 동작하고 과거 이벤트를 소급하지 않는다.

**지표 변환 설계**

- 일치한 이벤트마다 값을 `1`로 두고 `Sum` 통계로 세는 방식이 가장 단순하다.
- `default_value = 0`을 두면 로그는 들어오지만 일치 이벤트가 없는 기간에도 0이 발행된다. 데이터가 띄엄띄엄 생겨 알람이 흔들리는 것을 막는다. 단, **차원(dimensions)을 지정하면 `default_value`를 쓸 수 없다.**
- 차원은 서비스·환경·경로처럼 카디널리티가 낮은 값만 쓴다. 요청마다 다른 값(requestId, 사용자 ID)을 차원으로 넣으면 지표 수가 폭발해 Custom Metric 요금이 커진다.
- Custom Metric은 첫 10,000개까지 지표당 월 `$0.30`, 표준 알람은 알람당 월 `$0.10`이다. 지표 하나와 알람 하나를 붙이면 월 `$0.40` 수준이니, 알림이 필요한 핵심 신호만 지표로 만든다.

**알람 임계치·평가 기간 팁**

- `period = 60`, `evaluation_periods = 2~3`으로 두고 두 번 연속 넘을 때만 울리게 한다. 한 번의 순간 스파이크로 알림이 오지 않게 막아 준다.
- `treat_missing_data = notBreaching`으로 두면 데이터가 없는 기간을 정상으로 처리한다. `default_value = 0`과 같이 쓰면 알람을 안정적으로 만들 수 있다.
- 임계치는 가능하면 고정 숫자보다 **평소 트래픽 기준선**으로 잡는다. 예를 들어 시간당 요청 수를 함께 보고 비율(`errors / requests`)로 알람을 만들거나, 최근 같은 요일·시간대의 5xx 건수를 기준으로 잡는다.
- 고해상도 알람(10초·30초, 월 `$0.30`)과 복합 알람(월 `$0.50`)은 필요할 때만 쓴다. 대부분의 애플리케이션 5xx 알람은 표준 60초 알람으로 충분하다.
- Metric Filter로 표현하기 어려운 조건(p99 지연시간, 여러 필드의 조합)은 **로그 쿼리 알람**을 쓸 수 있다. 알람당 월 `$0.10`에 쿼리가 스캔한 데이터 요금이 더해지므로, 스캔 범위를 좁게 잡아야 한다.
- 알림은 SNS 토픽 → 이메일·Slack(AWS Chatbot)·Lambda 순으로 연결한다. 이메일 구독은 구독 확인 링크를 눌러야 동작하고, 복구 알림을 받으려면 `ok_actions`에도 같은 토픽을 넣는다.

### 4-4. S3 장기 아카이빙 — Subscription Filter vs Export Task

CloudWatch Logs에 장기 보관이 필요하면 S3로 넘기는 것이 저렴하다. 방법은 세 가지로 나뉜다.

| 방식 | 전달 지연 | 대상 로그 클래스 | 필터 | 특징 |
| --- | --- | --- | --- | --- |
| **Subscription Filter → Firehose → S3** | 보통 3분 이내 | Standard만 | 필터 패턴 | 실시간 지속 전송. 로그 그룹당 최대 5개. gzip으로 압축 전달. at-least-once(중복 가능). 재시도 가능한 오류는 최대 24시간 재시도. Firehose에서 Parquet 변환 가능(`$0.046/GB`) |
| **Subscription Filter → Lambda · Kinesis** | 보통 3분 이내 | Standard만 | 필터 패턴 | 커스텀 처리나 스트림 분석용. Lambda는 `awslogs.data`에 base64로 받는다 |
| **Export Task (`CreateExportTask`)** | 최대 12시간 | Standard·Essentials | 없음(시간 범위) | 과거 로그 배치 내보내기. 계정·리전당 동시 실행 1개, 작업 타임아웃 24시간. 지속 아카이빙에는 AWS가 비권장 |

**한 줄 요약:** 실시간으로 계속 쌓이는 아카이브는 **Subscription Filter → Firehose → S3**, 과거의 특정 기간을 한 번 내보낼 때만 **Export Task**다.

운영 팁은 다음과 같다.

- Subscription Filter를 만든 로그 그룹은 Standard여야 한다. Essentials로 정한 로그 그룹에는 Subscription Filter를 붙일 수 없으므로, 장기 보관이 꼭 필요한 로그는 처음부터 Standard로 만들고 보존 기간은 짧게 두는 편이 낫다.
- CloudWatch Logs가 Firehose로 보내는 데이터는 이미 gzip 레벨 6으로 압축되어 있다. Firehose에서 다시 압축하지 말고, 필요하면 디컴프레션 기능을 켠 뒤 Parquet 변환을 붙인다.
- Vended 로그(VPC Flow Logs 등)를 S3·Firehose로 직접 보내는 경로에는 CloudWatch 쪽 전달 요금(`$0.38/GB`, 첫 10TB)이 붙는다. Custom 로그의 Subscription Filter와 요금 구조가 다르므로 CUR에서 사용량 유형(`APN2-S3-Egress-Bytes`, `APN2-FH-Egress-Bytes`)으로 확인한다.
- Firehose 자체의 전송·변환 요금과 S3 저장 요금은 별도다. S3에 쌓은 뒤에는 S3 Lifecycle로 Glacier 계층 전환·만료를 걸어야 장기 보관 비용이 줄어든다(2026-12-27 글의 S3 Lifecycle 설정 참고).
- CloudWatch Logs가 S3로 Export할 때는 S3 버킷이 SSE-KMS로 암호화되어 있어도 되지만 DSSE-KMS는 지원하지 않는다. 버킷 정책이 CloudWatch Logs의 `s3:PutObject`와 `aws:SourceAccount` 조건을 허용해야 한다.

## 5. 실전 Terraform 예시와 CLI

### 5-1. Terraform — 로그 그룹·Metric Filter·알람·SNS

아래 예시는 30일 보존의 Standard 로그 그룹(알림용)과 90일 보존의 Essentials 로그 그룹(상세 로그용)을 만들고, 5xx Metric Filter를 Custom Metric으로 바꿔 표준 알람과 SNS 토픽에 연결한다. KMS 키(`aws_kms_key.logs`)와 Firehose 전달 스트림·IAM 역할은 다른 모듈에서 관리한다고 가정하고 생략했다.

```hcl
variable "oncall_email" {
  type = string
}

# 1) Standard 로그 그룹 — 실시간 알림·구독 필터가 필요한 로그
resource "aws_cloudwatch_log_group" "api" {
  name              = "/app/prod/api"
  retention_in_days = 30
  log_group_class   = "STANDARD"
  kms_key_id        = aws_kms_key.logs.arn # KMS 키는 별도 리소스로 정의
}

# 2) Essentials 로그 그룹 — 사후 분석용 상세 로그 (구 Infrequent Access)
resource "aws_cloudwatch_log_group" "api_access" {
  name              = "/app/prod/api-access"
  retention_in_days = 90
  log_group_class   = "INFREQUENT_ACCESS" # API는 ESSENTIALS도 허용
}

# 3) JSON 로그에서 5xx만 세는 Metric Filter
resource "aws_cloudwatch_log_metric_filter" "api_5xx" {
  name           = "api-5xx-count"
  log_group_name = aws_cloudwatch_log_group.api.name
  pattern        = "{ $.statusCode >= 500 }"

  metric_transformation {
    name          = "Api5xxCount"
    namespace     = "App/Logs"
    value         = "1"
    default_value = "0" # 차원을 넣으면 default_value는 사용 불가
    unit          = "Count"
  }
}

# 4) SNS 토픽과 구독
resource "aws_sns_topic" "oncall" {
  name = "app-api-oncall"
}

resource "aws_sns_topic_subscription" "oncall_email" {
  topic_arn = aws_sns_topic.oncall.arn
  protocol  = "email"
  endpoint  = var.oncall_email
}

# 5) 표준 알람 — 60초 기간 두 번 연속 10건 이상이면 알림
resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "app-api-5xx-high"
  alarm_description   = "api 5xx count >= 10 for 2 consecutive 60s periods"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 2
  metric_name         = aws_cloudwatch_log_metric_filter.api_5xx.metric_transformation[0].name
  namespace           = aws_cloudwatch_log_metric_filter.api_5xx.metric_transformation[0].namespace
  period              = 60
  statistic           = "Sum"
  threshold           = 10
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.oncall.arn]
  ok_actions          = [aws_sns_topic.oncall.arn]
}

# 6) (선택) Standard 로그 그룹 → Firehose 실시간 전송
resource "aws_cloudwatch_log_subscription_filter" "api_to_firehose" {
  name            = "api-logs-to-firehose"
  log_group_name  = aws_cloudwatch_log_group.api.name
  filter_pattern  = "" # 빈 문자열 = 모든 이벤트
  destination_arn = aws_kinesis_firehose_delivery_stream.logs.arn
  role_arn        = aws_iam_role.cwl_to_firehose.arn
}
```

주의할 점은 다음과 같다.

- Terraform AWS Provider의 `log_group_class` 문서 허용 값은 `STANDARD`, `INFREQUENT_ACCESS`, `DELIVERY`다. `ESSENTIALS`를 쓰고 싶다면 사용 중인 공급자 버전에서 허용하는지 먼저 확인한다.
- 기존 로그 그룹의 클래스를 바꾸는 변경은 리소스 교체로 이어질 수 있다. 기존 리소스는 그대로 두고 새 로그 그룹을 추가한 뒤, 에이전트 설정을 바꿔 옮기는 편이 안전하다.
- `pattern` 안의 `$`는 Terraform 보간 문법(`${...}`)과 겹치지 않는다. 다만 JSON 문자열에 큰따옴표가 필요하면 예시처럼 HCL 문자열 안에서 이스케이프한다.

### 5-2. CLI — 보존 정책·스토리지 티어·Logs Insights

**계정 수준 보존 정책 (먼저 dry-run)**

```bash
# 적용 전 영향 미리보기 — 더 짧아지는 로그 그룹 수와 데이터가 큰 로그 그룹 20개를 돌려준다
aws logs put-account-policy \
  --policy-name app-default-retention \
  --policy-type RETENTION_POLICY \
  --policy-document '{"retentionInDays": 90, "enforcementMode": "RETROACTIVE"}' \
  --selection-criteria 'LogGroupNamePrefix="/app/"' \
  --dry-run

# 확인 후 dry-run만 빼고 다시 실행
aws logs put-account-policy \
  --policy-name app-default-retention \
  --policy-type RETENTION_POLICY \
  --policy-document '{"retentionInDays": 90, "enforcementMode": "RETROACTIVE"}' \
  --selection-criteria 'LogGroupNamePrefix="/app/"'

aws logs describe-account-policies --policy-type RETENTION_POLICY --output table
```

**Intelligent Tiering 저장 티어 켜기**

```bash
aws logs put-storage-tier-policy --storage-tier INTELLIGENT_TIERING
aws logs get-storage-tier-policy
```

이 정책은 계정·리전 단위로 모든 로그 그룹에 적용된다. 켜는 즉시 새로 수집되는 데이터부터 Standard 티어에 있고, 30일·90일 연속 무접근 기준으로 자동 이동한다.

**Logs Insights 쿼리 — start-query → get-query-results**

```bash
QID=$(aws logs start-query \
  --log-group-names /app/prod/api \
  --start-time "$(date -d '1 hour ago' +%s)" \
  --end-time "$(date +%s)" \
  --query-string 'fields @timestamp, statusCode, path
| filter statusCode >= 500
| stats count(*) as errors by bin(5m) as time
| sort time asc' \
  --query queryId --output text)

while :; do
  STATUS=$(aws logs get-query-results --query-id "$QID" --query status --output text)
  case "$STATUS" in
    Complete) break ;;
    Failed|Cancelled|Timeout) echo "query $STATUS"; exit 1 ;;
  esac
  sleep 1
done

aws logs get-query-results --query-id "$QID" --output json \
  | jq -r '.results[] | map(.value) | @tsv'
```

`start-query`의 `--start-time`·`--end-time`은 **초 단위 epoch**다. 밀리초(13자리)를 넣으면 수천 년 뒤 시각으로 해석되어 결과가 비어 버린다. 결과는 영구 보관되지 않으므로 필요하면 파일로 저장하고, 긴 쿼리는 `aws logs stop-query --query-id "$QID"`로 중단한다.

## 6. 운영 체크리스트 & 흔한 실수

### 6-1. 흔한 실수와 대응

| 흔한 실수 | 무슨 일이 생기나 | 대응 |
| --- | --- | --- |
| 보존 기간을 지정하지 않고 로그 그룹을 만듦 | 기본값 `Never expire`로 데이터가 영원히 쌓여 저장 요금이 계속 증가 | Terraform 템플릿에 `retention_in_days` 필수화, 계정 수준 `RETENTION_POLICY`로 기본값 설정 |
| Essentials(구 IA) 로그 그룹에 Metric Filter·Subscription Filter를 붙이려 함 | 클래스가 기능을 지원하지 않아 지표·구독이 만들어지지 않음 | 실시간 알림·구독이 필요하면 Standard로 새 로그 그룹을 만들고 수집 대상을 변경 |
| Essentials 로그 그룹에서 `aws logs tail`·`GetLogEvents`·`FilterLogEvents` 사용 | 해당 API가 지원되지 않음 | Logs Insights 쿼리로 조회. 운영 도구가 로그 API에 의존하면 Standard 유지 |
| 로그 그룹 클래스를 나중에 바꿀 수 있다고 생각 | 로그 그룹은 생성 후 클래스 변경 불가. Terraform은 리소스 교체로 이어질 수 있음 | 새 로그 그룹을 만들고 에이전트·애플리케이션 출력을 옮긴 뒤 기존 그룹 정리 |
| Infrequent Access 로그 클래스와 Infrequent Access 저장 티어를 혼동 | "Essentials라 저장도 싸다"거나 "저장 티어를 IA로 바꾸면 수집이 싸진다"고 오해 | 로그 클래스는 수집 단가·기능, 저장 티어는 Intelligent Tiering의 저장 요금 구간. 저장·Insights 단가는 클래스 간 동일 |
| Standard와 Essentials의 저장·쿼리 단가도 다르다고 가정 | 절감액을 잘못 계산 | 두 클래스는 수집 단가만 50% 차이. 저장·스캔 단가가 같다는 것을 전제로 계산 |
| 계정 수준 보존 정책을 dry-run 없이 만듦 | 기존에 길게 보존하던 로그 그룹이 더 짧게 바뀌어 데이터가 빨리 삭제될 수 있음(계정 정책이 로그 그룹 설정보다 우선) | `--dry-run`으로 더 짧아지는 로그 그룹 수와 데이터 상위 그룹을 먼저 확인. 겹치는 정책은 가장 긴 기간이 이김 |
| 보존 기간을 줄이면 바로 삭제될 것이라 기대 | 만료 표시 후 실제 삭제까지 최대 72시간(과금은 표시 시점에 중단) | 삭제 확인은 72시간 이후에 확인. 장기 보존을 줄일 때는 되돌리기 어려운 점을 먼저 검토 |
| Logs Insights를 넓은 시간 범위·여러 로그 그룹에 걸쳐 실행 | 스캔한 GB만큼 요금이 쌓이고, 대시보드 새로고침으로 월 비용이 커짐 | 가장 좁은 시간 범위와 필요한 로그 그룹만 선택, `estimate`로 스캔량 확인, 위젯 새로고침 주기 조정 |
| `parse`를 `filter` 앞에 두고 쿼리 | 모든 이벤트를 파싱한 뒤 걸러 쿼리가 느려짐(과금 스캔량은 시간·그룹·인덱스가 결정) | 원본 필드로 먼저 `filter`, 그다음 필요한 경우에만 `parse`. `fields`에는 필요한 필드만 |
| 인덱스 없는 필드에 `like`·정규식 필터를 자주 사용 | 필드 인덱스를 타지 못해 스캔량이 줄지 않음 | 정확한 값은 `=`·`IN`으로 필터하고, 자주 쓰는 필드는 필드 인덱스 정책 등록(Standard 무료) |
| Metric Filter에 차원과 `default_value`를 함께 지정 | 차원이 있는 지표에는 기본값을 설정할 수 없음 | 둘 중 하나만 선택. 단순 5xx 카운트는 차원 없이 `default_value = 0`을 쓰는 편이 단순 |
| 알람을 1회 평가·고해상도(10/30초)로 민감하게 설정 | 순간 스파이크에 알림이 울리고 고해상도 알람 요금(`$0.30`)이 붙음 | 60초 기간·2~3회 평가로 안정화. 대부분 표준 알람(`$0.10`)으로 충분 |
| Metric Filter가 과거 로그도 소급 집계한다고 기대 | 필터 생성 이후 수집된 이벤트부터만 지표가 발행됨 | 과거 구간은 Logs Insights 쿼리로 분석, 지표는 앞으로의 알림용 |
| Export Task로 지속 아카이빙을 하려 함 | 최대 12시간 지연, 계정·리전당 동시 1개, 필터링 불가, AWS 비권장 | 실시간 지속 아카이빙은 Standard 로그 그룹의 Subscription Filter → Firehose → S3. Export Task는 과거 기간 일괄 내보내기용 |
| Firehose·S3 비용을 빼고 계산 | Parquet 변환 `$0.046/GB`, Vended 로그 전달 `$0.38/GB`, Firehose 자체 요금, S3 저장·Lifecycle이 별도로 붙음 | S3 적재 후 Lifecycle로 Glacier 전환·만료 설정. CUR에서 `Egress-Bytes`·`S3-Egress-InputBytes` 확인 |
| Live Tail·Data Protection·중앙화 요금을 잊음 | 부가 기능 사용량이 예상 밖의 항목으로 청구됨 | Live Tail `$0.01/분`, 데이터 보호 `$0.12/GB`, 교차 계정 중앙화 `$0.05/GB`를 CUR에서 함께 확인 |
| 프로덕션에서 DEBUG·INFO를 켜고 요청·응답 본문을 통째로 기록 | 수집 GB가 폭증해 클래스 절감 효과를 상쇄 | 로그 레벨·필드 정리, 샘플링, 중복 수집 제거를 먼저 적용 |
| 무료 티어 5GB를 항목별로 따로 받는다고 생각 | 로그 5GB는 수집·저장·스캔을 합산해 적용됨 | 작은 계정도 세 항목 합산으로 한도를 계산 |

### 6-2. 비용 검증은 CUR의 사용량 유형으로

Cost and Usage Report(CUR)의 `lineItem/UsageType`을 보면 어디서 요금이 나오는지 직접 확인할 수 있다. 서울 리전 기준으로 아래 항목의 추이를 비교하면 클래스 분리·보존 정책·저장 티어·쿼리 습관의 효과가 바로 보인다.

- 수집: `APN2-DataProcessing-Bytes`(Standard), `APN2-DataProcessingIA-Bytes`(Essentials), `APN2-VendedLog-Bytes`·`APN2-VendedLogIA-Bytes`(Vended 로그)
- 저장: `APN2-TimedStorage-ByteHrs`(Standard), `APN2-TimedStorage-IA-ByteHrs`(Infrequent Access 티어), `APN2-TimedStorage-AIA-ByteHrs`(Archive Instant Access 티어)
- 분석: `APN2-DataScanned-Bytes`(Logs Insights), `APN2-Logs-LiveTail`(Live Tail), `APN2-DataProtection-Bytes`(데이터 보호)
- 지표·알람: `APN2-CW:MetricMonitorUsage`, `APN2-CW:AlarmMonitorUsage`
- 전달·변환: `APN2-S3-Egress-Bytes`, `APN2-FH-Egress-Bytes`, `APN2-S3-Egress-InputBytes`(Parquet 변환)
- 중앙화: `APN2-CentralizedBytes`

CloudWatch 콘솔의 CloudWatch Logs Insights 쿼리 기록과 Cost Explorer의 서비스·사용량 유형별 보기를 함께 보면, 어떤 로그 그룹이 비용을 만드는지와 어떤 쿼리가 스캔을 많이 하는지 연결해 볼 수 있다.

## 7. 적용 체크리스트

1. Cost Explorer와 CUR에서 CloudWatch의 사용량 유형별 비용(수집·저장·스캔·지표·알람)을 먼저 확인한다.
2. 보존 기간이 없는 로그 그룹을 `describe-log-groups --query 'logGroups[?retentionInDays==null]'`로 찾고, Terraform `retention_in_days` 또는 계정 수준 `RETENTION_POLICY`로 기준을 세운다.
3. 계정 수준 보존 정책은 `--dry-run`으로 더 짧아지는 로그 그룹과 데이터 상위 로그 그룹을 확인한 뒤 `RETROACTIVE`/`NEW_ONLY`를 정해 만든다.
4. 로그를 "실시간 알림·구독이 필요한 것(Standard)"과 "사후 분석·저장 중심(Essentials)"으로 나눈다. Essentials 후보는 DEBUG·액세스 로그처럼 양이 많고 평소에 읽지 않는 로그다.
5. Essentials로 옮길 로그는 **새 로그 그룹**을 만들고 에이전트·애플리케이션 출력 설정을 바꾼다. 기존 로그 그룹의 클래스는 바꿀 수 없고, Terraform 교체는 `plan`에서 확인한다.
6. 긴 보존이 필요한 로그는 `aws logs put-storage-tier-policy --storage-tier INTELLIGENT_TIERING`으로 저장 티어를 켜고, `StoredBytes`의 `StorageType` 차원으로 티어별 용량을 확인한다.
7. Metric Filter는 Standard 로그 그룹에만 붙이고, JSON 패턴·`default_value`/차원 중 하나·낮은 카디널리티 차원을 지킨다. 알람은 60초 기간·2~3회 평가·`treat_missing_data = notBreaching`을 기본으로 한다.
8. 프로덕션 로그 레벨과 필드를 점검해 수집량을 줄인다. 요청·응답 본문, 반복 DEBUG, 중복 에이전트 수집이 없는지 본다.
9. Logs Insights 쿼리는 시간 범위와 로그 그룹을 좁히고 `estimate`로 스캔량을 확인한다. 대시보드 위젯 새로고침 주기를 조정하고, 자주 쓰는 필터 필드는 필드 인덱스 정책에 넣는다.
10. 지속 아카이빙은 Standard 로그 그룹의 Subscription Filter → Firehose(필요 시 Parquet 변환) → S3 → Lifecycle로 구성한다. Export Task는 과거 기간 일괄 내보내기에만 쓴다.
11. 적용 후 1~2주 뒤 CUR의 사용량 유형별 비용과 `StoredBytes`·`IncomingBytes` 지표로 효과를 검증하고, 알람 오탐·미탐이 없는지 확인한다.

## 정리

- CloudWatch Logs 요금의 대부분은 **수집**이다. 서울 리전 수집 단가는 Standard `$0.76/GB`, Essentials(구 Infrequent Access) `$0.38/GB`다. 저장은 Standard `$0.0314`, Infrequent Access 티어 `$0.01884`, Archive Instant Access 티어 `$0.00628/GB·월`이고, Logs Insights는 `$0.0076/GB` 스캔이다.
- **Standard와 Essentials는 수집 단가만 다르고 저장·Insights 단가는 같다.** 실시간 알림·Subscription Filter·Live Tail·Metric Filter·EMF가 필요 없는 대용량 로그만 Essentials로 보낸다. 로그 그룹 클래스는 만든 뒤 바꿀 수 없다.
- **보존 기간 기본값은 `Never expire`다.** 개별 로그 그룹 `retention_in_days`와 계정 수준 `RETENTION_POLICY`를 함께 써서 누락을 막는다. 계정 정책은 로그 그룹 설정보다 우선하고, 최소 30일·24시간 후 적용·dry-run을 기억한다.
- **Intelligent Tiering 저장 티어**는 로그 클래스와 별개로 동작한다. 계정·리전 단위로 켜면 30일·90일 무접근 데이터가 자동으로 더 싼 저장 티어로 옮겨진다.
- Logs Insights는 시간 범위와 로그 그룹을 좁히고, `filter`를 먼저 두고, `=`/`IN` 인덱스를 활용한다. Metric Filter는 Standard에만 붙이고 `$0.30/지표·월 + $0.10/알람·월`을 가볍게 유지한다.
- 지속 아카이빙은 Subscription Filter → Firehose → S3(→ S3 Lifecycle), 과거 기간 일괄 내보내기는 Export Task다. Export Task는 최대 12시간 지연·동시 1개·필터 불가라 지속 보관용이 아니다.

## 참고

- Amazon CloudWatch 요금: https://aws.amazon.com/cloudwatch/pricing/
- AWS Price List API, AmazonCloudWatch (ap-northeast-2): https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonCloudWatch/current/ap-northeast-2/index.json
- Amazon CloudWatch Logs 문서, Log classes: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CloudWatch_Logs_Log_Classes.html
- Amazon CloudWatch Logs 문서, CloudWatch Logs concepts: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CloudWatchLogsConcepts.html
- Amazon CloudWatch Logs 문서, Working with log groups and log streams(account-level retention policies 포함): https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/Working-with-log-groups-and-streams.html
- Amazon CloudWatch Logs 문서, Optimize storage costs with CloudWatch Logs Intelligent Tiering: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/cwl_intelligent_tier.html
- Amazon CloudWatch Logs 문서, CloudWatch Logs Insights language query syntax: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CWL_QuerySyntax.html
- Amazon CloudWatch Logs 문서, stats command: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CWL_QuerySyntax-Stats.html
- Amazon CloudWatch Logs 문서, Filter pattern syntax: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/FilterAndPatternSyntax.html
- Amazon CloudWatch Logs 문서, Creating metrics from log events using filters: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/MonitoringLogData.html
- Amazon CloudWatch Logs 문서, Create field indexes to improve query performance and reduce scan volume: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CloudWatchLogs-Field-Indexing.html
- Amazon CloudWatch Logs 문서, Real-time processing of log data with subscriptions: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/Subscriptions.html
- Amazon CloudWatch Logs 문서, Exporting log data to Amazon S3: https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/S3Export.html
- AWS CLI 문서, put-retention-policy: https://docs.aws.amazon.com/cli/latest/reference/logs/put-retention-policy.html
- AWS CLI 문서, put-account-policy: https://docs.aws.amazon.com/cli/latest/reference/logs/put-account-policy.html
- AWS CLI 문서, put-storage-tier-policy: https://docs.aws.amazon.com/cli/latest/reference/logs/put-storage-tier-policy.html
- AWS CLI 문서, start-query: https://docs.aws.amazon.com/cli/latest/reference/logs/start-query.html
- Terraform Registry, aws_cloudwatch_log_group: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/cloudwatch_log_group
- Terraform Registry, aws_cloudwatch_log_metric_filter: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/cloudwatch_log_metric_filter
- Terraform Registry, aws_cloudwatch_metric_alarm: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/cloudwatch_metric_alarm
- AWS Cloud Operations Blog, A Practical Guide to Amazon CloudWatch Logs Cost Optimization: https://aws.amazon.com/blogs/mt/a-practical-guide-to-amazon-cloudwatch-logs-cost-optimization/
- AWS What's New, Amazon CloudWatch Logs announces intelligent tiering for storage (2026-07-15): https://aws.amazon.com/about-aws/whats-new/2026/07/amazon-cloudwatch-intelligent-tiering/
- AWS What's New, Amazon CloudWatch Logs now automatically indexes frequently queried fields (2026-09-29): https://aws.amazon.com/about-aws/whats-new/2026/09/cloudwatch-logs-auto-indexes-fields/
- Amazon CloudWatch 문서, Analyzing, optimizing, and reducing CloudWatch costs: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch_billing.html
