---
layout: post
title: "AWS IAM OIDC로 GitHub Actions 배포 보안 강화하기 — Access Key 없는 CI/CD 파이프라인"
date: 2026-12-23 16:50:00 +0900
categories: [AWS, Security]
tags: [AWS, IAM, OIDC, GitHub Actions, CI/CD, STS]
description: "GitHub Actions에서 AWS에 배포할 때 장기 Access Key 대신 IAM OIDC 연동과 STS 임시 자격증명으로 보안을 강화하는 방법을 정리합니다. OIDC 공급자 생성부터 신뢰 정책 Condition, 최소 권한 정책, 워크플로우 예시, 자주 겪는 오류 해결까지 순서대로 다룹니다."
---

## 들어가며

GitHub Actions에서 AWS에 배포할 때 가장 흔한 구성은 IAM User의 Access Key를 저장소 Secrets에 넣고 `aws configure`로 쓰는 방식이다. 처음 한 번 만들면 바로 동작하고, 코드도 세 줄이면 끝난다. 문제는 그 키가 만료되지 않는다는 점이다.

IAM User의 Access Key는 직접 비활성화하거나 삭제할 때까지 유효하다. 한 번 유출되면 공격자는 배포 파이프라인과 동일한 권한으로, 사용자 계정의 지표 위에서, 얼마든지 오래 활동할 수 있다. 유출 경로도 좁지 않다. 디버그 로그에 환경변수가 찍히고, 서드파티 액션이 프로세스 환경에서 키를 읽고, 포크 PR에서 실행된 코드가 Secrets에 접근하고, 로컬 `.env`가 커밋된다. 여러 저장소가 같은 키를 공유하면 회전은 사실상 불가능해지고, CloudTrail에는 모든 호출이 같은 IAM User로 남아 어느 저장소의 어느 브랜치가 호출했는지 구분되지 않는다.

OIDC(OpenID Connect) 연동은 이 구조를 바꾼다. 저장소에 저장하는 비밀을 "AWS 자격증명"에서 "이 저장소가 이 역할을 맡을 수 있다는 신뢰 관계"로 바꾸고, 실제 자격증명은 실행할 때마다 STS가 발급하는 임시 세션으로 대체한다. 이 글은 IAM OIDC 공급자 생성부터 신뢰 정책의 Condition, 최소 권한 정책, 워크플로우 YAML, 실무에서 자주 만나는 오류까지 순서대로 정리한다.

## 1. OIDC와 STS 임시 자격증명은 어떻게 동작하는가

전체 흐름은 여섯 단계다.

![AWS IAM OIDC와 GitHub Actions 인증 흐름 다이어그램](/assets/images/2026-12-23-aws-iam-oidc-github-actions/oidc-architecture.png)

1. 워크플로우 잡에 `permissions: id-token: write`가 있으면, 러너는 GitHub의 OIDC 공급자에게 ID 토큰을 요청할 수 있다. 이 권한은 저장소 자원을 수정하는 권한이 아니라, 토큰을 발급받아 외부 서비스 인증에 쓰는 권한이다.
2. GitHub은 잡 컨텍스트로 서명된 JWT를 발급한다. 토큰에는 `iss`(발급자 `https://token.actions.githubusercontent.com`), `aud`(대상), `sub`(주체), 그리고 `ref`, `environment`, `repository`, `event_name` 같은 클레임이 들어간다.
3. `aws-actions/configure-aws-credentials` 액션이 이 JWT를 `sts:AssumeRoleWithWebIdentity` API로 AWS STS에 제출한다. 기본 audience는 `sts.amazonaws.com`이다.
4. STS는 네 가지를 검증한다. 발급자가 등록한 공급자와 같은지, 토큰 서명이 GitHub의 공개키(JWKS)와 맞는지, 공급자에 등록된 audience와 토큰의 `aud`가 일치하는지, 그리고 역할의 신뢰 정책 Condition을 토큰 클레임이 만족하는지.
5. 검증을 통과하면 STS는 `AccessKeyId`, `SecretAccessKey`, `SessionToken`과 만료 시각을 담은 임시 자격증명을 돌려준다. 기본 세션 길이는 1시간이고, 역할의 최대 세션 길이 안에서 조정할 수 있다.
6. 액션이 이 값을 환경변수와 자격증명 파일로 설정하면, 이후 단계의 `aws` CLI, Terraform, `docker login` 등이 그대로 사용한다. 잡이 끝나면 남는 자격증명은 없다.

