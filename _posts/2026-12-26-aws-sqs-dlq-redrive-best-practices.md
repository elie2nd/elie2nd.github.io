---
layout: post
title: "Amazon SQS DLQ와 Redrive 실무 가이드 — Lambda 실패 메시지 안전하게 다루기"
date: 2026-12-26 09:00:00 +0900
categories: [AWS, Serverless, Messaging]
tags: [AWS, SQS, Dead Letter Queue, DLQ, Redrive, Lambda, Event Source Mapping, CloudWatch, SNS, Terraform]
description: "SQS + Lambda 조합에서 DLQ가 필수인 이유부터 VisibilityTimeout·maxReceiveCount·보존 기간 같은 핵심 수치, 부분 실패 보고(ReportBatchItemFailures), CloudWatch Alarm·SNS 알림, Terraform 설정, DLQ Redrive CLI와 운영 체크리스트까지 공식 AWS 문서 기준으로 정리합니다."
---

## 들어가며

Amazon SQS와 AWS Lambda를 붙여 쓰는 구조는 설정이 간단하다. 큐를 만들고 Lambda에 트리거(Event Source Mapping)를 붙이면 끝이다. Lambda가 큐를 폴링하고, 함수가 성공하면 메시지를 삭제하고, 실패하면 다시 처리한다.

문제는 **"실패하면 다시 처리한다"의 끝이 정해져 있지 않다는 점**이다. 예외를 던지는 메시지 하나가 들어오면 그 메시지는 삭제되지 않고 계속 다시 보이며, 같은 배치에 묶인 정상 메시지까지 함께 재처리된다. 반복 호출은 그대로 Lambda 과금과 큐 적체가 되고, FIFO 큐에서는 해당 메시지 그룹 전체가 막힌다. AWS Prescriptive Guidance는 DLQ 없이 부분 실패 보고만 켠 구조를 **"snowball anti-pattern"**이라고 부른다 — 처리하지 못한 메시지가 정상 메시지보다 많아질 때까지 눈덩이처럼 불어난다는 뜻이다.

이 글에서는 SQS + Lambda 조합에 DLQ(Dead-Letter Queue)와 Redrive를 붙이는 표준 구조를 정리한다. **공식 AWS 문서에서 확인한 수치와 제약만** 사용했고, Terraform 설정 · Lambda Python 핸들러 · Redrive CLI · 운영 체크리스트까지 실무 순서대로 다룬다.

## 1. SQS + Lambda에서 DLQ가 필수인 이유

Lambda의 SQS 이벤트 소스 매핑은 **배치 단위로 동기 호출**한다. 기본 `BatchSize`는 10이고, 함수가 배치를 처리하는 동안 메시지는 큐의 가시성 타임아웃(`VisibilityTimeout`) 동안 다른 소비자에게 보이지 않는다.

원인은 세 가지다.

- **기본 실패 처리는 "배치 전체 재시도"** — 함수가 예외를 던지면 배치의 모든 메시지가 가시성 타임아웃이 끝난 뒤 다시 보인다. 부분 실패 보고(`ReportBatchItemFailures`)를 켜지 않으면 성공한 메시지까지 다시 처리된다.
- **독약 메시지(poison pill)** — 스키마 오류·잘못된 JSON처럼 몇 번을 처리해도 실패하는 메시지는 삭제되지 않는다. 표준 큐는 보존 기간이 끝날 때까지, FIFO 큐는 메시지 그룹이 막힐 때까지 실패를 반복한다. 공식 문서도 FIFO 큐에서 문제 메시지가 "성공적으로 처리되거나 DLQ로 옮겨질 때까지" 해당 메시지 그룹이 사용할 수 없는 상태로 남는다고 설명한다.
- **무한 재시도 = 비용과 처리량 소모** — 표준 큐는 보존 기간이 끝날 때까지 처리를 계속 시도한다. 같은 메시지를 계속 호출하는 만큼 Lambda 과금과 큐 부하가 늘고, 정상 메시지의 처리 속도까지 떨어진다.

DLQ를 붙이면 이 사이클이 끊긴다. `maxReceiveCount`를 넘긴 메시지는 소비자와 만나지 않는 별도 큐로 격리되고, 원본 큐는 정상 메시지만 계속 흘려보낸다. 운영자는 DLQ에 쌓인 메시지를 보고 원인을 고친 뒤 **Redrive**로 원본 큐(또는 지정한 큐)에 되돌려 재처리한다.

| 구분 | DLQ 없음 | DLQ 있음 |
| --- | --- | --- |
| 실패 메시지 | 보존 기간이 끝날 때까지 재시도 | `maxReceiveCount` 초과 시 DLQ로 격리 |
| 정상 메시지 | 같은 배치에 묶여 함께 재처리 | 실패 메시지와 분리되어 계속 처리 |
| FIFO 메시지 그룹 | 문제 메시지가 그룹을 계속 막음 | DLQ로 이동되면 그룹이 풀림 |
| 장애 대응 | 원인을 모르는 채 재시도만 반복 | 메시지를 격리해 분석 · 수정 후 재처리 |
| 비용 | 재시도 횟수만큼 증가 | 실패 메시지 재시도가 상한에서 멈춤 |

## 2. 전체 동작 흐름 (7단계)

