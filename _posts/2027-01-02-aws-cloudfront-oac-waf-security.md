---
layout: post
title: "Amazon CloudFront OAC와 AWS WAF 실무 가이드 — 퍼블릭 S3 없이 정적 웹·API 안전하게 배포하기"
date: 2027-01-02 10:46:00 +0900
categories: [AWS, CDN, Security, Operations]
tags: [AWS, CloudFront, OAC, OAI, S3, KMS, AWS WAF, WAFv2, Managed Rule Group, Rate-based Rule, Response Headers Policy, HSTS, CSP, CloudFront Functions, SPA, Invalidation, Terraform]
description: "퍼블릭 S3 버킷과 레거시 OAI를 OAC(Origin Access Control)로 바꾸는 방법부터 S3 버킷 정책의 AWS:SourceArn 조건, SSE-KMS 키 정책, us-east-1에 만들어야 하는 CloudFront용 AWS WAF v2(관리형 규칙 그룹·Rate-based 규칙·Count 모드), CloudFront Response Headers Policy 보안 헤더, SPA 라우팅(CloudFront Functions vs Custom Error Response), 캐시 무효화 비용, 한국 엣지 기준 CloudFront·AWS WAF 최신 요금(2027-02-01 WAF 요금 개편 포함)과 Terraform 예시까지 공식 AWS 문서와 Price List API 기준으로 정리합니다."
---

## 들어가며

정적 사이트를 Amazon S3 + Amazon CloudFront로 배포할 때 가장 흔히 보는 구성은 **S3 버킷을 퍼블릭으로 열고 CloudFront를 앞에 두는 것**이다. 동작은 하지만, 이 구조에서는 누구든 S3 객체 URL로 원본을 직접 내려받을 수 있어 CloudFront 캐시·AWS WAF·보안 헤더·접근 로그를 모두 우회한다. 버킷 정책만 잘못 열려도 원본 트래픽이 그대로 과금으로 이어진다.

그렇다고 레거시 **OAI(Origin Access Identity)** 를 그대로 쓰기에도 요즘은 제약이 크다. SSE-KMS로 암호화한 객체를 복호화하지 못하고, `PUT`·`POST`·`DELETE` 같은 동적 요청을 S3에 보낼 수 없으며, 신규·옵트인 리전의 버킷을 지원하지 않는다. 그래서 AWS가 권장하는 현재 표준은 **OAC(Origin Access Control)** 다.

![CloudFront OAC와 AWS WAF 아키텍처 — Before/After](/assets/images/2027-01-02-aws-cloudfront-oac-waf-security/cloudfront-oac-waf-architecture.png)

이 글은 **2027년 1월 2일 기준 공식 AWS 문서**와 **2026-12-18에 발행된 AWS Price List API의 CloudFront 요금**(`publicationDate` 2026-12-18T17:53:04Z), **2027-01-02에 확인한 AWS WAF 요금 페이지**를 기준으로 정리한다. AWS WAF는 **2027-02-01부터 요금 모델이 바뀌므로**, 두 기준을 나눠서 적었다. 세금·약정 할인·Savings Bundle은 반영하지 않았고, 확인하지 않은 수치는 넣지 않았다.

> 이 글의 다이어그램 번호 **Ⓐ~Ⓑ(Before)** 와 **①~⑦(After)** 는 아래 2번 절의 목록과 1:1로 대응한다.

## 1. 왜 퍼블릭 S3나 OAI 대신 OAC인가

### 1-1. 퍼블릭 S3 버킷에서 생기는 문제

- **원본 우회** — 버킷 정책에 `"Principal": "*"`가 있거나 객체 ACL이 공개면, `https://버킷이름.s3.ap-northeast-2.amazonaws.com/...` URL로 CloudFront를 건너뛰고 누구나 객체를 내려받는다. CloudFront에 붙인 AWS WAF, Response Headers Policy, 캐시, 접근 로그가 전부 무력해진다.
- **비용·가용성 위험** — 우회 트래픽은 CloudFront가 아니라 S3에서 직접 나가므로 WAF·Shield 보호 밖이다. 객체 URL이 퍼지면 원치 않는 대역폭·요청 과금이 S3에서 발생한다.
- **실수하기 쉬운 정책** — 정적 사이트 안내 문서를 따라 `"Principal": "*"`에 `s3:GetObject`를 열어 두면 그 순간 버킷은 퍼블릭이다. S3 Block Public Access의 4개 설정을 모두 켜 두면 이런 실수를 정책 수준에서 막을 수 있다.

### 1-2. OAC vs 레거시 OAI 비교

아래 내용은 CloudFront 문서 *Restrict access to an Amazon S3 origin*과 *Use an origin access identity (legacy, not recommended)*에서 확인한 그대로다.

| 항목 | 레거시 OAI (Origin Access Identity) | OAC (Origin Access Control) — 권장 |
| --- | --- | --- |
| 도입 시점·권장 여부 | 오래된 방식. AWS 문서가 "legacy, not recommended"로 표기 | 현재 권장 방식. 콘솔 기본값도 OAC |
| 버킷 정책 Principal | OAI ARN<br>`arn:aws:iam::cloudfront:user/CloudFront Origin Access Identity <ID>` | 서비스 주체<br>`cloudfront.amazonaws.com` |
| 버킷 정책 조건 | 없음(Principal 자체가 OAI) | **`AWS:SourceArn`으로 특정 배포에 한정** |
| 서명 방식 | OAI 별도 자격 증명 | **SigV4 서명**. `SigningBehavior = always` 권장 |
| 지원 리전 | 옵트인 리전, 2023년 1월 이후 출시 신규 리전 미지원 | **모든 AWS 리전의 S3 버킷**(2022년 12월 이후 옵트인 리전 포함) |
| SSE-KMS 암호화 객체 | 미지원 | **지원**(KMS 키 정책에 CloudFront 서비스 주체 허용 필요) |
| HTTP 메서드 | 사실상 읽기(`GET`/`HEAD`)용. `PUT`/`POST`/`DELETE` 미지원 | **`PUT`·`POST`·`DELETE` 등 동적 요청 지원** |
| S3 website 엔드포인트 | 사용 불가(커스텀 오리진으로만) | 사용 불가 — **REST 리전 엔드포인트**를 오리진으로 사용 |
| Object Ownership | ACL 기반 가능(권장 안 함) | **Bucket owner enforced** 필요(기본값). ACL이 필요하면 Bucket owner preferred |
| CloudFront→S3 HTTPS | 별도 설정 필요 | `always` 서명 시 항상 HTTPS |

핵심 차이는 **권한을 "배포 하나"에 묶을 수 있느냐**다. OAC는 버킷 정책의 `Condition`에 배포 ARN을 넣기 때문에, 같은 계정의 다른 배포나 다른 경로로는 접근할 수 없다. OAI는 Principal이 OAI 자체라서 OAI가 붙은 모든 배포가 같은 버킷에 접근할 수 있고, 버킷 정책에 `AWS:SourceArn` 조건을 걸 수 없다.

> **참고** — OAC를 쓸 때 S3 오리진은 **일반 S3 버킷의 REST 엔드포인트**여야 한다. S3 정적 웹사이트 호스팅 엔드포인트를 오리진으로 쓰면 OAC(와 OAI)를 붙일 수 없다. CloudFront 콘솔에서 버킷을 고르면 자동으로 리전 도메인(`버킷.s3.리전.amazonaws.com`)이 오리진 도메인으로 설정된다. 또 OAC는 Lambda@Edge를 통한 오리진 리다이렉트를 지원하지 않는다.

### 1-3. OAI에서 OAC로 무중단 전환

CloudFront 문서가 안내하는 순서는 간단하다. **먼저 버킷 정책에 OAC용 문과 기존 OAI용 문을 함께 두고, 배포를 OAC로 바꾼 뒤, 배포가 완전히 전파되면 OAI 문을 지운다.**