여기서 보안상 중요한 차이는 세 가지다. 첫째, 저장되는 것이 자격증명이 아니라 신뢰 정책이므로 저장소가 털려도 장기 키가 나가지 않는다. 둘째, 자격증명에 만료가 있고 세션마다 이름이 붙어 CloudTrail에서 어느 워크플로우 실행이 호출했는지 추적할 수 있다. 셋째, 신뢰 정책 Condition으로 "이 조직의 이 저장소, 이 브랜치(또는 이 environment)에서만"이라는 제한을 AWS 쪽에서 강제할 수 있다. GitHub 쪽 설정이나 Secrets 관리 권한이 뚫려도, 그 저장소의 다른 브랜치에서는 역할을 맡을 수 없다.

## 2. IAM OIDC Identity Provider 생성

공급자는 계정당 한 번만 만들면 된다. URL은 `https://token.actions.githubusercontent.com`, Audience는 `sts.amazonaws.com`이다. 같은 URL로 두 번째 공급자를 만들 수는 없으므로, 이미 있으면(`EntityAlreadyExists`) 그대로 쓰거나 Terraform으로 import한다.

### 콘솔

IAM 콘솔에서 액세스 관리 → 자격 증명 공급자 → 공급자 추가를 선택하고, 공급자 유형에서 OpenID Connect를 고른 뒤 공급자 URL과 대상(Audience)을 입력하고 추가한다. 최근 콘솔에는 지문(thumbprint) 입력 칸이 없거나, 있어도 검증에 쓰이지 않는다는 안내가 붙는다.

### AWS CLI

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com
```

`--thumbprint-list`는 생략한다. 응답으로 `arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com` 형태의 ARN이 돌아오고, 이 ARN을 역할의 신뢰 정책 Principal에 쓴다.

### Terraform

```hcl
data "aws_caller_identity" "current" {}

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

output "github_oidc_provider_arn" {
  value = aws_iam_openid_connect_provider.github.arn
}
```

### 지문(thumbprint)에 대한 최신 사실

예전 글에는 `6938fd4d98bab03faadb97b34396831e3780aea1` 같은 지문을 넣고, GitHub이 인증서를 교체하면 지문을 갱신하라는 절차가 자주 나온다. 지금은 필요 없는 절차다.

- 2023년 7월 6일부터 AWS는 GitHub OIDC 공급자와의 통신을 자체 신뢰 루트 CA 라이브러리로 검증하며, 등록된 지문은 검증에 사용하지 않는다. 콘솔에도 그 내용이 안내된다.
- 2024년 7월 AWS는 OIDC 공급자의 TLS 인증서를 발급한 루트 CA를 신뢰하는 방식으로 정리했고, 신규 공급자는 지문 입력 없이 만들 수 있게 됐다. API의 지문 파라미터도 2024년 10월부터 선택값이다.
- 같은 시기 AWS Certificate Manager 공개 인증서도 GoDaddy 운영 Starfield Class 2 교차 서명을 중단하고, 신뢰 앵커를 Starfield Services G2(Amazon Root CA 1~4)로 옮겼다. 루트 CA 쪽이 정리되면서 지문을 손으로 맞추는 관행 자체가 사라졌다.

정리하면, GitHub 공급자에 대해서는 지문을 넣지 않는다. 사설 CA나 자체 서명 엔드포인트를 쓰는 경우에만 지문이 검증에 쓰인다. Terraform에서 `thumbprint_list`는 선택 인자이므로 아예 쓰지 말고, 빈 리스트(`[]`)를 넣지 않는다. API가 "Thumbprint list must contain at least one entry"로 거부할 수 있고, 이미 state에 값이 들어간 공급자는 지워도 IAM에 남아 있으나 동작에는 영향이 없다.

## 3. IAM Role 신뢰 정책과 반드시 챙겨야 할 Condition

신뢰 정책은 "누가 이 역할을 맡을 수 있는가"를 정의한다. OIDC 역할에서는 세 가지를 정확히 써야 한다. Principal은 위에서 만든 공급자 ARN, Action은 `sts:AssumeRoleWithWebIdentity`, 그리고 Condition이다. 세션 태그를 함께 쓰려면 Action에 `sts:TagSession`을 추가한다.

가장 단순한 브랜치 제한 예시는 다음과 같다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GitHubActionsOIDC",
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:my-org/my-repo:ref:refs/heads/main"
        }
      }
    }
  ]
}
```