아래 다이어그램은 Producer → 메인 큐 → Lambda의 정상 처리, 부분 실패 재시도, `maxReceiveCount` 초과 시 DLQ 이동, CloudWatch Alarm · SNS 알림, 원인 수정 후 Redrive 재처리까지의 흐름이다.

![Amazon SQS DLQ 및 Redrive 아키텍처 흐름](/assets/images/2026-12-26-aws-sqs-dlq-redrive-best-practices/sqs-dlq-redrive-architecture.png)

다이어그램의 번호 1~7은 아래 목록과 1:1로 대응한다.

1. **Producer가 메인 큐로 메시지 전송** — 업무 시스템이 `SendMessage`로 `order-events` 큐에 메시지를 넣는다.
2. **Lambda Event Source Mapping이 배치로 폴링 → 함수 동기 호출** — Lambda가 큐의 메시지를 배치로 받아 `order-worker` 함수를 호출한다. 처리 중인 메시지는 가시성 타임아웃 동안 다시 보이지 않는다.
3. **부분 실패 보고: 성공한 메시지는 삭제, 실패 `messageId`만 `batchItemFailures`로 반환** — `ReportBatchItemFailures`를 켜 두면 Lambda는 `batchItemFailures`에 없는 메시지만 큐에서 삭제하고, 실패로 보고된 메시지만 가시성 타임아웃 후 다시 보이게 한다. 다시 보인 메시지는 `ReceiveCount`가 1 증가한다.
4. **`ReceiveCount`가 `maxReceiveCount`(예: 5)를 넘으면 DLQ로 이동** — SQS가 실패 메시지를 `order-events-dlq`로 옮긴다. 메인 큐에는 더 이상 나타나지 않는다.
5. **CloudWatch Alarm(`ApproximateNumberOfMessagesVisible`) → SNS 알림** — DLQ에 메시지가 보이면 CloudWatch 알람이 ALARM 상태가 되고, SNS 토픽으로 운영팀에 알림이 나간다.
6. **원인 수정 후 Redrive 시작: `StartMessageMoveTask`** — 원인을 고치고 배포한 뒤 DLQ에서 원본 큐(또는 지정 큐)로 메시지를 옮긴다. `MaxNumberOfMessagesPerSecond`로 속도를 제한할 수 있고, 비동기 태스크로 진행된다.
7. **Redrive된 메시지는 새 messageID로 원본 큐에 다시 들어가 Lambda가 재처리** — Redrive된 메시지는 새 `messageID`와 `enqueueTime`을 받는다. 성공하면 삭제되고, 다시 실패하면 `maxReceiveCount`를 넘길 때 다시 DLQ로 간다.

## 3. 실무 핵심 설정 수치 (공식 문서 기준)

공식 문서에서 확인한 값만 정리하면 다음과 같다.

| 항목 | 공식 문서 기준 | 실무 기준 |
| --- | --- | --- |
| `VisibilityTimeout` | 기본 30초, 범위 0초~12시간. Lambda는 **함수 타임아웃의 최소 6배**를 권장 | 배치 윈도우(`MaximumBatchingWindowInSeconds`)를 쓰면 **6 × 함수 타임아웃 + 배치 윈도우** 이상 |
| `maxReceiveCount` | 콘솔 입력 범위 1~1,000. Lambda 문서는 **"최소 5"를 권장** | 일시적 장애를 견딜 수 있게 5 이상, 재시도 비용을 보고 조정 |
| `MessageRetentionPeriod` | 기본 4일(345,600초), 최소 60초, 최대 14일(1,209,600초) | **DLQ는 원본 큐보다 길게.** 표준 큐는 원래 enqueue 시각 기준으로 만료되므로 14일까지 잡아 두는 편이 안전 |
| Redrive 속도 | `MaxNumberOfMessagesPerSecond` 최대 **500**. 생략하면 시스템이 backlog를 보고 최적화 | 작은 값(예: 50)부터 시작해 원본 큐와 소비자 상태를 보며 올린다 |
| Redrive 태스크 | 태스크 최대 **36시간**, 큐당 활성 태스크 **1개**, 계정당 활성 태스크 **100개** | 대량 적체는 한 번에 다 옮기지 말고 나눠서 |
| DLQ 제약 | 원본 큐와 **같은 계정 · 같은 리전 · 같은 타입**(표준↔표준, FIFO↔FIFO) | DLQ를 먼저 만들고 `RedriveAllowPolicy`로 사용할 원본 큐를 좁힌다 |
| 암호화(SSE) | 암호화된 DLQ/원본 큐가 있으면 Redrive에 `kms:Decrypt`, 암호화된 도착 큐에는 `kms:GenerateDataKey` + `kms:Decrypt` | Redrive 권한과 Lambda 실행 역할의 `kms:Decrypt`를 함께 점검 |

### 3-1. VisibilityTimeout — "6배"는 왜 6배인가

Lambda 문서는 소스 큐의 가시성 타임아웃을 **함수 타임아웃의 최소 6배**로 잡으라고 권장한다. 함수가 처리하는 시간 외에, 스로틀로 호출이 밀렸을 때 Lambda가 재시도할 시간을 남겨 두기 위해서다. 배치 윈도우(`MaximumBatchingWindowInSeconds`)를 0보다 크게 설정했다면 **6 × 함수 타임아웃 + 배치 윈도우**가 기준이 된다.