1. 버킷 정책에 `cloudfront.amazonaws.com` + `AWS:SourceArn` 문(1-4 예시)을 **추가**한다. 기존 OAI 문은 그대로 둔다.
2. CloudFront에서 OAC를 만들고(Origin type `S3`, 서명 동작 `Sign requests (recommended)`), 배포의 오리진 편집에서 **Origin access control settings**를 선택해 OAC를 연결한다. 이때 기존 `OriginAccessIdentity`(OAI) 연결은 제거한다.
3. 배포 상태가 **Deployed**가 될 때까지 기다린다.
4. 버킷 정책에서 OAI용 문(`arn:aws:iam::cloudfront:user/CloudFront Origin Access Identity ...`)을 제거한다.
5. S3 객체 URL로 직접 접근해 **403**이 나는지 확인한다.

### 1-4. OAC용 S3 버킷 정책 + Block Public Access

공식 문서의 읽기 전용 예시는 다음과 같다. 계정 ID(`111122223333`)와 배포 ID(`E...`)만 실제 값으로 바꾸면 된다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowCloudFrontServicePrincipalReadOnly",
      "Effect": "Allow",
      "Principal": {
        "Service": "cloudfront.amazonaws.com"
      },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::my-static-site-2027/*",
      "Condition": {
        "StringEquals": {
          "AWS:SourceArn": "arn:aws:cloudfront::111122223333:distribution/E1234567890ABC"
        }
      }
    }
  ]
}
```

- **Block Public Access는 그대로 켜 둔다.** S3 콘솔의 *Block all public access*는 `BlockPublicAcls`, `IgnorePublicAcls`, `BlockPublicPolicy`, `RestrictPublicBuckets` 4개 설정이다. AWS는 계정과 버킷 모두에서 4개를 다 켜는 것을 권장하며(Security Hub S3.8), 이 설정은 퍼블릭을 허용하는 ACL·버킷 정책보다 우선 적용된다. OAC는 `cloudfront.amazonaws.com` 서비스 주체에만 허용하는 정책이므로 Block Public Access를 켠 상태에서도 동작한다.
- **`AWS:SourceArn` 조건은 필수에 가깝다.** 이 조건이 없으면 계정의 *아무* CloudFront 배포나 `cloudfront.amazonaws.com`을 이용할 수 있는 다른 경로에 버킷이 열린다.
- **쓰기 API가 필요하면** `Action`에 `s3:PutObject`(삭제까지면 `s3:DeleteObject`)를 추가하고, 해당 경로는 캐시를 끈 별도 캐시 동작으로 분리한다. 정적 사이트 읽기만 한다면 `s3:GetObject`만 허용한다.
- **`s3:ListBucket`은 넣지 않는다.** OAC 읽기 전용 구성에서 ListBucket이 없으면, 존재하지 않는 객체 요청에 S3가 404 대신 **403 AccessDenied**를 돌려준다. 이 동작이 SPA 라우팅(6번 절)과 얽히는 지점이다.

### 1-5. SSE-KMS로 암호화했다면 KMS 키 정책도 필요하다

OAC가 SSE-KMS를 지원한다고 해서 버킷 정책만 쓰면 되는 것은 아니다. CloudFront가 객체를 복호화할 수 있도록 **KMS 키 정책**에 CloudFront 서비스 주체를 허용해야 한다. 공식 문서 예시는 다음과 같다.

```json
{
  "Sid": "AllowCloudFrontServicePrincipalSSE-KMS",
  "Effect": "Allow",
  "Principal": {
    "Service": [
      "cloudfront.amazonaws.com"
    ]
  },
  "Action": [
    "kms:Decrypt",
    "kms:Encrypt",
    "kms:GenerateDataKey*"
  ],
  "Resource": "*",
  "Condition": {
    "StringEquals": {
      "AWS:SourceArn": "arn:aws:cloudfront::111122223333:distribution/E1234567890ABC"
    }
  }
}
```

- **읽기 전용 정적 사이트면 `kms:Decrypt`만으로 충분하다.** `kms:Encrypt`·`kms:GenerateDataKey*`는 CloudFront를 통해 업로드(`PUT`)까지 할 때 필요하다.
- KMS 키 정책에서 `"Resource": "*"`는 **그 키 자체**를 뜻한다(키 정책 문법). 다른 키까지 허용하는 것이 아니다.
- **S3 Bucket Keys**를 함께 켜면 S3가 KMS 호출을 묶어 주므로 KMS 요청 횟수와 지연을 줄일 수 있다. CloudFront 캐시에 한 번 올라간 객체는 이후 엣지에서 바로 응답하므로 KMS 호출도 줄어든다.
- 키 정책에도 `AWS:SourceArn` 조건을 넣어 해당 배포만 쓸 수 있게 제한한다.

## 2. 전체 구조 — Before(Ⓐ~Ⓑ) → After(①~⑦)

다이어그램 왼쪽은 퍼블릭 S3·레거시 OAI 구성의 문제, 오른쪽은 OAC + AWS WAF + 보안 헤더 구성의 흐름이다.

**Before — 퍼블릭 S3 · 레거시 OAI**

- **Ⓐ 직접 접근 경로** — 버킷이 퍼블릭이면 사용자가 CloudFront를 거치지 않고 S3 객체 URL로 원본을 바로 내려받는다. CloudFront 캐시·AWS WAF·보안 헤더·접근 로그를 모두 우회하고, 트래픽 급증도 통제하기 어렵다.
- **Ⓑ 레거시 OAI의 제약** — OAI는 SSE-KMS 객체를 복호화하지 못하고, `PUT`/`POST`/`DELETE` 같은 동적 요청을 S3에 보낼 수 없으며, 신규·옵트인 리전의 버킷을 지원하지 않는다. 버킷 정책도 L7 공격을 막는 WAF 없이 열려 있기 쉽다.

**After — OAC + AWS WAF + 보안 헤더**

1. **① Route 53 · HTTPS** — Viewer가 `www.example.com`으로 요청하면 Route 53 A/AAAA 별칭 레코드가 CloudFront 배포로 연결한다. Viewer → CloudFront 구간은 HTTPS로 강제(`redirect-to-https`)한다.
2. **② AWS WAF 평가** — CloudFront 엣지에 붙은 Web ACL(`scope = CLOUDFRONT`, **us-east-1**)이 요청을 먼저 검사한다. 관리형 규칙 그룹(Common·KnownBadInputs·IPReputation)과 Rate-based 규칙으로 악성 입력·봇 IP·과도한 요청을 차단한다. 이 평가는 **캐시 적중 요청에도** 적용된다.
3. **③ CloudFront Functions(SPA rewrite)** — `viewer-request` 단계에서 확장자가 없거나 `/`로 끝나는 경로를 `/index.html`로 rewrite한다. 정적 자산(`.js`, `.css`, `.png`)은 그대로 통과시키고, S3에 객체가 없는 SPA 딥링크만 `index.html`을 받게 한다.
4. **④ OAC SigV4 서명 요청** — 캐시에 없으면 CloudFront가 OAC로 요청에 SigV4 서명을 붙여 S3의 **리전 REST 엔드포인트**로 HTTPS 요청을 보낸다.
5. **⑤ S3 버킷 정책 검증** — S3는 버킷 정책의 `Principal: cloudfront.amazonaws.com`과 `Condition: AWS:SourceArn = 이 배포 ARN`을 확인한 뒤 `s3:GetObject`를 허용한다. Block Public Access 4개 설정은 계속 켜져 있고, 객체 URL 직접 요청은 403이다.
6. **⑥ SSE-KMS 복호화** — 객체가 SSE-KMS로 암호화돼 있으면 S3가 KMS에 복호화를 요청한다. KMS 키 정책의 `cloudfront.amazonaws.com` + `AWS:SourceArn` 조건이 이 배포만 허용한다.
7. **⑦ Response Headers Policy 적용** — CloudFront가 Viewer로 응답을 보낼 때 HSTS, `X-Content-Type-Options: nosniff`, `X-Frame-Options`, `Referrer-Policy`, CSP 같은 보안 헤더를 붙인다. 이 정책은 오리진 응답뿐 아니라 캐시 응답에도 적용된다.

## 3. 핵심 설정 1 — 비공개 S3 + OAC + KMS

### 3-1. OAC 만들기 (콘솔 기준)

1. CloudFront 콘솔 → **Origin access** → **Create control setting**.
2. 이름(예: `site-s3-oac`)과 설명을 입력한다.
3. **Settings**는 기본값 **Sign requests (recommended)** 를 그대로 둔다(API로는 `SigningBehavior: always`). 이 설정이어야 CloudFront→S3 구간이 항상 SigV4 서명 + HTTPS가 된다.
4. **Origin type**은 `S3`를 고른다.
5. 배포의 **Origins** 탭에서 S3 오리진을 편집해 **Origin access control settings**를 선택하고 만든 OAC를 고른다.
6. 버킷 정책은 1-4의 JSON으로 직접 넣는다. 콘솔이 자동으로 정책을 써 주기도 하지만, 조건(`AWS:SourceArn`)과 Action을 눈으로 확인하고 관리하는 편이 안전하다.

서명 동작(`SigningBehavior`)은 세 가지가 있다. 특별한 이유가 없으면 `always`를 쓴다.

| 값 | 콘솔 이름 | 동작 |
| --- | --- | --- |
| `always` (권장) | Sign requests (recommended) | 모든 S3 요청을 CloudFront가 서명. 항상 HTTPS |
| `no-override` | Do not override authorization header | Viewer 요청에 `Authorization` 헤더가 없을 때만 서명. 있으면 그 헤더를 전달(캐시 정책에 `Authorization` 헤더 포함 필요) |
| `never` | Do not sign requests | OAC 기능을 끔. 버킷이 퍼블릭이어야 동작 |

### 3-2. 버킷 설정에서 놓치기 쉬운 것

- **Object Ownership: Bucket owner enforced** — 새 버킷의 기본값이다. OAC를 쓸 때 ACL이 활성화돼 있으면 안 된다. ACL이 꼭 필요하면 `Bucket owner preferred`로 두라고 문서는 안내한다.
- **Block Public Access 4개 모두 ON** — `BlockPublicAcls`, `IgnorePublicAcls`, `BlockPublicPolicy`, `RestrictPublicBuckets`. 버킷과 계정 양쪽에서 켜는 것을 권장한다.
- **오리진 도메인은 리전 REST 엔드포인트** — S3 website 엔드포인트가 아니다. CloudFront가 보여 주는 `버킷.s3.ap-northeast-2.amazonaws.com`을 쓴다.
- **검증** — 브라우저나 `curl`로 `https://버킷.s3.ap-northeast-2.amazonaws.com/index.html`을 요청해 403이 나는지, `https://www.example.com/`은 200인지 확인한다. AWS IAM Access Analyzer for S3로 퍼블릭 접근 가능한 버킷이 없는지도 점검한다.

## 4. 핵심 설정 2 — AWS WAF v2 연결과 규칙 설계

### 4-1. 가장 큰 함정: CloudFront용 Web ACL은 반드시 us-east-1

CloudFront는 글로벌 서비스이고, AWS WAF 문서는 이렇게 못 박는다.

> Web ACL과 그 안에서 쓰는 AWS WAF 리소스(규칙 그룹, IP 집합, 정규식 패턴 집합)는 연결할 리소스와 같은 리전에 있어야 한다. **Amazon CloudFront 배포의 경우 이 리전은 US East (N. Virginia), 즉 us-east-1이다.**

- 콘솔의 **Global (CloudFront)** 선택은 us-east-1과 같다.
- API·CLI에서는 `--scope=CLOUDFRONT --region=us-east-1`로 호출한다.
- **Terraform에서는 `provider "aws" { alias = "us_east_1" region = "us-east-1" }`을 따로 두고** Web ACL·로그 그룹을 그 provider로 만든 뒤, CloudFront 배포의 `web_acl_id`에 그 ARN을 넘긴다. 서울 리전(`ap-northeast-2`)에 만든 Web ACL은 CloudFront에 연결할 수 없다.
- Web ACL 하나를 여러 CloudFront 배포에 연결할 수 있고, 한 배포에는 Web ACL 하나만 연결할 수 있다. CloudFront에 연결한 Web ACL은 다른 리소스 유형(ALB·API Gateway 등)에는 연결할 수 없다. CloudFront 쪽 기본 할당량은 Web ACL당 배포 100개, 계정당 Web ACL WCU 상한은 5,000(고정)이다.
- **one-click protection** — CloudFront 콘솔에서 배포를 만들거나 보안 대시보드에서 WAF를 켜면, AWS가 권장 규칙(Amazon 위협 인텔리전스 IP 차단, OWASP Top 10 대응, 취약 경로 탐색 차단)으로 Web ACL을 만들어 us-east-1에 붙여 준다. 빠르게 시작할 때 쓸 수 있지만, 운영에서는 규칙과 `Count`/`Block` 동작을 직접 확인하는 편이 낫다.

### 4-2. 추천 규칙 구성과 WCU

관리형 규칙 그룹은 *최신 정적 버전* 기준 WCU다. 버전을 고정하지 않으면 AWS가 갱신한 기본 버전을 따라간다.

| 규칙 | WCU | 역할 | 주의점 |
| --- | ---: | --- | --- |
| `AWSManagedRulesCommonRuleSet` | 700 | OWASP Top 10 계열(XSS·LFI·RFI·SSRF 등)과 크기 제한 등 일반 웹 보호 | `SizeRestrictions_BODY`가 **8 KB 초과 본문을 차단**, `NoUserAgent_HEADER`가 User-Agent 없는 요청을 차단 |
| `AWSManagedRulesKnownBadInputsRuleSet` | 200 | Log4j·Java 역직렬화 등 알려진 취약 입력·공격 패턴 차단 | 일부 신규 CVE 룰은 기본 동작이 `Count`일 수 있음(룰별 확인) |
| `AWSManagedRulesAmazonIpReputationList` | 25 | Amazon 내부 위협 인텔리전스 기반 악성 IP 차단 | `AWSManagedIPDDoSList` 룰은 기본 동작이 `Count` |
| `AWSManagedRulesAnonymousIpList` | 50 | VPN·프록시·Tor·호스팅 제공자 IP 차단 | 정상적인 VPN 사용자도 차단될 수 있어 필요할 때만, 먼저 `Count`로 관찰 |
| `AWSManagedRulesAdminProtectionRuleSet` | 100 | 관리자 페이지·경로 탐색 차단 | 관리 페이지가 없으면 굳이 넣지 않아도 됨 |
| Rate-based rule (IP 기준) | 2 | 같은 IP의 과도한 요청 제한 | 기본 5분(300초) 창. 커스텀 집계 키를 쓰면 키당 30 WCU 추가 |

- 위 구성을 다 넣으면 WCU 합계는 **927**(Common 700 + KnownBadInputs 200 + IPReputation 25 + Rate 2)이다. 현재 기본 할당량 1,500 WCU 안에 넉넉히 들어가고, 2027-02-01 이후에는 Web ACL당 2,500 WCU까지 포함된다.
- **Rate-based rule 세부** — 평가 창(Evaluation window)은 60·120·300·600초(기본 300초) 중 고른다. 한도(Limit) 최솟값은 10, 예를 들어 `2000`이면 IP당 5분에 2,000회를 넘는 요청부터 규칙 동작이 적용된다. AWS WAF는 약 10초마다 레이트를 검사하며 **정확한 한도를 보장하지는 않는다**. `Allow` 동작은 쓸 수 없고, 설정을 바꾸면 카운트가 초기화돼 최대 1분 정도 제한이 멈출 수 있다. IP만 집계하면 `GetRateBasedStatementManagedKeys` API로 현재 제한 중인 IP 목록을 조회할 수 있다.
- **CloudFront에서 WAF가 보는 IP** — AWS WAF는 기본적으로 요청 출발지(뷰어)의 IP를 본다. 별도 프록시·LB를 거치는 요청이 아니면 `X-Forwarded-For` 설정은 필요 없다.

### 4-3. 오탐을 줄이는 순서 — Count 먼저, 그다음 Block

WAF를 켜자마자 `Block`부터 하면 정상 트래픽이 막힌다. 특히 API를 같이 서빙하는 배포에서는 다음이 자주 걸린다.

- **`SizeRestrictions_BODY`(8 KB)** — 이미지·문서 업로드, 큰 JSON 요청이 차단된다. CloudFront는 WAF가 검사할 수 있는 본문 크기가 기본 16 KB(최대 64 KB까지 설정 가능)이지만, CRS의 이 룰은 별개로 8 KB를 넘으면 막는다. 업로드 경로가 있으면 `rule_action_override`로 이 룰만 `Count`로 바꾸거나 업로드 API 경로에 scope-down을 건다.
- **`NoUserAgent_HEADER`** — 헬스 체크, 모니터링 봇, 간단한 `curl` 호출이 User-Agent 없이 오면 막힌다.
- **관리형 규칙 그룹 전체를 먼저 `Count`** — 콘솔의 규칙 동작을 `Count`로 두거나 Terraform `override_action { count {} }`로 시작해 CloudWatch 지표·샘플 요청을 며칠 관찰한 뒤 `none {}`(규칙 그룹 기본 동작 사용)으로 바꾼다.

**관찰 도구**

- **샘플 요청(Sampled requests)** — 콘솔 Web ACL의 *Sampled requests*에서 최근 요청과 일치한 룰을 본다.
- **CloudWatch 지표** — Web ACL과 규칙별 `AllowedRequests`, `BlockedRequests`, `CountedRequests`를 본다. 관리형 규칙 그룹은 라벨 기반 지표도 발행한다.
- **로깅** — Web ACL 로그를 CloudWatch Logs·S3·Firehose로 보낼 수 있다. 로그 대상 이름은 반드시 **`aws-waf-logs-`** 로 시작해야 하고, Web ACL과 **같은 리전(us-east-1)** 에 있어야 한다. CloudFront 요청 로그(표준 접근 로그)와는 별개이며, WAF 로깅에는 추가 비용이 붙는다.
- **고급 보호** — Bot Control(타깃형), Fraud Control, API Security, AI Security 같은 프리미엄 규칙 그룹은 별도 요금이 붙는다. 2027-02-01 이후 요금에서는 이런 프리미엄 규칙 그룹이 검사한 요청에만 요청당 프리미엄 요금이 붙으므로, **일반 규칙 뒤에 두고 보호할 경로(예: `/login`, `/api/*`)에만 scope-down**하는 것이 비용을 줄이는 방법이다.

> AWS Shield Standard는 CloudFront에 기본 포함되어 추가 비용 없이 L3/L4 DDoS 보호를 제공한다. WAF는 L7 요청 내용을 검사하는 별도 계층이다.

## 5. 핵심 설정 3 — Response Headers Policy로 보안 헤더 붙이기

CloudFront의 **Response Headers Policy**를 캐시 동작에 붙이면, 오리진(S3)이 헤더를 보내지 않아도 CloudFront가 응답에 보안 헤더를 추가한다. 정적 사이트에서 S3에 메타데이터를 일일이 넣지 않아도 되는 장점이 크다.

### 5-1. 관리형 `SecurityHeadersPolicy`의 내용

CloudFront 관리형 정책 `SecurityHeadersPolicy`의 ID는 `67f7725c-6f97-4210-82d7-5512b31e9d03`이고, 추가하는 헤더는 다음과 같다(공식 문서 기준).

| 헤더 | 값 | 오리진 헤더 덮어쓰기(Override) |
| --- | --- | --- |
| `Strict-Transport-Security` | `max-age=31536000` | No |
| `X-Content-Type-Options` | `nosniff` | **Yes** |
| `X-Frame-Options` | `SAMEORIGIN` | No |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | No |
| `X-XSS-Protection` | `1; mode=block` | No |

- `X-Content-Type-Options`만 오리진 응답에 값이 있든 없든 항상 `nosniff`로 덮어쓴다. 나머지는 오리진이 같은 헤더를 보내면 **오리진 값을 그대로 쓴다**(Override No).
- 이 관리형 정책에는 **CSP(Content-Security-Policy)가 없고**, HSTS에도 `includeSubDomains`·`preload`가 없다. 둘 다 필요하면 **커스텀 Response Headers Policy**를 만들어 `security_headers_config`에 직접 넣는다.
- `X-XSS-Protection`은 브라우저에서 사실상 legacy 헤더다. 그래도 그대로 쓸 수 있고, 실질적인 XSS 방어는 CSP로 하는 것이 맞다.

### 5-2. 커스텀 정책에서 자주 넣는 조합

- **HSTS**: `max-age=31536000` 이상, 서브도메인까지 HTTPS면 `includeSubDomains = true`. `preload`는 모든 서브도메인이 HTTPS일 때만 신중히 켠다(한 번 등록하면 되돌리기 어렵다).
- **CSP**: 정적 사이트는 `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'` 정도에서 시작해 실제 리소스에 맞게 조인다. 인라인 스크립트·외부 CDN을 쓰면 그만큼 허용 목록에 넣어야 한다.
- **X-Frame-Options**: 관리형은 `SAMEORIGIN`, 클릭재킹을 완전히 막으려면 `DENY`로 두고 CSP의 `frame-ancestors 'none'`과 맞춘다.
- **추가 헤더**: `Permissions-Policy`, `X-Permitted-Cross-Domain-Policies: none` 등을 `custom_headers_config`로 넣을 수 있다. 응답 헤더 제거가 필요하면 `remove_headers_config`를 쓴다.
- **HTTPS 강제**: HSTS는 HTTPS 응답에서만 의미가 있으므로 캐시 동작의 `viewer_protocol_policy`를 `redirect-to-https`로 둔다.
- **주의** — Response Headers Policy는 응답 종류(200뿐 아니라 오류 응답 등)에 따라 적용 범위가 다를 수 있으므로, 배포 후 `curl -I`로 실제 응답 헤더를 반드시 확인한다.

## 6. SPA 라우팅 — Custom Error Response vs CloudFront Functions

React·Vue·Next.js(정적 export) 같은 SPA는 `/about-us` 같은 클라이언트 라우트를 새로고침하면 S3에 그 경로의 객체가 없어 실패한다. OAC 읽기 전용 정책에는 `s3:ListBucket`이 없으므로 S3는 존재하지 않는 객체에 **404가 아니라 403 AccessDenied**를 돌려준다. AWS 공식 re:Post 답변도 이 점을 명시하고 있다.

### 6-1. 방법 A — Custom Error Response (403/404 → /index.html, 200)

CloudFront 콘솔의 **Error pages**에서 403과 404에 대해 각각:

- Response page path: `/index.html`
- HTTP response code: `200`
- Error caching minimum TTL: `0` (또는 원하는 값)

이 방법은 설정이 간단하고, `index.html` 외에 별도 함수가 필요 없다.

**한계**

- **모든 403/404를 가린다.** 같은 배포에 API나 비공개 경로가 있으면, 실제 권한 오류(403)나 없는 API 경로(404)까지 200 HTML로 바뀐다. API는 별도 캐시 동작·오리진으로 분리하는 것이 안전하다.
- **없는 정적 자산도 HTML로 응답한다.** 예를 들어 `/assets/app.js`가 없으면 200 `index.html`이 내려와 브라우저가 MIME 오류를 낸다.
- **캐시 키**가 원래 경로(`/about-us`)로 남는다. 같은 `index.html`이 경로마다 따로 캐시될 수 있다.
- **Custom Error Response는 400·403·404·405·414·416·500~504** 코드에만 쓸 수 있다. 정적 자산 경로는 캐시 동작을 나눠 오류 매핑을 분리하는 식으로 완화한다.

### 6-2. 방법 B — CloudFront Functions `viewer-request` rewrite (권장)

CloudFront 문서의 SPA 예제처럼, `viewer-request`에서 확장자가 없거나 `/`로 끝나는 URI를 `/index.html`로 바꾸면 된다.

```javascript
function handler(event) {
    var request = event.request;
    var uri = request.uri;

    // API 경로는 건드리지 않는다 (같은 배포에 API를 둘 때)
    if (uri.startsWith('/api/')) {
        return request;
    }

    // 디렉터리 경로이거나 확장자가 없는 SPA 라우트 → index.html
    if (uri.endsWith('/') || !uri.includes('.')) {
        request.uri = '/index.html';
    }

    return request;
}
```

- 정적 자산(`/assets/app.3f9c.js`)은 `.`이 있으므로 그대로 S3로 간다.
- URI가 **캐시 조회 전에** `/index.html`로 바뀌므로, 여러 SPA 라우트가 같은 `/index.html` 캐시 항목을 공유한다.
- **제약** — CloudFront Functions는 요청 본문을 읽을 수 없고, 실행당 네트워크 호출은 최대 1회(함수 코드가 만든 요청에 한함), 함수 크기 최대 10 KB, 메모리 2 MB, 함수는 계정당 100개다. `viewer-request`·`viewer-response`에서 실행된다.
- **비용** — Always Free Tier에 월 2,000,000회 호출이 포함되고, 그 이상은 100만 회당 `$0.10`이다.
- **API를 같은 배포에 둔다면** `/api/*`를 별도 캐시 동작(오리진)으로 보내거나, 위 코드처럼 함수에서 `/api/`를 예외 처리한다. 이 예외가 없으면 모든 API GET 경로가 `/index.html`로 바뀐다.
- **권장 조합** — SPA는 CloudFront Functions rewrite를 쓰고, 진짜 404 페이지가 필요하면 별도 오류 문서나 `404.html`을 두는 정도로 정리한다. Custom Error Response를 쓰더라도 403과 404를 둘 다 매핑해야 OAC 환경에서 빠지는 경로가 없다.

> 기본 문서(Default root object)는 `index.html`로 설정한다. 그래야 `https://www.example.com/` 요청이 `index.html`을 받는다.

## 7. 캐시 무효화(Invalidation) 비용과 운영 팁

### 7-1. 요금과 할당량

- **월 1,000개 경로까지 무료**, 초과분은 경로당 `$0.005`다. 무료 1,000개는 **한 AWS 계정의 모든 배포를 합쳐서** 센다(배포별이 아니다). 예를 들어 배포 3개에 각각 600개씩 넣으면 합계 1,800개 중 800개가 과금된다.
- **와일드카드(`*`)는 하나의 경로로 계산**된다. `/images/*`로 수천 개 파일을 무효화해도 경로 1개다. 단, `*`는 **경로의 마지막 글자**여야 하며 중간의 `*`는 문자 그대로 취급된다. 태그 기반 무효화(`#tag`)도 1개 경로로 계산되며 같은 1,000개 무료 한도를 공유한다.
- **할당량** — 초당 경로·태그 150개, 초당 와일드카드 무효화 1개, 진행 중인 무효화에서 와일드카드를 제외한 파일 최대 3,000개, 활성 와일드카드 무효화 최대 15개다.
- 무효화 요청은 제출 후 몇 초 안에 모든 엣지로 전파되기 시작하며 **취소할 수 없다**. 경로를 잘못 넣으면 그대로 과금·반영된다.

### 7-2. 운영 팁

- **JS·CSS·이미지는 파일명에 해시를 넣고 길게 캐시**한다(예: `app.3f9c2a.js`, `Cache-Control: public, max-age=31536000, immutable`). 배포할 때 파일 이름이 바뀌므로 무효화가 필요 없다.
- **`index.html`은 짧게 캐시**한다(예: `max-age=60`, 필요하면 `stale-while-revalidate`). 새 배포 직후에는 `index.html`만 무효화하면 새 자산 해시를 참조하므로, `/index.html` 한두 경로만 쓰면 무료 한도 안에서 끝난다.
- **`CachingOptimized` 관리형 캐시 정책의 함정** — 이 정책의 최소 TTL은 1초라서, 오리진이 `Cache-Control: no-cache`·`no-store`·`private`를 보내도 최소 1초 동안은 캐시된다. `no-store`를 그대로 존중받아야 하는 응답이면 최소 TTL이 0인 커스텀 캐시 정책이나 `UseOriginCacheControlHeaders`(최소 TTL 0)를 쓴다.
- **자주 바뀌는 콘텐츠가 많으면** 버저닝과 짧은 TTL을 먼저 조합하고, 무효화는 `/*` 대신 꼭 필요한 경로만 지정한다.
- **CLI 예시**

```bash
# 배포 직후 index.html만 무효화 (경로 1개)
aws cloudfront create-invalidation \
  --distribution-id E1234567890ABC \
  --paths "/index.html" "/"

# 와일드카드는 반드시 따옴표로 감싼다 (*는 경로 끝에만)
aws cloudfront create-invalidation \
  --distribution-id E1234567890ABC \
  --paths "/assets/*"

# 무효화 상태 확인
aws cloudfront get-invalidation \
  --distribution-id E1234567890ABC \
  --id I2J0I21JJC21J
```

## 8. 비용 요약 — 2027-01-02 기준

### 8-1. Amazon CloudFront (한국 엣지 기준)

AWS Price List API의 AmazonCloudFront 오퍼(`publicationDate` 2026-12-18T17:53:04Z)와 CloudFront 요금 페이지(2027-01-02 확인)에서 확인한 공개 목록 요금이다. 한국은 요금 구간상 **홍콩·인도네시아·필리핀·싱가포르·한국·대만·태국·말레이시아·베트남** 그룹에 속한다.

**Always Free Tier (매월)**

- 데이터 전송량 1 TB
- HTTP/HTTPS 요청 10,000,000건
- CloudFront Functions 호출 2,000,000건
- CloudFront KeyValueStore 읽기 2,000,000건
- Distribution Tenant 10개, SSL 인증서 무료

**데이터 전송량 (인터넷 → 뷰어, 한국 그룹)**

| 구간 | 단가 |
| --- | --- |
| 첫 1 TB | 무료 |
| 다음 9 TB | `$0.120` / GB |
| 다음 40 TB | `$0.100` / GB |
| 다음 100 TB | `$0.095` / GB |
| 다음 350 TB | `$0.090` / GB |
| 다음 524 TB | `$0.080` / GB |
| 다음 4 PB | `$0.070` / GB |
| 5 PB 초과 | `$0.060` / GB |

- **오리진이 AWS 서비스(S3·EC2·ELB 등)면 오리진 → CloudFront 전송은 무료**다. CloudFront → 오리진 방향(POST·PUT 등)은 한국 그룹 `$0.060` / GB다.
- **요청 요금 (모든 HTTP 메서드, 10,000건당)** — 첫 10,000,000건 무료. HTTP `$0.0090`, **HTTPS `$0.0120`**.
- **무효화** — 월 1,000 경로 무료, 이후 경로당 `$0.005`.
- **CloudFront Functions** — 월 2,000,000회 무료, 이후 100만 회당 `$0.10`.
- **Price Class** — 한국 엣지는 `Price Class All`과 `Price Class 200`에 포함된다. `Price Class 100`은 미국·유럽 중심이라 한국이 빠진다. 한국 사용자 중심이면 `PriceClass_200`으로 비용을 줄일 수 있다(단, 다른 지역 지연은 늘 수 있음).
- **월 비용 감각** — 2 TB/월 전송 + 5,000,000 HTTPS 요청이면, 데이터 `1,024 GB 무료 + 1,024 GB × $0.120 = $122.88`, 요청은 10,000,000건 무료 한도 안이라 `$0`이다. 100 GB·100만 요청 수준의 작은 사이트는 데이터·요청 모두 무료 한도 안에 들어 `$0`이다.

**CloudFront 플랫 요금제 (참고)** — 2027-01-02 기준 CloudFront 요금 페이지에는 배포당 월 정액 플랫 요금제도 함께 안내된다. `Free` $0/월(요청 100만, 데이터 100 GB, WAF 규칙 5개, S3 5 GB 등), `Pro` $15/월(요청 1,000만, 데이터 50 TB, WAF 규칙 25개, 로깅 등), `Business` $200/월, `Premium` $1,000/월. 초과 요금이 없고 WAF·Route 53·로깅 등이 묶여 있지만, 다른 프로모션·할인과 함께 쓸 수 없다고 안내된다. 작은 정적 사이트는 종량제 무료 한도가 더 유리할 수 있으니 실제 사용량으로 비교한다.

### 8-2. AWS WAF — 2027-02-01 요금 개편 주의

이 글을 쓰는 **2027-01-02 기준으로는 아직 기존 요금**이 적용되고, **2027-02-01부터 사용량부터 새 요금**이 적용된다. AWS WAF 요금 페이지(2027-01-02 확인)와 AWS Security Blog(2026-11-23) 기준이다.

| 항목 | 2027-01-31까지 (기존) | 2027-02-01부터 (개편) |
| --- | --- | --- |
| Web ACL | `$5.00` / 월 (시간 단위 비례) | 없음 |
| 규칙·규칙 그룹 | 규칙 `$1.00` / 월, 규칙 그룹·관리형 규칙 그룹 `$1.00` / 월 (각각) | 없음 |
| 보호 리소스 | 없음 | **`$0.01` / 시간 / 리소스** (약 `$7.30` / 월, 730시간 기준) |
| 요청 | `$0.60` / 100만 요청 | `$0.60` / 100만 요청 |
| WCU | 기본 1,500 WCU 초과 500 WCU마다 100만 요청당 `$0.20` 추가 | **Web ACL당 2,500 WCU까지 포함**(초과 시 한도 증설 요청 가능, 요청 단가 동일) |
| 본문 검사 | 기본 한도(16 KB) 초과 16 KB마다 100만 요청당 `$0.30` | 리소스 유형이 지원하는 최대 크기까지 추가 요금 없음 |
| CAPTCHA·Challenge | CAPTCHA `$0.40` / 1,000회 시도, Challenge `$0.40` / 100만 응답 | 무료 |
| 프리미엄 보호 (Bot Control 타깃형, Fraud Control, API·AI Security) | 구독료 + 요청료 | 요청당 `$5.00` / 100만 요청 추가(기본 `$0.60`과 합쳐 `$5.60` / 100만) |
| 기본 보호에 포함되는 관리형 규칙 그룹 | 유료 규칙 그룹별 과금 | CommonRuleSet·IP 평판·KnownBadInputs·Bot Control Common·Anti-DDoS 관리형 규칙 그룹·CAPTCHA/Challenge·최대 2,500 WCU 포함 |

- **개편 후 핵심** — Web ACL·규칙·규칙 그룹 수가 아니라 **보호 리소스 수(연결된 배포 수)** 와 **검사한 요청 수**로 과금된다. 리소스는 Web ACL에 연결된 시간만큼 시간 단위로 과금되며, Web ACL 하나를 CloudFront 배포 10개에 붙이면 보호 리소스 10개로 계산된다.
- **개편 전(현재) 핵심** — Web ACL `$5` + 규칙·규칙 그룹 `$1`씩 + 요청 `$0.60`/100만. 기본 할당량 1,500 WCU를 넘으면 요청 단가가 올라간다.
- **월 비용 예시 (같은 구성: 관리형 규칙 그룹 3개 + Rate-based 규칙 1개, 200만 요청/월)**

| 구분 | 2027-01-31까지 | 2027-02-01부터 |
| --- | --- | --- |
| 고정 요금 | Web ACL `$5` + 관리형 규칙 그룹 3 × `$1` + Rate-based 규칙 `$1` = **`$9.00`** | 보호 리소스 1개 × `$7.30` = **`$7.30`** |
| 요청 200만 | 2 × `$0.60` = `$1.20` | 2 × `$0.60` = `$1.20` |
| 합계 | **`$10.20` / 월** | **`$8.50` / 월** |

  WCU 합계 927은 기존 기본 1,500과 새 포함 2,500 모두 안에 들어 추가 WCU 요금은 없다.

- **반대로 비싸질 수 있는 경우** — Web ACL 하나를 배포 여러 개에 공유하거나, 규칙 그룹을 1~2개만 쓰는 저트래픽 배포. 예를 들어 Web ACL 하나(관리형 1개 + Rate-based 1개)를 배포 3개에 붙이면 고정 요금이 기존 `$7.00`(Web ACL `$5` + 규칙 2개)에서 개편 후 `3 × $7.30 = $21.90`으로 오른다. 2027-02-01 전에 배포별 연결 구조와 예상 비용을 점검해 두는 것이 좋다.
- **AWS Shield Advanced 고객**은 기존 WAF 요금·권한이 유지되고 프리미엄 요청만 추가 과금된다. CloudFront Security Savings Bundle에는 약정 금액의 최대 10%까지 AWS WAF 사용량이 무료로 포함된다.
- **CloudFront 플랫 요금제**에는 AWS WAF가 플랜에 포함된다(Free 플랜 규칙 5개, Pro 25개, Business 50개, Premium 75개).

> 요금은 리전·환율·세금·약정·프로모션에 따라 달라질 수 있다. 정확한 금액은 위의 공식 요금 페이지와 Price List API로 확인한다.

## 9. 실전 예시 — Terraform (OAC + WAF us-east-1 + 보안 헤더 + SPA rewrite)

아래 예시는 **Amazon S3(비공개, SSE-KMS) + CloudFront(OAC, Response Headers Policy, CloudFront Functions) + AWS WAF v2(us-east-1 alias)** 구성을 Terraform AWS Provider v6 기준으로 정리한 것이다. `var.domain_name`, `var.hosted_zone_id`, `var.acm_certificate_arn`은 기존 도메인·인증서 모듈에서 넘긴다고 가정했다. **CloudFront용 ACM 인증서는 반드시 us-east-1에 있어야 한다.**

```hcl
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = "ap-northeast-2"
}

# CloudFront에 연결하는 WAFv2 Web ACL과 WAF 로그 그룹은 us-east-1에서 만든다.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}

data "aws_caller_identity" "current" {}

data "aws_cloudfront_cache_policy" "caching_optimized" {
  name = "Managed-CachingOptimized"
}

# ---------------------------------------------------------------
# 1) S3 버킷 — 퍼블릭 차단, Bucket owner enforced, SSE-KMS
# ---------------------------------------------------------------
resource "aws_s3_bucket" "site" {
  bucket = "my-static-site-2027"
}

resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "site" {
  bucket = aws_s3_bucket.site.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

data "aws_iam_policy_document" "kms" {
  statement {
    sid     = "AllowCloudFrontServicePrincipalSSE-KMS"
    effect  = "Allow"
    actions = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*"]
    resources = ["*"] # 키 정책에서 *는 이 KMS 키 자신을 뜻한다
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.site.arn]
    }
  }

  statement {
    sid       = "AllowRootAccountAdmin"
    effect    = "Allow"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }
}

resource "aws_kms_key" "site" {
  description         = "CloudFront OAC SSE-KMS key for static site"
  enable_key_rotation = true
  policy              = data.aws_iam_policy_document.kms.json
}

resource "aws_s3_bucket_server_side_encryption_configuration" "site" {
  bucket = aws_s3_bucket.site.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.site.arn
    }
    bucket_key_enabled = true # S3 Bucket Keys로 KMS 호출을 줄인다
  }
}

# ---------------------------------------------------------------
# 2) OAC + S3 버킷 정책 (cloudfront.amazonaws.com + AWS:SourceArn)
# ---------------------------------------------------------------
resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "site-s3-oac"
  description                       = "OAC for my-static-site-2027"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always" # 콘솔: Sign requests (recommended)
  signing_protocol                  = "sigv4"
}

data "aws_iam_policy_document" "site_bucket" {
  statement {
    sid       = "AllowCloudFrontServicePrincipalReadOnly"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.site.arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.site.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = data.aws_iam_policy_document.site_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.site]
}

# ---------------------------------------------------------------
# 3) Response Headers Policy — HSTS(서브도메인 포함) + CSP 포함 커스텀
# ---------------------------------------------------------------
resource "aws_cloudfront_response_headers_policy" "site" {
  name    = "site-security-headers"
  comment = "HSTS + nosniff + X-Frame-Options DENY + Referrer-Policy + CSP"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      preload                    = false # preload는 모든 서브도메인이 HTTPS일 때만 검토
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
    content_security_policy {
      content_security_policy = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
      override                = true
    }
  }
}

# ---------------------------------------------------------------
# 4) CloudFront Functions — SPA 경로를 /index.html로 rewrite
# ---------------------------------------------------------------
resource "aws_cloudfront_function" "spa_rewrite" {
  name    = "spa-index-rewrite"
  runtime = "cloudfront-js-2.0"
  comment = "Rewrite SPA routes to /index.html"
  publish = true
  code    = <<-EOT
    function handler(event) {
      var request = event.request;
      var uri = request.uri;
      if (uri.startsWith('/api/')) {
        return request;
      }
      if (uri.endsWith('/') || !uri.includes('.')) {
        request.uri = '/index.html';
      }
      return request;
    }
  EOT
}

# ---------------------------------------------------------------
# 5) AWS WAF v2 — 반드시 aws.us_east_1 provider, scope = CLOUDFRONT
# ---------------------------------------------------------------
resource "aws_wafv2_web_acl" "site" {
  provider = aws.us_east_1
  name     = "site-cloudfront-waf"
  scope    = "CLOUDFRONT"

  default_action {
    allow {}
  }

  rule {
    name     = "aws-managed-common"
    priority = 10

    override_action {
      none {} # 관찰 단계에서는 count {} 로 시작해도 된다
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"

        # 업로드 API 등 8KB 초과 본문이 있다면 먼저 Count로 관찰한다
        # rule_action_override {
        #   name = "SizeRestrictions_BODY"
        #   action_to_use {
        #     count {}
        #   }
        # }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "site-common-rules"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-managed-known-bad-inputs"
    priority = 20

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "site-known-bad-inputs"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-managed-ip-reputation"
    priority = 30

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesAmazonIpReputationList"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "site-ip-reputation"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "rate-limit-per-ip"
    priority = 40

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit                 = 2000
        aggregate_key_type    = "IP"
        evaluation_window_sec = 300 # 60 / 120 / 300 / 600
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "site-rate-limit-per-ip"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "site-cloudfront-waf"
    sampled_requests_enabled   = true
  }
}

# WAF 로그 — 로그 그룹 이름은 aws-waf-logs- 로 시작, us-east-1에 생성
resource "aws_cloudwatch_log_group" "waf" {
  provider          = aws.us_east_1
  name              = "aws-waf-logs-site-cloudfront"
  retention_in_days = 30
}

resource "aws_wafv2_web_acl_logging_configuration" "site" {
  provider                = aws.us_east_1
  log_destination_configs = [aws_cloudwatch_log_group.waf.arn]
  resource_arn            = aws_wafv2_web_acl.site.arn
}

# ---------------------------------------------------------------
# 6) CloudFront Distribution
# ---------------------------------------------------------------
resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  is_ipv6_enabled     = true
  default_root_object = "index.html"
  aliases             = [var.domain_name]
  price_class         = "PriceClass_200" # 한국 포함
  web_acl_id          = aws_wafv2_web_acl.site.arn

  origin {
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_id                = "s3-site"
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  default_cache_behavior {
    target_origin_id           = "s3-site"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.caching_optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.spa_rewrite.arn
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = var.acm_certificate_arn # ACM 인증서는 us-east-1
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

# ---------------------------------------------------------------
# 7) Route 53 별칭 레코드
# ---------------------------------------------------------------
resource "aws_route53_record" "site" {
  zone_id = var.hosted_zone_id
  name    = var.domain_name
  type    = "A"
  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}
```

### 9-1. Terraform에서 특히 주의할 점

- **`aws_wafv2_web_acl`과 WAF 로그 리소스는 `provider = aws.us_east_1`** — 하나라도 서울 리전으로 만들면 CloudFront 배포에 연결할 때 실패한다. `aws_cloudfront_distribution`은 글로벌 리소스라 기본 provider에서 만들고, `web_acl_id`에는 us-east-1에서 만든 Web ACL의 ARN을 넘긴다.
- **`web_acl_id`에는 WAFv2 ARN** — WAF Classic을 쓰는 게 아니라면 ACL ID가 아니라 ARN(`aws_wafv2_web_acl.site.arn`)을 넣는다.
- **Terraform AWS Provider v6의 `aws_wafv2_web_acl` 인라인 `rule` 블록** — 규칙 순서 변동으로 인한 불필요한 diff나 규칙 참조 리소스 삭제 순서 문제(예: IP 집합)가 있을 수 있다는 안내가 문서에 있다. 규칙이 많아지면 별도 `aws_wafv2_web_acl_rule` 리소스를 검토한다.
- **`depends_on`** — S3 버킷 정책은 Block Public Access 설정이 적용된 뒤 붙여야 한다.
- **ACM 인증서** — CloudFront 배포의 `viewer_certificate.acm_certificate_arn`은 us-east-1 리전의 인증서여야 한다.
- **함수 코드의 따옴표·중괄호** — CloudFront Functions 코드에 Liquid가 태그로 인식할 수 있는 중괄호 두 개짜리 기호가 들어가면 Jekyll 빌드가 먼저 해석할 수 있다. 이 글의 예시에는 없지만, 템플릿·스크립트를 넣을 때는 Liquid의 raw 블록으로 감싼다.

## 10. 운영 체크리스트 & 흔한 실수

### 10-1. 흔한 실수와 대응

| 흔한 실수 | 무슨 일이 생기나 | 대응 |
| --- | --- | --- |
| WAF Web ACL을 서울 리전(`ap-northeast-2`)에 만듦 | CloudFront 배포에 연결할 수 없다 | CloudFront용은 **us-east-1(Global)** 에 생성. Terraform은 `us_east_1` provider alias |
| S3 버킷 정책에 `Principal: "*"` | 객체 URL로 원본 직접 접근 → CloudFront·WAF·헤더 우회 | `cloudfront.amazonaws.com` + `AWS:SourceArn`만 허용. Block Public Access 4개 설정 ON |
| OAC 버킷 정책에 `AWS:SourceArn` 조건 누락 | 같은 계정의 다른 배포·경로에서 접근 가능해짐 | 조건에 배포 ARN 지정 |
| SSE-KMS 사용 중 KMS 키 정책 미설정 | CloudFront가 403 AccessDenied를 받음 | 키 정책에 `cloudfront.amazonaws.com` + `AWS:SourceArn` 조건으로 `kms:Decrypt` 허용 |
| OAI 그대로 사용하며 SSE-KMS·PUT/POST/DELETE | 지원하지 않아 실패하거나 우회 구성이 필요 | OAC로 전환(1-3 무중단 절차) |
| OAC에 S3 website 엔드포인트 사용 | OAC를 붙일 수 없다 | 일반 S3 버킷 REST 리전 엔드포인트 사용 |
| ACL이 켜진 버킷(Object Ownership 미설정) | OAC 요구사항 위반 | `Bucket owner enforced`(기본값)로 설정 |
| WAF 규칙을 처음부터 전부 Block | 정상 API 요청·헬스 체크·업로드가 차단 | 먼저 `Count` 모드로 관찰. `SizeRestrictions_BODY`(8 KB), `NoUserAgent_HEADER`는 특히 주의 |
| WAF 로그 그룹 이름·리전 오류 | 로그가 전달되지 않음 | 로그 그룹 이름은 `aws-waf-logs-` 로 시작, Web ACL과 같은 us-east-1 |
| SPA 딥링크가 403/404 | OAC에 ListBucket이 없어 S3가 403 반환 | CloudFront Functions rewrite 또는 403·404 Custom Error Response를 `/index.html` 200으로 매핑 |
| Custom Error Response로 모든 403을 200으로 | 실제 API 403·없는 자산까지 HTML 200으로 가려짐 | API는 별도 캐시 동작·오리진으로 분리. rewrite 방식 권장 |
| 배포마다 `/*` 무효화 | 무료 1,000 경로 초과 시 경로당 `$0.005`, 전파 대기 | 파일명 해시 + `index.html`만 짧은 TTL·선택적 무효화 |
| `CachingOptimized`의 최소 TTL 1초 간과 | `no-store` 응답도 1초 캐시됨 | 최소 TTL 0인 커스텀 정책 또는 `UseOriginCacheControlHeaders` |
| WAF Web ACL 하나를 여러 배포에 공유 | 2027-02-01 이후 보호 리소스 수만큼 `$0.01`/시간 과금 | 배포별 연결 구조와 예상 비용을 미리 계산 |
| CloudFront용 ACM 인증서를 서울에 발급 | 배포에 인증서를 붙일 수 없음 | CloudFront용 ACM 인증서는 us-east-1에서 발급 |

### 10-2. 배포 전 체크리스트

1. **S3 퍼블릭 차단** — 버킷·계정 Block Public Access 4개 설정 모두 ON, Object Ownership `Bucket owner enforced`, 객체 URL 직접 요청 시 403 확인.
2. **OAC 연결** — 오리진 도메인이 리전 REST 엔드포인트인지, OAC `signing_behavior = always`인지 확인.
3. **버킷 정책 최소 권한** — `Principal: cloudfront.amazonaws.com`, `Action: s3:GetObject`, `Condition: AWS:SourceArn = 배포 ARN`. `s3:ListBucket`은 넣지 않는다.
4. **SSE-KMS** — KMS 키 정책에 CloudFront 서비스 주체 + `AWS:SourceArn` 조건, `kms:Decrypt` 허용. S3 Bucket Keys 켜기.
5. **WAF 리전·스코프** — Web ACL과 모든 WAF 리소스·로그 그룹이 us-east-1, `scope = CLOUDFRONT`. CloudFront `web_acl_id`에 ARN 연결.
6. **WAF 규칙 동작** — 관리형 규칙 그룹의 `Count`/`Block`과 오버라이드(`SizeRestrictions_BODY`, `NoUserAgent_HEADER`)를 실제 트래픽으로 검증. Rate-based 한도·평가 창(기본 300초) 확인.
7. **WAF 관찰** — 샘플 요청·CloudWatch 지표(`AllowedRequests`/`BlockedRequests`/`CountedRequests`)·WAF 로그(CloudWatch/S3) 확인.
8. **보안 헤더** — Response Headers Policy 부착 후 `curl -I https://www.example.com/`로 HSTS·`X-Content-Type-Options`·`X-Frame-Options`·CSP 확인.
9. **SPA 라우팅** — `/about-us` 등 확장자 없는 경로 새로고침 시 200 `index.html`, `/assets/*.js`는 그대로 JS로 응답, `/api/*`는 rewrite 예외인지 확인.
10. **캐시·무효화** — 해시 파일명 + `index.html` 짧은 TTL, 월 1,000 경로 무료 한도와 무효화 경로 최소화.
11. **요금 점검** — CloudFront 데이터 전송·HTTPS 요청·Functions 호출, AWS WAF Web ACL·규칙·요청(WAF 요금 개편 전후), 필요한 경우 Price Class 조정·플랫 요금제 비교.

## 정리

- **퍼블릭 S3 대신 OAC + Block Public Access + `AWS:SourceArn` 조건**이 정적 웹·API 배포의 기본형이다. OAI는 SSE-KMS, 동적 요청(`PUT`/`POST`/`DELETE`), 신규·옵트인 리전을 지원하지 않는 레거시 방식이다.
- **AWS WAF v2의 CloudFront용 Web ACL은 반드시 us-east-1(Global)** 에 만든다. 관리형 규칙 그룹(`CommonRuleSet` 700 WCU, `KnownBadInputs` 200 WCU, `IPReputationList` 25 WCU)과 Rate-based 규칙(기본 300초 창, 한도 최솟값 10)을 쓰되, 먼저 `Count`로 관찰하고 `SizeRestrictions_BODY`(8 KB)·`NoUserAgent_HEADER` 같은 오탐 주의 룰을 조정한다. 이 구성 WCU 합계는 927이다.
- **Response Headers Policy**로 HSTS·`nosniff`·`X-Frame-Options`·`Referrer-Policy`를 붙이고, CSP는 커스텀 정책으로 추가한다. 관리형 `SecurityHeadersPolicy` ID는 `67f7725c-6f97-4210-82d7-5512b31e9d03`다.
- **SPA 라우팅은 CloudFront Functions의 URI rewrite**가 깔끔하다. OAC에는 ListBucket이 없어 없는 경로가 403으로 오므로, Custom Error Response를 쓸 때는 403·404를 둘 다 매핑하고 API·정적 자산 오류를 가리지 않도록 주의한다.
- **CloudFront 요금(Price List API 2026-12-18, 한국 엣지 그룹)** — Always Free Tier 매월 데이터 1 TB, 요청 1,000만 건, Functions 200만 회. 초과 시 데이터 다음 9 TB `$0.120`/GB, HTTPS 요청 `$0.0120`/10,000건, 무효화 월 1,000 경로 무료 후 `$0.005`/경로(와일드카드 1개로 계산).
- **AWS WAF 요금은 2027-02-01에 개편된다.** 그 전까지는 Web ACL `$5`/월 + 규칙·규칙 그룹 각 `$1`/월 + 요청 `$0.60`/100만, 이후에는 보호 리소스 시간당 `$0.01`(약 `$7.30`/월) + 요청 `$0.60`/100만이며 Web ACL·규칙·관리형 규칙 그룹(기본 보호)과 2,500 WCU까지 포함된다. Web ACL을 여러 배포에 공유하던 구성은 개편 후 보호 리소스 수만큼 과금되므로 미리 계산한다.

## 참고

- Amazon CloudFront 개발자 가이드 — Restrict access to an Amazon S3 origin: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html
- Amazon CloudFront 개발자 가이드 — Create a custom error page for specific HTTP status codes: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/creating-custom-error-pages.html
- Amazon CloudFront 개발자 가이드 — Configure error response behavior: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/custom-error-pages-procedure.html
- Amazon CloudFront 개발자 가이드 — Use managed response headers policies: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-response-headers-policies.html
- Amazon CloudFront 개발자 가이드 — Use managed cache policies: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-cache-policies.html
- Amazon CloudFront 개발자 가이드 — Add index.html to request URLs without a file name in a CloudFront Functions viewer request event: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/example_cloudfront_functions_url_rewrite_single_page_apps_section.html
- Amazon CloudFront 개발자 가이드 — Restrictions on CloudFront Functions: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-function-restrictions.html
- Amazon CloudFront 개발자 가이드 — Use AWS WAF protections: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/distribution-web-awswaf.html
- Amazon CloudFront 개발자 가이드 — Invalidate files to remove content: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Invalidation.html
- Amazon CloudFront 개발자 가이드 — Pay for file invalidation: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PayingForInvalidation.html
- Amazon CloudFront 개발자 가이드 — Quotas: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html
- Amazon S3 사용자 가이드 — Blocking public access to your Amazon S3 storage: https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html
- AWS WAF 개발자 가이드 — Resources that you can protect with AWS WAF: https://docs.aws.amazon.com/waf/latest/developerguide/how-aws-waf-works-resources.html
- AWS WAF 개발자 가이드 — Baseline rule groups: https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-baseline.html
- AWS WAF 개발자 가이드 — IP reputation rule groups: https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-ip-rep.html
- AWS WAF 개발자 가이드 — Using rate-based rule statements in AWS WAF: https://docs.aws.amazon.com/waf/latest/developerguide/waf-rule-statement-type-rate-based.html
- AWS WAF 개발자 가이드 — Rate-based rule high-level settings: https://docs.aws.amazon.com/waf/latest/developerguide/waf-rule-statement-type-rate-based-high-level-settings.html
- AWS WAF 개발자 가이드 — Web ACL capacity units (WCUs): https://docs.aws.amazon.com/waf/latest/developerguide/aws-waf-capacity-units.html
- AWS WAF 개발자 가이드 — Quotas: https://docs.aws.amazon.com/waf/latest/developerguide/limits.html
- AWS WAF 개발자 가이드 — Sending protection pack (web ACL) traffic logs to a CloudWatch Logs log group: https://docs.aws.amazon.com/waf/latest/developerguide/logging-cw-logs.html
- AWS WAF API Reference — RateBasedStatement: https://docs.aws.amazon.com/waf/latest/APIReference/API_RateBasedStatement.html
- Amazon CloudFront 요금 (pay-as-you-go): https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/
- Amazon CloudFront 요금 (플랫 요금제 포함): https://aws.amazon.com/cloudfront/pricing/
- AWS Price List API, AmazonCloudFront (publicationDate 2026-12-18T17:53:04Z): https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonCloudFront/current/index.json
- AWS WAF 요금: https://aws.amazon.com/waf/pricing/
- AWS Security Blog — Introducing AWS WAF simplified pricing (2026-11-23): https://aws.amazon.com/blogs/security/introducing-aws-waf-simplified-pricing/
- AWS re:Post — Optimize CloudFront to serve single-page applications: https://repost.aws/knowledge-center/cloudfront-single-page-application
- Terraform Registry — aws_cloudfront_origin_access_control: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/cloudfront_origin_access_control
- Terraform Registry — aws_cloudfront_response_headers_policy: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/cloudfront_response_headers_policy
- Terraform Registry — aws_wafv2_web_acl: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/wafv2_web_acl
- Terraform Registry — aws_cloudfront_distribution: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/cloudfront_distribution