### aud 검증

`token.actions.githubusercontent.com:aud`가 `sts.amazonaws.com`인지 반드시 확인한다. `configure-aws-credentials`의 기본 audience가 이 값이다. 액션에서 `audience` 입력을 바꾸거나 다른 도구로 토큰을 받는다면, 공급자의 audience 목록과 신뢰 정책의 값도 같이 맞춰야 한다. aud 조건이 없으면 다른 서비스용으로 발급된 토큰이 재사용될 여지가 생긴다.

### sub 제한과 불변 주체(immutable subject)

`sub`는 "어느 저장소의 어떤 컨텍스트인가"를 나타낸다. 공식 형식은 다음과 같다.

- 브랜치: `repo:ORG/REPO:ref:refs/heads/main`
- 태그: `repo:ORG/REPO:ref:refs/tags/v1.0.0`
- PR(environment 미사용): `repo:ORG/REPO:pull_request`
- environment 사용: `repo:ORG/REPO:environment:production`
- 값에 콜론이 들어가면 `%3A`로 인코딩된다. environment 이름이 `Production:V1`이면 `repo:ORG/REPO:environment:Production%3AV1`이 된다.

여기서 2026년에 꼭 확인해야 할 변경이 있다. 2026년 7월 15일 이후 생성된 저장소, 또는 불변 주체(immutable subject claims)를 옵트인한 저장소는 `sub`에 소유자 ID와 저장소 ID가 들어간다.

- 기존 형식: `repo:my-org/my-repo:ref:refs/heads/main`
- 불변 형식: `repo:my-org@123456/my-repo@789012:ref:refs/heads/main`

이름만으로 만든 신뢰 정책은 이런 저장소에서 매칭되지 않아 `Not authorized to perform sts:AssumeRoleWithWebIdentity`로 떨어진다. 저장소 이름 변경이나 이전도 불변 형식으로 전환되는 계기가 된다. 새 저장소에 역할을 붙일 때는 가장 먼저 실제 `sub` 값을 확인하고 정책을 쓰는 편이 안전하다.

### 와일드카드를 쓰면 안 되는 이유

- `repo:my-org/my-repo:*`는 그 저장소에서 발생하는 모든 이벤트를 허용한다. 모든 브랜치, 모든 PR, 모든 태그가 포함되고, PR 워크플로우는 포크에서 온 코드를 실행할 수 있다. 결과적으로 "저장소에 push할 수 있는 사람은 곧 배포 권한을 가진다"가 된다.
- `repo:my-org/*`는 조직의 모든 저장소를 허용한다. 앞으로 만들어질 저장소도 자동으로 포함된다.
- 값이 `*` 하나뿐인 정책은 AWS가 저장 단계에서 거부한다. IAM은 GitHub OIDC를 신뢰하는 역할의 신뢰 정책을 만들거나 수정할 때 `sub` 키가 존재하는지, 값이 와일드카드 하나나 null이 아닌지 검사한다. 즉 aud만 넣고 sub를 비워 두는 구성은 이제 성립하지 않는다.
- `StringLike`의 `*`는 문자열 어디에나 매칭된다. `repo:my-org/my-repo*`는 `my-repo-fork`까지 잡는다.

### 운영 권장 구성: environment + 보호 규칙