주의할 점이 하나 있다. Lambda는 이벤트 소스 매핑을 만들거나 수정할 때만 "함수 타임아웃 ≤ 큐 가시성 타임아웃"을 검증하고, **나중에 함수 타임아웃만 올리면 검증하지 않는다**. 함수 타임아웃을 올릴 때는 큐의 가시성 타임아웃을 먼저 올려야 한다. 그렇지 않으면 함수가 아직 처리 중인데 메시지가 다시 보여서 중복 처리된다.

### 3-2. maxReceiveCount — 3~5회가 아니라 "최소 5"가 공식 권장

SQS 문서는 "장애에 견디도록 충분히 재시도할 수 있게 `maxReceiveCount`를 높게 잡으라"고 하고, Lambda 문서는 더 구체적으로 **소스 큐의 `maxReceiveCount`를 최소 5로** 설정하라고 권장한다.

- 콘솔에서 입력할 수 있는 범위는 **1~1,000**이다.
- 값이 1이면 한 번 실패한 메시지가 바로 DLQ로 간다. 배포 직후의 일시적 오류(DB 연결 실패, 외부 API 타임아웃)까지 전부 DLQ에 쌓여서, 원인 분석이 아니라 DLQ 비우기부터 하게 된다.
- 표준 큐에서 `maxReceiveCount`가 3보다 크면, 메시지가 3회 이상 수신되고도 삭제되지 않을 때 SQS가 그 메시지를 **큐 뒤쪽으로 옮긴다**. `ApproximateAgeOfOldestMessage`도 그 시점부터 다음 메시지 기준으로 바뀐다. 독약 메시지가 큐 전체를 막지 않는 이유다.
- FIFO 큐는 이 재정렬을 하지 않는다. 문제 메시지가 속한 메시지 그룹은 그 메시지가 삭제되거나 DLQ로 이동할 때까지 기다린다. 그래서 FIFO에서는 `maxReceiveCount`를 너무 높게 잡으면 그룹이 오래 막힌다.

### 3-3. MessageRetentionPeriod — DLQ는 길게, 단 표준 큐는 만료 기준이 다르다

보존 기간은 기본 4일(345,600초), 최소 60초, 최대 14일(1,209,600초)이다. 이 값을 바꾸면 전체 반영에 최대 15분이 걸리고, **기존 메시지의 나이보다 짧게 줄이면 그 메시지들은 바로 만료·삭제**될 수 있다.

DLQ를 설정할 때 가장 많이 놓치는 부분이 만료 기준이다.

- **표준 큐** — 메시지 만료는 **원래 enqueue 시각**을 기준으로 한다. DLQ로 옮겨도 enqueue 시각이 바뀌지 않는다. 예를 들어 원본 큐에서 1일을 보낸 메시지가 보존 기간 4일인 DLQ로 가면 3일 뒤 삭제된다. 반면 DLQ의 `ApproximateAgeOfOldestMessage`는 **DLQ로 옮겨진 시점**을 기준으로 표시된다.
- **FIFO 큐** — DLQ로 옮길 때 enqueue 시각이 리셋된다. 위 예시라면 DLQ에서 4일을 더 살 수 있다.

그래서 공식 문서의 모범 사례는 **"DLQ의 보존 기간을 항상 원본 큐보다 길게 잡을 것"**이다. 표준 큐 기준으로는 최대 14일이 원본 큐의 enqueue 시각부터 계산된다는 점을 기억하자.

### 3-4. Redrive — 속도와 제약

DLQ Redrive는 `StartMessageMoveTask`(API)로 시작하는 **비동기 태스크**다. 공식 문서에서 확인되는 제약은 다음과 같다.

- **도착지(`DestinationArn`)를 생략하면** 그 DLQ의 원래 소스 큐로 돌아간다. DLQ 하나를 여러 소스 큐가 공유한다면 "각자의 원래 큐"로 돌아간다. 지정한 큐로 보낼 수도 있는데, **DLQ와 같은 타입의 큐**여야 한다(표준 DLQ → 표준 큐, FIFO DLQ → FIFO 큐).
- **속도**: `MaxNumberOfMessagesPerSecond` 최대 500 msg/s. 생략하면 시스템이 backlog 크기를 보고 최적화한다. 콘솔 안내도 작은 값부터 시작해 원본 큐가 감당하는지 보면서 올리라고 한다.
- **태스크 제한**: 태스크당 최대 36시간, 큐당 활성 태스크 1개, 계정당 활성 태스크 100개. 취소(`CancelMessageMoveTask`)는 `RUNNING` 상태일 때만 가능하고, 이미 옮겨진 메시지는 되돌리지 않는다.
- **필터링·수정 불가**: Redrive하면서 메시지를 걸러내거나 내용을 바꿀 수 없다. 원인을 고치지 않고 돌리면 다시 DLQ로 온다.
- **보존 기간 리셋**: Redrive된 메시지는 새 `messageID`와 `enqueueTime`을 받는다. 재처리 로직이 멱등(idempotent)하지 않으면 중복 처리에 주의해야 한다.
- **소스 제한**: Redrive API는 **다른 SQS 큐의 DLQ로 설정된 큐**만 소스로 받는다. Lambda나 SNS의 DLQ, 또는 `SendMessage`로 DLQ에 직접 넣은 메시지가 섞여 있으면 `CouldNotDetermineMessageSource` 오류가 나고, 이때는 **지정 큐(custom destination)**로 보내야 한다.
- **순서**: DLQ에 들어온 순서대로 가장 오래된 메시지부터 옮긴다. 다만 도착지 큐에서는 새 메시지와 섞일 수 있다.
- **공식 문서에 "30일" 제한은 없다** — Redrive 가능 기간을 30일이라고 소개하는 글이 있지만, SQS 개발자 안내서와 `StartMessageMoveTask` API 문서에서 확인되는 관련 제한은 DLQ 보존 기간(최대 14일)과 태스크 실행 시간(최대 36시간)이다. 실질적인 제약은 "메시지가 DLQ에 남아 있는 동안에만 되돌릴 수 있다"는 것이다.