브랜치 이름 패턴만으로 제한하면, 브랜치 보호 규칙이 없는 저장소에서는 누구나 그 이름의 브랜치를 만들어 배포할 수 있다. 그래서 배포 잡에는 environment를 붙이고, environment에 배포 브랜치·태그 제한과 필요 시 승인자(required reviewers)를 설정하는 편이 낫다. 그러면 `sub`가 `...:environment:production`으로 고정되고, GitHub 쪽 승인 절차까지 배포 조건에 들어온다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GitHubActionsProductionDeploy",
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:my-org/my-repo:environment:production"
        }
      }
    }
  ]
}
```

Terraform으로 같은 내용을 쓰면 다음과 같다.

```hcl
data "aws_iam_policy_document" "gha_deploy_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:my-org/my-repo:environment:production"]
    }
  }
}

resource "aws_iam_role" "gha_deploy" {
  name                 = "gha-static-site-deploy"
  assume_role_policy   = data.aws_iam_policy_document.gha_deploy_assume.json
  max_session_duration = 3600
}
```

한 가지 더. AWS는 GitHub OIDC 공급자에 대해 `aud`, `sub`, `amr`, `email`, `oaud`만 IAM 조건 키로 매핑한다. GitHub의 커스텀 클레임(`include_claim_keys`)은 AWS에서 지원되지 않으므로, `event_name`이나 `job_workflow_ref` 같은 클레임으로 AWS 쪽에서 조건을 걸 수는 없다는 점을 전제로 설계해야 한다. 세밀한 제한은 environment와 브랜치 구조, 그리고 저장소 분리로 푸는 것이 현실적이다.

## 4. 실행 권한은 최소 권한으로

역할을 하나 만들고 `AdministratorAccess`를 붙이면, OIDC로 바꾼 의미가 크게 줄어든다. 자격증명이 임시로 바뀌었을 뿐 그 저장소는 여전히 계정 전체를 만질 수 있다. 역할은 워크로드 단위로 나누고(저장소 또는 환경당 하나), 정책은 필요한 API와 리소스 ARN만 남긴다.

### S3 + CloudFront 정적 배포

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListBucket",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
      "Resource": "arn:aws:s3:::my-static-site"
    },
    {
      "Sid": "SyncObjects",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::my-static-site/*"
    },
    {
      "Sid": "InvalidateCache",
      "Effect": "Allow",
      "Action": ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"],
      "Resource": "arn:aws:cloudfront::123456789012:distribution/EDFDVBD6EXAMPLE"
    }
  ]
}
```

`aws s3 sync --delete`는 삭제를 포함하므로 `s3:DeleteObject`가 필요하다. 버킷 수준 작업(`ListBucket`)과 객체 수준 작업(`GetObject`, `PutObject`)은 리소스 ARN이 다르다는 점을 기억하자. CloudFront 무효화는 배포(distribution) ARN에 대한 별도 권한이다.

### ECR 이미지 푸시

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "EcrAuthToken",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Sid": "PushToRepository",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:PutImage",
        "ecr:BatchGetImage",
        "ecr:GetDownloadUrlForLayer"
      ],
      "Resource": "arn:aws:ecr:ap-northeast-2:123456789012:repository/my-app"
    }
  ]
}
```

`ecr:GetAuthorizationToken`은 리소스 수준 권한을 지원하지 않아 `Resource: "*"`만 가능하다. 알려진 예외이므로 나머지 작업을 리포지토리 ARN으로 좁히면 충분하다.

## 5. GitHub Actions 워크플로우 완성 예시

먼저 `permissions`를 명시한다. `permissions` 블록을 쓰는 순간 명시하지 않은 권한은 모두 `none`이 되므로, `id-token: write`와 함께 `contents: read`를 넣지 않으면 `actions/checkout`이 실패한다.

액션 버전은 2026년 12월 기준 최신 메이저를 쓴다. `aws-actions/configure-aws-credentials`는 v6(최신 v6.3.2, 2026-11-30 릴리스)이며, v6.0.0부터 Node 24 러너를 요구한다. v5부터 불변 릴리스 태그를 쓰므로, 공급망 고정이 필요하면 전체 커밋 SHA로 고정하고 Dependabot으로 갱신하는 편이 좋다. `actions/checkout`은 v7(최신 v7.0.1)이고, v7은 `pull_request_target`과 `workflow_run`에서 포크 PR 코드 체크아웃을 기본 차단한다.

{% raw %}
```yaml
name: deploy-static-site

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  id-token: write
  contents: read