### 3-5. DLQ · Redrive 정책과 암호화(KMS)

- **DLQ는 미리 만들어 둬야 한다.** SQS가 자동으로 만들어 주지 않는다.
- **`RedriveAllowPolicy`** — DLQ 입장에서 "어떤 소스 큐가 나를 DLQ로 쓸 수 있는가"를 정한다. 기본값은 `allowAll`(같은 계정 · 같은 리전의 모든 소스 큐 허용), `denyAll`, `byQueue`(지정한 소스 큐 ARN, **최대 10개**)가 있다.
- **암호화(SSE)** — 메시지를 DLQ로 옮겨도 암호화는 그대로 유지된다. 암호화된 원본 큐에서 **암호화되지 않은 DLQ로 옮겨도 메시지는 암호화된 상태로 남고**, 반대로 암호화되지 않은 원본 큐에서 암호화된 DLQ로 옮겨도 암호화되지 않은 상태로 남는다. 따라서 DLQ 소비자(운영 도구·Lambda)는 원본 큐에 쓰인 KMS 키에도 `kms:Decrypt` 권한이 있어야 할 수 있다.
- **Redrive에 필요한 최소 권한** — DLQ에 `sqs:StartMessageMoveTask` · `ReceiveMessage` · `DeleteMessage` · `GetQueueAttributes`, 도착지 큐에 `sqs:SendMessage`. 암호화된 큐가 끼면 DLQ 키에 `kms:Decrypt`, 도착지 큐가 암호화돼 있으면 `kms:GenerateDataKey`와 `kms:Decrypt`가 추가로 필요하다. 빠지면 태스크가 `AccessDenied`로 실패한다.
- **Lambda 실행 역할** — AWS 관리형 정책 `AWSLambdaSQSQueueExecutionRole`에 `sqs:ReceiveMessage` · `DeleteMessage` · `GetQueueAttributes`가 들어 있다. 암호화된 큐라면 실행 역할에 `kms:Decrypt`를 추가한다.

### 3-6. Lambda 이벤트 소스 매핑 주요 파라미터

| 파라미터 | 기본값 | 공식 문서 기준 |
| --- | --- | --- |
| `BatchSize` | 10 | 표준 큐 최대 10,000. FIFO 큐는 최대 10(프로비저닝 모드를 쓰면 10,000). 10을 넘기면 배치 윈도우를 1초 이상으로 설정해야 한다 |
| `MaximumBatchingWindowInSeconds` | 0 | 0~300초. FIFO 큐는 프로비저닝 모드에서만 설정 가능 |
| `FunctionResponseTypes` | 없음 | 부분 실패 보고를 쓰려면 `ReportBatchItemFailures`를 넣는다 |
| `ScalingConfig.MaximumConcurrency` | 없음 | 2~1,000. 프로비저닝 모드와 함께 쓸 수 없다 |
| 동시성 확장 | — | 기본은 동시 호출 5개에서 시작해 분당 최대 300개씩 늘어나고, 매핑당 최대 1,250개 동시 호출 |

`ReportBatchItemFailures`의 동작도 문서에 분명히 적혀 있다.

- 함수가 **응답으로 `batchItemFailures`를 반환하면** Lambda는 백오프를 적용하지 않는다. 일부 실패를 정상적인 흐름으로 다루고 싶을 때(예: 잘못된 입력)는 예외를 던지지 말고 `batchItemFailures`로 반환한다.
- 함수가 **예외를 던지거나 타임아웃되면 배치 전체가 실패**로 간주되고 백오프가 적용된다.
- **FIFO 큐**에서는 첫 실패가 난 시점에 처리를 멈추고, 실패한 메시지와 아직 처리하지 않은 메시지를 **모두** `batchItemFailures`로 반환해야 순서가 유지된다.
- Lambda는 이벤트를 최소 한 번(at-least-once) 전달하므로, 핸들러는 중복 처리에 안전하게(멱등하게) 작성하는 것이 좋다.

## 4. 실전 설정: Terraform · Lambda · CLI

### 4-1. Terraform — 큐 · DLQ 정책 · 이벤트 소스 매핑

`maxReceiveCount`는 Terraform에서 **문자열이 아니라 정수**로 넣어야 한다. `redrive_policy`를 큐 리소스에 직접 쓰면 DLQ가 먼저 있어야 하는 순서 문제가 생기므로, 정책은 별도 리소스로 분리하는 편이 깔끔하다.

```hcl
variable "aws_region" {
  default = "ap-northeast-2"
}

# --- Dead-letter queue: 원본 큐와 같은 계정 · 같은 리전 · 같은 타입 ---
resource "aws_sqs_queue" "dlq" {
  name                       = "order-events-dlq"
  visibility_timeout_seconds = 300
  message_retention_seconds  = 1209600 # 최대 14일 — 원본 큐보다 길게
  sqs_managed_sse_enabled    = true
}

# 이 DLQ를 원본 큐 하나만 쓸 수 있게 좁힌다 (기본값은 allowAll)
resource "aws_sqs_queue_redrive_allow_policy" "dlq" {
  queue_url = aws_sqs_queue.dlq.id

  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.main.arn]
  })
}

# --- Main queue ---
resource "aws_sqs_queue" "main" {
  name                       = "order-events"
  visibility_timeout_seconds = 300    # 30초 함수 타임아웃 × 6 = 180초 이상
  message_retention_seconds  = 345600 # 기본 4일
  receive_wait_time_seconds  = 20     # 롱 폴링
  sqs_managed_sse_enabled    = true
}

resource "aws_sqs_queue_redrive_policy" "main" {
  queue_url = aws_sqs_queue.main.id

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 5 # 정수로 지정 · Lambda 문서 권장 ≥ 5
  })
}

# --- Lambda event source mapping: 부분 실패 보고 ---
resource "aws_lambda_event_source_mapping" "order_events" {
  event_source_arn                   = aws_sqs_queue.main.arn
  function_name                      = aws_lambda_function.order_worker.arn
  batch_size                         = 10
  maximum_batching_window_in_seconds = 5 # 가시성 타임아웃은 6×타임아웃 + 이 값 이상
  function_response_types            = ["ReportBatchItemFailures"]

  scaling_config {
    maximum_concurrency = 50
  }
}
```

`scaling_config.maximum_concurrency`는 SQS 이벤트 소스에만 쓸 수 있고 2 이상이어야 한다. 함수의 예약된 동시성(reserved concurrency)보다 크게 잡으면 스로틀이 발생하니, 함수에 예약 동시성을 걸었다면 이 값을 그 이하로 두고 시작하는 것이 좋다.

### 4-2. Lambda Python 핸들러 — 실패한 메시지만 반환하기

`ReportBatchItemFailures`를 켰다면 핸들러는 **실패한 메시지의 `messageId`만** `batchItemFailures`에 담아 응답한다. 성공한 메시지는 Lambda가 알아서 큐에서 삭제한다.

```python
import json
import logging

logger = logging.getLogger()
logger.setLevel(logging.INFO)


def process(order: dict) -> None:
    """주문 이벤트 1건 처리. 여기서 예외가 나면 실패로 간주한다."""
    # ... 비즈니스 로직 ...


def lambda_handler(event, context):
    batch_item_failures = []

    for record in event["Records"]:
        message_id = record["messageId"]
        try:
            order = json.loads(record["body"])
            process(order)
        except Exception:
            # 실패한 메시지의 messageId만 보고한다
            logger.exception("failed to process message %s", message_id)
            batch_item_failures.append({"itemIdentifier": message_id})

    return {"batchItemFailures": batch_item_failures}
```

FIFO 큐라면 첫 실패 이후의 메시지는 처리하지 않고 함께 반환해야 순서가 지켜진다.

```python
def lambda_handler_fifo(event, context):
    records = event["Records"]

    for index, record in enumerate(records):
        try:
            process(json.loads(record["body"]))
        except Exception:
            logger.exception("failed to process message %s", record["messageId"])
            # 첫 실패에서 멈추고, 실패 메시지와 남은 메시지를 모두 반환
            remaining = records[index:]
            return {
                "batchItemFailures": [
                    {"itemIdentifier": r["messageId"]} for r in remaining
                ]
            }

    return {"batchItemFailures": []}
```

처음부터 `ReportBatchItemFailures`를 켜지 않은 함수라면 CLI로 켤 수 있다.

```bash
aws lambda update-event-source-mapping \
  --uuid a1b2c3d4-5678-90ab-cdef-11111EXAMPLE \
  --function-response-types ReportBatchItemFailures
```

### 4-3. DLQ Redrive CLI — 시작 · 상태 확인 · 취소

원인을 수정하고 배포한 뒤, DLQ에 쌓인 메시지를 원본 큐로 되돌린다. 처음에는 속도를 낮게 잡는 것이 안전하다.

```bash
# 1) 원본 큐로 되돌리기 (초당 50건 제한 · destination 생략 시 원래 소스 큐로)
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:order-events-dlq \
  --max-number-of-messages-per-second 50

# 2) 지정 큐(custom destination)로 보내기 — DLQ와 같은 타입의 큐만
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:order-events-dlq \
  --destination-arn arn:aws:sqs:ap-northeast-2:123456789012:order-events-reprocess \
  --max-number-of-messages-per-second 50

# 3) 진행 상태 확인 (최근 태스크 최대 10개)
aws sqs list-message-move-tasks \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:order-events-dlq \
  --max-results 5 \
  --query "Results[].{Status:Status,Moved:ApproximateNumberOfMessagesMoved,ToMove:ApproximateNumberOfMessagesToMove,Dest:DestinationArn}" \
  --output table

# 4) 취소 — RUNNING 상태일 때만 가능 · 이미 옮겨진 메시지는 되돌리지 않는다
aws sqs cancel-message-move-task --task-handle <TaskHandle>
```