concurrency:
  group: deploy-production
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v7

      - name: Configure AWS credentials (OIDC)
        uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: arn:aws:iam::123456789012:role/gha-static-site-deploy
          aws-region: ap-northeast-2
          role-session-name: gha-${{ github.run_id }}

      - name: Verify identity
        run: aws sts get-caller-identity

      - name: Build
        run: |
          npm ci
          npm run build

      - name: Sync to S3
        run: aws s3 sync ./dist s3://my-static-site --delete

      - name: Invalidate CloudFront
        run: aws cloudfront create-invalidation --distribution-id EDFDVBD6EXAMPLE --paths "/*"
```
{% endraw %}

`role-session-name`은 CloudTrail 추적에 쓰인다. 실행 ID를 넣어 두면 나중에 "이 배포가 어떤 실행이었는지" 바로 찾을 수 있다. 고정 문자열을 쓰면 세션 이름이 겹쳐 추적이 흐려진다.

컨테이너 이미지를 푸시하는 잡은 자격증명 설정 뒤에 다음 단계를 붙이면 된다.

{% raw %}
```yaml
      - name: Login to ECR
        run: |
          aws ecr get-login-password --region ap-northeast-2 \
            | docker login --username AWS --password-stdin \
              123456789012.dkr.ecr.ap-northeast-2.amazonaws.com

      - name: Build and push
        run: |
          IMAGE=123456789012.dkr.ecr.ap-northeast-2.amazonaws.com/my-app:${{ github.sha }}
          docker build -t "$IMAGE" .
          docker push "$IMAGE"