`start-message-move-task`의 응답 `TaskHandle`은 취소할 때 사용하므로 기록해 둔다. `list-message-move-tasks` 응답의 `Status`(`RUNNING` → `COMPLETED` 등)와 `ApproximateNumberOfMessagesMoved` · `ApproximateNumberOfMessagesToMove`를 보며 진행 상황을 확인한다.

### 4-4. CloudWatch Alarm + SNS — DLQ 적재를 바로 알기

DLQ 모니터링에는 `ApproximateNumberOfMessagesVisible` 지표를 쓰는 것이 공식 문서 권장이다. CloudWatch 콘솔에서 SQS 지표를 찾을 때 디멘션은 `QueueName` 하나다.

```hcl
resource "aws_sns_topic" "ops_alerts" {
  name = "order-events-ops-alerts"
}

resource "aws_cloudwatch_metric_alarm" "dlq_not_empty" {
  alarm_name          = "order-events-dlq-not-empty"
  alarm_description   = "주문 이벤트 DLQ에 메시지가 쌓이면 운영팀에 알림"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.dlq.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2 # 연속 2개 데이터 포인트가 임계값을 넘을 때만 ALARM
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.ops_alerts.arn]
}
```

알람을 설계할 때 기억할 점이 몇 가지 있다.

- **`NumberOfMessagesSent`는 DLQ에 쓸 수 없다.** 처리 실패로 SQS가 자동으로 DLQ에 옮긴 메시지는 이 지표에 잡히지 않는다. `SendMessage`로 직접 넣은 메시지만 계산되므로, DLQ 유입 감지는 `ApproximateNumberOfMessagesVisible`(또는 `ApproximateAgeOfOldestMessage`)로 해야 한다.
- **단일 데이터 포인트로 `> 0` 알람을 걸지 않는다.** SQS 지표는 대략값이고, `ApproximateNumberOfMessagesNotVisible`은 서버 이슈로 몇 분간 0이 아닌 값이 보고될 수 있다고 문서에 적혀 있다. `evaluation_periods`를 2 이상으로 두고 `treat_missing_data = "notBreaching"`을 함께 설정해 일시적 잡음을 줄인다.
- **Redrive 중에는 알람이 계속 울린다.** DLQ에서 메시지를 옮기는 동안에도 가시 메시지 수는 0이 될 때까지 알람 상태가 유지되고, 새 실패가 들어오면 다시 울린다. Redrive를 실행하는 동안에는 알람 액션을 일시적으로 끄거나, 태스크 완료와 DLQ 비움을 확인한 뒤 다시 켠다.

### 4-5. 설정 확인 명령

배포 후에는 정책과 매핑이 의도대로 붙었는지 바로 확인한다.

```bash
# 1) 큐 속성 — 가시성 타임아웃 · 보존 기간 · RedrivePolicy
aws sqs get-queue-attributes \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/order-events \
  --attribute-names VisibilityTimeout MessageRetentionPeriod RedrivePolicy \
  --output json

# 2) 이 DLQ를 소스로 쓰는 큐 목록
aws sqs list-dead-letter-source-queues \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/order-events-dlq \
  --output table

# 3) 이벤트 소스 매핑 — 부분 실패 보고 · 배치 크기 · 최대 동시성
aws lambda list-event-source-mappings \
  --function-name order-worker \
  --query "EventSourceMappings[].{State:State,BatchSize:BatchSize,Window:MaximumBatchingWindowInSeconds,ResponseTypes:FunctionResponseTypes,MaxConcurrency:ScalingConfig.MaximumConcurrency}" \
  --output table
```

## 5. 운영 트러블슈팅 & 흔한 실수

### 5-1. 흔한 실수와 대응

| 흔한 실수 | 무슨 일이 생기나 | 대응 |
| --- | --- | --- |
| `ReportBatchItemFailures` 미설정 | 배치 하나가 실패하면 성공한 메시지까지 재처리(중복)되고, `ReceiveCount`가 함께 올라 DLQ로 간다 | 이벤트 소스 매핑에 `FunctionResponseTypes = ["ReportBatchItemFailures"]`를 켜고 핸들러가 `batchItemFailures`를 반환 |
| DLQ 없이 부분 실패 보고만 켬 | 처리 못 한 메시지가 큐에 남아 정상 메시지보다 많아지는 snowball anti-pattern | 원본 큐에 `RedrivePolicy`로 DLQ를 반드시 연결 |
| 가시성 타임아웃 < 6 × 함수 타임아웃 | 함수가 처리 중인데 메시지가 다시 보여 중복 처리되거나, 재시도 시간이 부족해 불필요하게 DLQ로 감 | `VisibilityTimeout` ≥ 6 × 함수 타임아웃(+ 배치 윈도우). 함수 타임아웃을 올릴 때는 큐 값을 먼저 올림 |
| `maxReceiveCount`를 1~2로 너무 낮게 | 일시적 장애(배포 직후, DB 연결 실패)에도 대량 메시지가 DLQ에 적체 | Lambda 문서 권장대로 최소 5. 일시 장애 패턴을 보고 조정 |
| FIFO에서 첫 실패 후에도 계속 처리 | 순서가 깨지고, 그룹이 막힌 채 실패가 반복됨 | 첫 실패에서 멈추고 남은 메시지를 모두 `batchItemFailures`로 반환. `maxReceiveCount`도 너무 높이지 않음 |
| DLQ 보존 기간을 원본보다 짧게 | 표준 큐는 원래 enqueue 시각 기준이라 DLQ에 온 지 얼마 안 돼 만료될 수 있음 | DLQ `MessageRetentionPeriod`를 원본보다 길게(최대 14일) |
| DLQ 알람을 `ApproximateNumberOfMessagesVisible > 0` 단일 데이터 포인트로 | 일시적 스파이크·근사값 잡음에 오탐, Redrive 중에도 계속 울림 | `evaluation_periods` ≥ 2, `treat_missing_data = "notBreaching"`, Redrive 중 알람 액션 일시 중지 |
| DLQ 유입을 `NumberOfMessagesSent`로 감시 | 자동 DLQ 이동이 이 지표에 안 잡혀 알람이 울리지 않음 | `ApproximateNumberOfMessagesVisible` 사용 |
| 콘솔에서 큐 메시지를 여러 번 열어 봄 | 콘솔에서 메시지를 보는 것도 수신 횟수에 반영되어 DLQ로 옮겨질 수 있음 | 확인은 DLQ나 로그로, 콘솔 확인이 잦으면 `maxReceiveCount`를 여유 있게 |
| 원인 수정 없이 Redrive | 다시 실패해 DLQ로 돌아오고, Redrive는 필터링·수정이 안 되므로 반복 | 원인 수정·배포 → 필요하면 지정 큐로 먼저 검증 → Redrive |
| Redrive 후 멱등성 미고려 | 새 `messageID` · `enqueueTime`으로 재유입되어 중복 처리 가능 | 처리 로직을 멱등하게(업무 키 기반 dedup 등) |
| `RedriveAllowPolicy`를 열어 둠(allowAll) | 아무 소스 큐나 DLQ를 지정할 수 있음 | `byQueue`로 사용할 소스 큐 ARN만(최대 10개) |

### 5-2. Redrive가 실패할 때 확인할 것

공식 트러블슈팅 문서에 정리된 대표 오류는 세 가지다.

- **`AccessDenied` (`Failed to create redrive task. Error code: AccessDenied`)** — DLQ에 `sqs:StartMessageMoveTask` · `ReceiveMessage` · `DeleteMessage` · `GetQueueAttributes`, 도착지 큐에 `sqs:SendMessage`가 필요하다. DLQ나 원본 큐가 암호화돼 있으면 `kms:Decrypt`, 도착지 큐가 암호화돼 있으면 `kms:GenerateDataKey` · `kms:Decrypt`까지 확인한다.
- **`CouldNotDetermineMessageSource`** — DLQ에 `SendMessage`로 직접 넣은 메시지가 있거나, SNS · Lambda의 DLQ로 설정된 큐인 경우다. 이때는 **지정 큐(custom destination)**를 선택해 도착지 큐 ARN을 직접 입력한다.
- **`NonExistentQueue`** — 원본 소스 큐가 삭제됐거나 존재하지 않는 경우다. 도착지 큐를 직접 지정해 해결한다.

그 밖에, 태스크가 이미 `RUNNING`이면 같은 DLQ에 새 태스크를 시작할 수 없다(큐당 활성 태스크 1개). `list-message-move-tasks`로 상태를 확인한다.

### 5-3. DLQ 대응 절차

1. **알림 수신** — SNS 알림으로 DLQ 적재를 인지한다.
2. **메시지 확인** — DLQ의 `ApproximateNumberOfMessagesVisible`과 샘플 메시지(콘솔 또는 `receive-message`), Lambda의 CloudWatch Logs에서 예외 내용을 확인한다.
3. **원인 분류** — (a) 코드 버그·스키마 불일치 → 수정 후 배포, (b) 일시적 외부 장애 → 코드/타임아웃·재시도 조정, (c) 잘못된 입력 데이터 → 정상 메시지와 분리해 별도 처리.
4. **(선택) 지정 큐로 먼저 검증** — 원본 큐로 바로 넣기 부담스러우면 같은 타입의 지정 큐로 Redrive해 확인한 뒤 본 처리.
5. **Redrive 실행** — `start-message-move-task`로 낮은 속도(예: 50 msg/s)부터 시작하고, `list-message-move-tasks`로 진행을 본다.
6. **재처리 확인** — 원본 큐의 `ApproximateNumberOfMessagesVisible` · DLQ의 `ApproximateNumberOfMessagesVisible`(0으로 수렴) · Lambda 오류 지표를 함께 본다.
7. **정리** — 필요한 조치(알람 액션 복구, 임시 지정 큐 정리) 후, 같은 유형의 재발을 막을 코드·알람·`maxReceiveCount`를 조정한다.

## 6. 적용 체크리스트