```
{% endraw %}

## 6. 트러블슈팅 FAQ

### Q1. Not authorized to perform sts:AssumeRoleWithWebIdentity

가장 흔한 오류이고, 원인의 대부분은 `sub` 불일치다. 아래 순서로 확인한다.

1. 잡에 `environment`를 붙였는가. 붙였다면 토큰의 `sub`는 `repo:ORG/REPO:environment:NAME`이므로 브랜치 형식으로 쓴 정책과 맞지 않는다.
2. 2026년 7월 15일 이후 만든 저장소인가. 그렇다면 `sub`가 `repo:ORG@ID/REPO@ID:...` 형식일 수 있다.
3. 브랜치 이름과 접두사가 정확한가. `refs/heads/`까지 포함해야 하고, 기본 브랜치 이름이 `main`이 아니라 `master`인 경우도 흔하다.
4. PR로 실행되는 잡인가. environment가 없으면 `sub`가 `:pull_request`로 끝난다.
5. 조직·저장소 이름의 대소문자와 오타. `sub`는 실제 이름을 따르므로 정책에 쓴 표기와 다르면 매칭되지 않는다.

여기에 해당하지 않으면 aud 불일치(공급자의 audience 목록이나 액션의 `audience` 입력), Principal ARN의 계정 번호 오타, 정책 저장 실패를 확인한다. 정확한 사유는 CloudTrail의 `AssumeRoleWithWebIdentity` 이벤트 `errorMessage`에 남는다. 콘솔에서 정책을 고친 뒤 저장이 안 된 상태로 재실행하는 경우도 있어, 이벤트의 요청 시각과 정책 수정 시각을 같이 보는 편이 빠르다.

### Q2. id-token을 얻을 수 없다는 오류 (ACTIONS_ID_TOKEN_REQUEST_URL 없음)

`permissions: id-token: write`가 빠졌거나, `permissions` 블록에 다른 권한만 적어 id-token이 `none`이 된 경우다. 워크플로우 수준과 잡 수준 중 어디에 선언했는지 확인한다. 포크에서 온 `pull_request` 이벤트는 쓰기 권한이 없어 이 단계에서 실패한다.

### Q3. No OpenIDConnect provider found in your account

공급자를 만든 계정과 역할이 있는 계정이 다르거나, 다른 계정의 자격증명으로 실행 중이다. 공급자는 계정 단위 리소스이므로(리전과 무관), 역할과 공급자가 같은 계정에 있어야 한다. 계정을 넘나드는 배포는 대상 계정에 공급자와 역할을 각각 만들고, 역할 체이닝으로 연결한다.

### Q4. InvalidIdentityToken 또는 thumbprint 불일치

지문을 수동으로 넣은 오래된 공급자에서 나오는 오류다. GitHub 공급자는 2023년 7월부터 지문으로 검증하지 않으므로, 지문을 갱신하는 대신 공급자를 지문 없이 다시 만들거나 AWS 지원에 확인하는 편이 빠르다. GitHub Enterprise Server는 발급자(issuer)가 다르므로 별도 공급자가 필요하다.

### Q5. 역할은 맡았는데 S3나 ECR에서 AccessDenied

실행 권한 정책 문제다. `aws sts get-caller-identity`로 의도한 역할이 맞는지 먼저 확인하고, 리소스 ARN의 버킷·리포지토리 이름과 리전을 본다. `s3:ListBucket`은 버킷 ARN, `s3:PutObject`는 객체 ARN이라는 구분도 자주 걸리는 지점이다.

## 7. 기존 Access Key에서 옮기는 순서

바로 키를 지우면 배포가 멈춘다. 다음 순서로 확인하며 옮긴다.

1. 공급자, 역할, 신뢰 정책, 실행 정책을 Terraform 같은 코드로 만든다. 콘솔에서 손으로 만든 리소스는 다음 사람이 재현하기 어렵다.
2. 워크플로우에 OIDC 자격증명 단계를 추가한다. 기존 키 단계와 동시에 두면 마지막에 설정된 자격증명이 이기므로, 검증은 별도 워크플로우나 브랜치에서 한다.
3. CloudTrail에서 `AssumeRoleWithWebIdentity` 성공 이벤트와, 그 세션으로 이어진 S3·ECR 호출이 보이는지 확인한다.
4. 기존 키의 마지막 사용 시각을 확인한다. `aws iam get-access-key-last-used --access-key-id AKIA...` 결과가 오래됐다면 그 키는 이미 쓰이지 않는다.
5. 키를 비활성화(`update-access-key --status Inactive`)하고 1~2주 관찰한 뒤 삭제한다. 저장소 Secrets에서도 값을 지운다.
6. 재발 방지로 IAM에서 장기 키 생성을 막는다. SCP로 `iam:CreateAccessKey`를 거부하고, CloudTrail과 GuardDuty 알림을 붙여 두면 새 키가 만들어지는 순간을 알 수 있다.

## 정리

- 저장소에 넣는 비밀을 Access Key에서 신뢰 정책으로 바꾼다. 자격증명은 매 실행마다 STS가 발급하고 1시간 뒤 사라진다.
- 신뢰 정책은 aud와 sub를 모두 검증하고, sub는 environment나 특정 브랜치로 좁힌다. 2026년 7월 이후 저장소의 불변 sub 형식을 먼저 확인한다.
- 실행 권한은 워크로드 단위 역할에 리소스 ARN으로 좁힌다. 역할이 세분화되지 않으면 OIDC의 이점도 그만큼 줄어든다.
- 전환은 CloudTrail로 확인하며 키를 끄는 순서로 한다. 키를 먼저 지우는 것이 유일한 실수다.

## 참고

- AWS IAM, Creating a role for OpenID Connect federation: https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_create_for-idp_oidc.html
- AWS What's New, IAM simplifies management of OIDC identity providers (2024-07-12): https://aws.amazon.com/about-aws/whats-new/2024/07/aws-identity-access-management-open-id-connect-identity-providers/
- AWS Security Blog, ACM will no longer cross sign certificates with Starfield Class 2 (2024-06-27): https://aws.amazon.com/blogs/security/acm-will-no-longer-cross-sign-certificates-with-starfield-class-2-starting-august-2024/
- GitHub Docs, Configuring OpenID Connect in Amazon Web Services: https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws
- GitHub Docs, OpenID Connect reference (immutable subject claims): https://docs.github.com/en/actions/reference/security/oidc
- aws-actions/configure-aws-credentials releases: https://github.com/aws-actions/configure-aws-credentials/releases
- actions/checkout releases: https://github.com/actions/checkout/releases