1. 원본 큐와 **같은 계정 · 같은 리전 · 같은 타입**의 DLQ를 먼저 만든다.
2. DLQ의 `MessageRetentionPeriod`를 원본 큐보다 길게(최대 14일) 잡는다.
3. 원본 큐의 `RedrivePolicy`에 `deadLetterTargetArn`과 `maxReceiveCount`(최소 5부터)를 설정한다.
4. DLQ의 `RedriveAllowPolicy`를 `byQueue`로 좁혀 허용할 소스 큐만 나열한다.
5. 가시성 타임아웃을 **6 × 함수 타임아웃 + 배치 윈도우** 이상으로 맞춘다.
6. 이벤트 소스 매핑에 `ReportBatchItemFailures`를 켜고, 핸들러가 실패 `messageId`만 반환하는지 확인한다(FIFO는 첫 실패에서 중단).
7. Lambda 실행 역할에 `AWSLambdaSQSQueueExecutionRole`을 붙이고, 암호화된 큐라면 `kms:Decrypt`를 추가한다.
8. DLQ의 `ApproximateNumberOfMessagesVisible`에 CloudWatch Alarm(`evaluation_periods` ≥ 2, `treat_missing_data = notBreaching`)을 걸어 SNS로 알림을 보낸다.
9. Redrive 실행 역할에 필요한 SQS · KMS 권한을 준비하고, `start-message-move-task` → `list-message-move-tasks`로 진행을 확인한다.
10. 재처리 로직이 멱등한지 확인한다(Redrive 시 새 `messageID` · `enqueueTime`).

## 정리

- SQS + Lambda에서 DLQ는 "실패하면 다시 처리"의 끝을 만든다. `maxReceiveCount`를 넘긴 메시지를 격리해 정상 메시지와 비용을 보호한다.
- 공식 문서 기준 핵심 수치는 **가시성 타임아웃 ≥ 6 × 함수 타임아웃(+ 배치 윈도우)**, **`maxReceiveCount` ≥ 5**, **보존 기간 최대 14일(DLQ는 원본보다 길게)**, **Redrive 최대 500 msg/s · 태스크 36시간 · 큐당 1개 · 계정당 100개**다.
- 부분 실패 보고(`ReportBatchItemFailures`)를 켜고 핸들러가 실패한 `messageId`만 반환해야 성공한 메시지가 재처리되지 않는다. FIFO는 첫 실패에서 멈추고 남은 메시지를 함께 반환한다.
- DLQ 모니터링은 `ApproximateNumberOfMessagesVisible`로 하고, `NumberOfMessagesSent`는 자동 DLQ 이동을 잡지 못한다는 점을 기억하자.
- Redrive는 원인을 고친 뒤 낮은 속도부터. 필터링·수정은 안 되고, 보존 기간이 리셋되며 새 `messageID`가 붙으므로 멱등성을 확인한다.

## 참고

- Amazon SQS Developer Guide, Using dead-letter queues in Amazon SQS: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html
- Amazon SQS Developer Guide, Configure a dead-letter queue using the Amazon SQS console: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-dead-letter-queue.html
- Amazon SQS Developer Guide, Learn how to configure a dead-letter queue redrive in Amazon SQS: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-dead-letter-queue-redrive.html
- Amazon SQS Developer Guide, Troubleshoot Amazon SQS dead-letter queue and DLQ redrive issues: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/troubleshooting-dlq-redrive.html
- Amazon SQS Developer Guide, Amazon SQS visibility timeout: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html
- Amazon SQS Developer Guide, Amazon SQS message quotas: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html
- Amazon SQS Developer Guide, Available CloudWatch metrics for Amazon SQS: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-available-cloudwatch-metrics.html
- Amazon SQS Developer Guide, Creating alarms for dead-letter queues using Amazon CloudWatch: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/dead-letter-queues-alarms-cloudwatch.html
- Amazon SQS Developer Guide, Encryption at rest in Amazon SQS: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-server-side-encryption.html
- Amazon SQS Developer Guide, Amazon SQS Key management: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-key-management.html
- Amazon SQS API Reference, StartMessageMoveTask: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_StartMessageMoveTask.html
- Amazon SQS API Reference, ListMessageMoveTasks: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_ListMessageMoveTasks.html
- Amazon SQS API Reference, CancelMessageMoveTask: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_CancelMessageMoveTask.html
- Amazon SQS API Reference, SetQueueAttributes (RedrivePolicy · RedriveAllowPolicy): https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_SetQueueAttributes.html
- AWS Lambda Developer Guide, Using Lambda with Amazon SQS: https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html
- AWS Lambda Developer Guide, Creating and configuring an Amazon SQS event source mapping: https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-configure.html
- AWS Lambda Developer Guide, Handling errors for an SQS event source in Lambda: https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html
- AWS Lambda Developer Guide, Lambda parameters for Amazon SQS event source mappings: https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-parameters.html
- AWS Lambda Developer Guide, Configuring scaling behavior for SQS event source mappings: https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-scaling.html
- AWS Prescriptive Guidance, Best practices for implementing partial batch responses: https://docs.aws.amazon.com/prescriptive-guidance/latest/lambda-event-filtering-partial-batch-responses-for-sqs/best-practices-partial-batch-responses.html
- AWS Managed Policy Reference, AWSLambdaSQSQueueExecutionRole: https://docs.aws.amazon.com/aws-managed-policy/latest/reference/AWSLambdaSQSQueueExecutionRole.html
- Terraform Registry, aws_sqs_queue: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/sqs_queue
- Terraform Registry, aws_sqs_queue_redrive_policy: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/sqs_queue_redrive_policy
- Terraform Registry, aws_sqs_queue_redrive_allow_policy: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/sqs_queue_redrive_allow_policy
- Terraform Registry, aws_lambda_event_source_mapping: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/lambda_event_source_mapping
- Terraform Registry, aws_cloudwatch_metric_alarm: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/cloudwatch_metric_alarm
