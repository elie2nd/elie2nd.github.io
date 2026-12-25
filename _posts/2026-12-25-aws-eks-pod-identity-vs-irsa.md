---
layout: post
title: "EKS Pod Identity로 IRSA 복잡도 줄이기 — Pod별 IAM 권한 부여 비교·전환 가이드"
date: 2026-12-25 09:00:00 +0900
categories: [AWS, Containers, Security]
tags: [AWS, EKS, Pod Identity, IRSA, IAM, STS, Kubernetes, Terraform]
description: "IRSA와 EKS Pod Identity의 동작 구조를 비교하고, Trust Policy·에이전트 애드온·association 설정과 IRSA에서 전환하는 순서, 세션 태그와 자격증명 체인 주의사항까지 공식 문서 기준으로 정리합니다."
---

## 들어가며

EKS(Pod)에 IAM 권한을 주는 방법은 두 가지다. 2019년에 나온 **IRSA(IAM Roles for Service Accounts)** 와 2023년 re:Invent에서 나온 **EKS Pod Identity** 다. 둘 다 ServiceAccount에 IAM Role을 연결해 Pod 안의 AWS SDK·CLI가 임시 자격증명을 쓰게 한다는 점은 같다.

차이는 "무엇을 신뢰하는가"에 있다. IRSA는 클러스터마다 다른 OIDC 공급자를 IAM에 등록하고 그 주체를 Trust Policy에 적는다. EKS Pod Identity는 `pods.eks.amazonaws.com` 서비스 주체 하나를 신뢰하고, 클러스터·namespace·ServiceAccount와 역할의 연결(association)은 EKS 쪽에서 관리한다. AWS 공식 문서도 비교 표 앞에서 "가능하면 EKS Pod Identity를 권장한다"고 적는다.

이 글에서는 IRSA가 클러스터 수가 늘 때 왜 번거로워지는지, EKS Pod Identity가 대신 무엇을 해 주는지, 실제 설정 코드와 IRSA에서 옮기는 순서·주의사항을 공식 문서 기준으로 정리한다.

## 1. IRSA의 구조와 운영 부담

IRSA의 흐름은 네 단계다.

1. ServiceAccount에 `eks.amazonaws.com/role-arn: arn:aws:iam::123456789012:role/my-role` 어노테이션을 단다.
2. 클러스터의 **Amazon EKS Pod Identity Webhook**(이름은 Pod Identity지만 IRSA 시절부터 쓰는 웹훅이다)이 Pod에 `AWS_ROLE_ARN`과 `AWS_WEB_IDENTITY_TOKEN_FILE`(`/var/run/secrets/eks.amazonaws.com/serviceaccount/token`) 환경변수, audience `sts.amazonaws.com`·만료 24시간의 프로젝션 토큰을 주입한다.
3. Pod 안의 AWS SDK가 그 토큰을 가지고 STS의 `sts:AssumeRoleWithWebIdentity`를 직접 호출한다. STS는 JWT 발급자(issuer)가 IAM에 등록된 OIDC 공급자와 같은지, 서명·audience·Condition이 맞는지 검증한다.
4. 통과하면 STS가 `AccessKeyId`·`SecretAccessKey`·`SessionToken`을 돌려주고, SDK는 그 임시 자격증명으로 S3 등을 호출한다.

기본 Trust Policy는 이런 모양이다. 클러스터 고유의 OIDC URL과 namespace·ServiceAccount가 정책 안에 박힌다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::123456789012:oidc-provider/oidc.eks.ap-northeast-2.amazonaws.com/id/EXAMPLED539D4633E53DE1B71EXAMPLE"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "oidc.eks.ap-northeast-2.amazonaws.com/id/EXAMPLED539D4633E53DE1B71EXAMPLE:sub": "system:serviceaccount:my-app:my-app-sa"
        }
      }
    }
  ]
}
```

운영에서 부담이 되는 지점은 공식 비교 문서가 짚는 그대로다.

- **클러스터마다 OIDC 공급자 등록** — EKS 클러스터마다 고유한 OIDC 발급자 URL이 있어, IRSA를 쓰려면 클러스터마다 IAM OIDC 공급자를 하나씩 만들어야 한다. IAM의 OIDC 공급자 기본 한도는 계정당 100개라, 클러스터가 100개를 넘으면 IRSA로는 더 만들 수 없다.
- **Trust Policy에 클러스터 OIDC URL 하드코딩** — 같은 역할을 새 클러스터(예: 블루·그린 업그레이드, 페일오버 테스트)에서 쓰려면 그 클러스터의 OIDC 공급자 ARN을 신뢰 정책에 추가해야 한다. Trust Policy 기본 크기는 2,048자로, 보통 한 정책에 신뢰 관계 4개 정도(한도를 늘려도 보통 8개)만 넣을 수 있다.
- **Pod마다 STS 호출** — SDK가 Pod마다 `AssumeRoleWithWebIdentity`를 호출한다. SDK 로직에 따라 불필요한 호출이 생기고, STS API 할당량을 쓰다 스로틀을 만날 수 있다.
- **세션 태그 미지원** — IRSA 임시 자격증명에는 세션 태그가 없다. 역할 하나를 공유하면 그 역할의 모든 권한이 모든 Pod에 그대로 간다(ABAC 불가).
- **권한 경계** — OIDC 공급자 생성과 Trust Policy 수정은 IAM 관리자 업무이고, 클러스터 관리자는 IAM 쪽 권한이 필요해 협업이 늘어난다.

IRSA의 장점도 분명하다. EKS뿐 아니라 Amazon EKS Anywhere, Red Hat OpenShift Service on AWS(ROSA), EC2 위 자체 관리 Kubernetes에서도 동작하고, 지원되는 모든 EKS 버전에서 쓸 수 있다(단, Outposts 로컬 클러스터에서는 쓸 수 없다).

## 2. EKS Pod Identity 동작 흐름 (6단계)

EKS Pod Identity는 OIDC 공급자 대신 **EKS Auth API**(`AssumeRoleForPodIdentity`)와 **노드마다 도는 Pod Identity Agent**를 더한다. 전체 흐름은 여섯 단계다.

![EKS Pod Identity vs IRSA 아키텍처 비교 다이어그램](/assets/images/2026-12-25-aws-eks-pod-identity-vs-irsa/eks-pod-identity-architecture.png)

1. **Pod 사양에 환경변수·토큰 주입** — association이 있는 ServiceAccount를 쓰는 Pod가 생성되면, EKS가 `AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials`와 `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token` 환경변수, audience `pods.eks.amazonaws.com`·만료 24시간의 프로젝션 토큰 볼륨을 자동으로 붙인다. ServiceAccount에 어노테이션을 달지 않는다.
2. **SDK가 노드 로컬 에이전트에 요청** — 컨테이너 안 AWS SDK는 기본 자격증명 체인의 컨테이너 자격증명 프로바이더로 이 로컬 엔드포인트에 HTTP 요청을 보낸다. Agent는 노드에서 hostNetwork로 `169.254.170.23`(IPv4) · `[fd00:ec2::23]`(IPv6)의 80·2703 포트를 사용한다.
3. **EKS Pod Identity Agent가 EKS Auth API 호출** — 같은 노드의 Agent(DaemonSet)가 프로젝션 토큰을 `AssumeRoleForPodIdentity`로 보낸다. 노드 IAM 역할에 `eks-auth:AssumeRoleForPodIdentity` 권한이 필요하며, 이는 AWS 관리형 정책 `AmazonEKSWorkerNodePolicy`에 포함되어 있다.
4. **EKS Auth API가 검증 후 STS AssumeRole** — EKS Auth API가 JWT와 association(클러스터·namespace·ServiceAccount ↔ 역할)을 검증하고, STS의 `AssumeRole`(+`TagSession`)로 역할을 위임한다. Trust Policy의 주체는 `pods.eks.amazonaws.com` 서비스 주체 하나다. 세션 태그 6개(`eks-cluster-arn`, `eks-cluster-name`, `kubernetes-namespace`, `kubernetes-service-account`, `kubernetes-pod-name`, `kubernetes-pod-uid`)가 자동으로 붙는다.
5. **임시 자격증명 반환·캐시** — Agent가 받은 임시 자격증명을 SDK에 돌려준다. Agent는 자격증명을 캐시한다. 대상 역할(target role) 없는 일반 association은 6시간, 대상 역할을 함께 쓰면 59분이다.
6. **SDK가 AWS 서비스 호출** — SDK는 그 자격증명으로 Amazon S3 같은 서비스를 호출한다. CloudTrail에는 역할 세션 이름이 `eks-<cluster>-<pod>-<UUID>` 형식으로 남는다.

여기서 중요한 차이는 세 가지다. 첫째, 신뢰의 주체가 클러스터별 OIDC URL이 아니라 고정된 서비스 주체 `pods.eks.amazonaws.com` 하나라 **같은 역할을 새 클러스터에서 Trust Policy 수정 없이 재사용**할 수 있다. 둘째, STS 호출이 Pod마다가 아니라 **노드마다 한 번**으로 줄어든다. 셋째, 클러스터 안 Kubernetes 오브젝트를 건드리지 않고 EKS API(association)로 연결을 관리한다.

## 3. IRSA vs EKS Pod Identity 비교

공식 문서의 비교 표와 제약사항을 합쳐 정리하면 다음과 같다.

| 항목 | IRSA | EKS Pod Identity |
| --- | --- | --- |
| Trust Policy 주체 | 클러스터마다 다른 OIDC 공급자 ARN (`Federated`) + `Condition`(`sub`) | 서비스 주체 `pods.eks.amazonaws.com` 하나 (`sts:AssumeRole`, `sts:TagSession`) |
| 클러스터 간 Role 재사용 | 새 클러스터마다 Trust Policy에 OIDC 공급자 ARN 추가 | 한 번 설정 후 Trust Policy 수정 없이 재사용 |
| 확장성 한도 | 클러스터당 IAM OIDC 공급자 1개 필요 · 계정당 100개 한도 · Trust Policy 2,048자(관계 약 4개, 최대 약 8개) | OIDC 공급자 불필요(한도 없음) · 클러스터당 association 5,000개 |
| 자격증명 발급 | Pod의 SDK가 STS `AssumeRoleWithWebIdentity`를 직접 호출(할당량 사용, 스로틀 가능) | EKS Auth가 역할 수행 · Pod은 STS를 호출하지 않음(노드당 Agent 1회) |
| 세션 태그(ABAC) | 미지원 | 기본 활성 · 6개 세션 태그 자동 부착 · 조건 키·`${aws:PrincipalTag/...}` 활용 가능 |
| 설정 위치 | IAM(OIDC 공급자·Trust Policy) + Kubernetes(SA annotation) | EKS(association) + IAM(Trust Policy 한 번) · Kubernetes 오브젝트 변경 없음 |
| 지원 환경 | EKS, EKS Anywhere, ROSA, EC2 자체 관리 Kubernetes (Outposts 로컬 클러스터 불가) | Amazon EKS 전용 (EKS Auto Mode는 에이전트 내장) |
| 노드·런타임 제약 | Fargate·Windows 등 폭넓게 지원 | Linux Amazon EC2 노드만 — Fargate(Linux·Windows) 미지원, Windows EC2 노드 미지원, Outposts·EKS Anywhere 미지원 |
| 클러스터 버전 | 지원되는 모든 EKS 버전 | 지원되는 모든 EKS 버전 (Kubernetes 1.28은 platform `eks.4` 이상) |

그 밖에 공식 문서가 명시하는 Pod Identity 제약·특징이다.

- **ServiceAccount 하나에 역할 하나** — association 하나가 (클러스터, namespace, ServiceAccount)와 IAM Role 하나를 1:1로 묶는다. 역할은 클러스터와 **같은 AWS 계정**에 있어야 한다. 다른 계정의 리소스는 대상 역할(target role)로 역할 체이닝하거나 IAM 역할 위임으로 접근한다.
- **결과적 일관성(eventual consistency)** — association 생성·변경은 API 응답 후에도 수 초~수 초 이상 반영 지연이 있을 수 있다. 고가용성 코드 경로에서 만들지 말고, 초기화·배포 단계에서 다룬다.
- **Association은 Kubernetes 오브젝트가 아니다** — 클러스터 안에 association 정보를 담은 오브젝트가 없고, ServiceAccount에 어노테이션도 달지 않는다. 이름만 같은 namespace·ServiceAccount·Role이면 클러스터에 아직 없어도 association을 먼저 만들 수 있다.

### AWS SDK 최소 버전

Pod Identity 자격증명은 SDK 기본 자격증명 체인의 컨테이너 자격증명 프로바이더로 전달되므로, SDK·CLI가 이를 지원해야 한다. 공식 문서 기준 최소 버전은 다음과 같다.

| SDK / CLI | 최소 버전 |
| --- | --- |
| Python (Boto3 / botocore) | 1.34.41 |
| AWS CLI | 2.15.0 (v1은 1.30.0) |
| Java (v2) | 2.21.30 |
| Java (v1) | 1.12.746 |
| Go (v1) | v1.47.11 |
| Go (v2) | release-2023-11-14 |
| JavaScript (v3) | v3.458.0 |
| JavaScript (v2) | 2.1550.0 |
| .NET | 3.7.734.0 |
| Ruby | 3.188.0 |
| PHP | 3.289.0 |
| Rust | release-2024-03-13 |
| C++ | 1.11.263 |
| Kotlin | v1.0.1 |
| PowerShell | 4.1.502 |

## 4. 실전 설정: 신뢰 정책 · 에이전트 · association · Terraform

### 4-1. IAM Role 신뢰 정책

최소 구성은 `pods.eks.amazonaws.com`을 신뢰하고 `sts:AssumeRole`과 `sts:TagSession`을 허용하는 문장 하나다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowEksAuthToAssumeRoleForPodIdentity",
      "Effect": "Allow",
      "Principal": {
        "Service": "pods.eks.amazonaws.com"
      },
      "Action": [
        "sts:AssumeRole",
        "sts:TagSession"
      ]
    }
  ]
}
```

역할 하나를 여러 ServiceAccount·클러스터에서 안전하게 나눠 쓰려면, Pod Identity가 붙이는 세션 태그를 조건으로 걸어 범위를 좁힌다. 예를 들어 특정 클러스터의 특정 namespace·ServiceAccount만 이 역할을 맡게 하려면 다음과 같이 쓴다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowEksAuthToAssumeRoleForPodIdentity",
      "Effect": "Allow",
      "Principal": {
        "Service": "pods.eks.amazonaws.com"
      },
      "Action": [
        "sts:AssumeRole",
        "sts:TagSession"
      ],
      "Condition": {
        "StringEquals": {
          "aws:RequestTag/eks-cluster-arn": "arn:aws:eks:ap-northeast-2:123456789012:cluster/my-cluster",
          "aws:RequestTag/kubernetes-namespace": "my-app",
          "aws:RequestTag/kubernetes-service-account": "my-app-sa"
        }
      }
    }
  ]
}
```

`aws:RequestTag/...` 조건을 쓰려면 `sts:TagSession` 권한이 필요하고, association에서 세션 태그를 끄면(`--disable-session-tags`) 조건이 성립하지 않는다. 교차 서비스 혼동 대리인(confused deputy) 방지를 위해 `aws:SourceAccount`, `aws:SourceArn` 조건을 함께 두는 구성도 흔하다.

### 4-2. EKS Pod Identity Agent 애드온 설치

클러스터당 한 번 설치하면 된다. EKS Auto Mode 클러스터에는 이미 내장되어 있으므로 설치하지 않는다.

```bash
aws eks create-addon \
  --cluster-name my-cluster \
  --addon-name eks-pod-identity-agent \
  --region ap-northeast-2
```

설치 후 애드온 상태와 Pod를 확인한다.

```bash
aws eks describe-addon \
  --cluster-name my-cluster \
  --addon-name eks-pod-identity-agent \
  --query "addon.{Status:status,Version:addonVersion}" \
  --output table

kubectl get pods -n kube-system | grep eks-pod-identity-agent
```

애드온은 `kube-system`에 DaemonSet으로 뜨고 hostNetwork로 `169.254.170.23:80`, `[fd00:ec2::23]:80`, 2703 포트를 쓴다. IRSA처럼 `service-account-role-arn`으로 IAM 역할을 주지 않는다. 권한은 **노드 IAM 역할**에 붙으며(`AmazonEKSWorkerNodePolicy`에 `eks-auth:AssumeRoleForPodIdentity` 포함), 노드가 EKS Auth API(`eks-auth.<region>.amazonaws.com`)에 닿아야 한다. 노드가 프라이빗 서브넷에 있고 NAT가 없다면 AWS PrivateLink 인터페이스 엔드포인트 `com.amazonaws.<region>.eks-auth`를 만든다.

### 4-3. Association 생성

ServiceAccount는 어노테이션 없이 이름과 namespace만 정하면 된다.

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: my-app-sa
  namespace: my-app
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-app
  namespace: my-app
spec:
  selector:
    matchLabels:
      app: my-app
  template:
    metadata:
      labels:
        app: my-app
    spec:
      serviceAccountName: my-app-sa
      containers:
        - name: my-app
          image: 123456789012.dkr.ecr.ap-northeast-2.amazonaws.com/my-app:latest
```

AWS CLI로 역할과 ServiceAccount를 연결한다.

```bash
aws eks create-pod-identity-association \
  --cluster-name my-cluster \
  --namespace my-app \
  --service-account my-app-sa \
  --role-arn arn:aws:iam::123456789012:role/my-app-pod-identity-role \
  --region ap-northeast-2
```

응답의 `association.associationId`(`a-...`)와 `associationArn`을 기록해 둔다. association에 선택 옵션을 줄 수도 있다.

- `--target-role-arn` — 다른 계정의 대상 역할로 역할 체이닝(교차 계정 접근)
- `--disable-session-tags` — 자동 세션 태그 비활성화
- `--policy` — 역할 정책 위에 추가로 거는 세션 정책(권한의 교집합). 세션 정책은 세션 태그를 비활성화해야 쓸 수 있다
- `--tags` — association 리소스 태그

### 4-4. Terraform 예시

```hcl
data "aws_iam_policy_document" "pod_identity_assume" {
  statement {
    sid     = "AllowEksAuthToAssumeRoleForPodIdentity"
    effect  = "Allow"
    actions = ["sts:AssumeRole", "sts:TagSession"]

    principals {
      type        = "Service"
      identifiers = ["pods.eks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "app" {
  name               = "my-app-pod-identity-role"
  assume_role_policy = data.aws_iam_policy_document.pod_identity_assume.json
}

resource "aws_iam_role_policy_attachment" "app_s3_readonly" {
  role       = aws_iam_role.app.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonS3ReadOnlyAccess"
}

resource "aws_eks_addon" "pod_identity_agent" {
  cluster_name = aws_eks_cluster.this.name
  addon_name   = "eks-pod-identity-agent"
}

resource "aws_eks_pod_identity_association" "app" {
  cluster_name    = aws_eks_cluster.this.name
  namespace       = "my-app"
  service_account = "my-app-sa"
  role_arn        = aws_iam_role.app.arn
}
```

`aws_eks_pod_identity_association`의 선택 인자는 `target_role_arn`, `disable_session_tags`, `policy`, `tags`다. `policy`(인라인 세션 정책)를 쓰려면 `disable_session_tags = true`가 필요하다. 이미 콘솔·CLI로 만든 association은 `cluster_name,association_id` 형식으로 `terraform import`할 수 있다.

### 4-5. 세션 태그로 역할 하나를 여러 워크로드에 나눠 쓰기 (ABAC)

Pod Identity는 기본으로 클러스터·namespace·ServiceAccount·Pod 정보를 세션 태그로 붙인다. IAM 정책에서 `${aws:PrincipalTag/...}`로 참조하면 역할 하나를 여러 팀·클러스터에 공유하면서도 리소스 접근을 태그 기준으로 가를 수 있다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:GetObjectTagging"],
      "Resource": "*",
      "Condition": {
        "StringEquals": {
          "s3:ExistingObjectTag/eks-cluster-name": "${aws:PrincipalTag/eks-cluster-name}"
        }
      }
    }
  ]
}
```

세션 태그는 역할 체이닝 시 다른 계정의 `AssumeRole`로 전달(transitive)된다. Pod Identity가 `AssumeRole`에 임의의 커스텀 태그를 더할 수는 없고, IAM 역할 자체에 붙인 태그는 같은 `${aws:PrincipalTag/<키>}` 형식으로 쓸 수 있다. 세션 태그와 역할 태그가 충돌하면 세션 태그(예: `eks-cluster-name`)가 우선한다.

## 5. 설정 확인 명령어

```bash
# 1) association 목록
aws eks list-pod-identity-associations \
  --cluster-name my-cluster \
  --query "associations[].{Id:associationId,NS:namespace,SA:serviceAccount,Role:roleArn}" \
  --output table

# 2) 특정 association 상세
aws eks describe-pod-identity-association \
  --cluster-name my-cluster \
  --association-id a-abcdefghijklmnop1

# 3) Pod에 주입된 환경변수 확인 (AWS_CONTAINER_CREDENTIALS_FULL_URI)
kubectl describe pod -n my-app -l app=my-app | grep -E "AWS_CONTAINER_|eks-pod-identity-token"

kubectl exec -n my-app deploy/my-app -- printenv AWS_CONTAINER_CREDENTIALS_FULL_URI
# http://169.254.170.23/v1/credentials

# 4) 실제로 어떤 자격증명인지 확인 (컨테이너에 AWS CLI가 있을 때)
kubectl exec -n my-app deploy/my-app -- aws sts get-caller-identity
```

`get-caller-identity`의 ARN이 `arn:aws:sts::123456789012:assumed-role/my-app-pod-identity-role/eks-my-cluster-my-app-...` 형태로 나오면 Pod Identity로 붙은 것이다. CloudTrail에는 `AssumeRoleForPodIdentity`(EKS Auth) 이벤트와, 그 세션으로 호출된 S3 등의 이벤트가 남는다. 애초에 association이 만들어졌는지, role ARN·namespace·ServiceAccount가 정확한지부터 보면 원인을 빨리 좁힐 수 있다.

## 6. IRSA에서 EKS Pod Identity로 전환하기 — 절차와 주의사항

### 6-1. 공존과 자격증명 우선순위

두 방식은 같은 클러스터·같은 역할에서 공존할 수 있다. IAM Role Trust Policy에 IRSA용 OIDC Federated 문장과 Pod Identity용 `pods.eks.amazonaws.com` 문장을 함께 두면 전환 기간에 양쪽 Pod가 모두 동작한다.

여기서 가장 헷갈리는 지점이 **자격증명 우선순위**다. AWS 공식 문서는 EKS Pod Identity 자격증명이 기본 자격증명 체인의 **컨테이너 자격증명 프로바이더** 단계에 들어간다고 적는다. 즉 "지금 쓰는 자격증명이 체인에서 더 앞서 있으면 association을 만들어도 그 자격증명이 계속 쓰인다". IRSA가 남기는 `AWS_ROLE_ARN`·`AWS_WEB_IDENTITY_TOKEN_FILE`은 **웹 아이덴티티 프로바이더** 단계로, 대표적으로 Boto3 기준 체인 순서상 웹 아이덴티티(5번)가 컨테이너 자격증명(11번)보다 앞이다.

그래서 이렇게 동작한다.

- ServiceAccount에 IRSA 어노테이션이 남아 있으면, Pod에는 IRSA 환경변수와 Pod Identity 환경변수가 함께 들어갈 수 있고, SDK는 앞선 단계인 **IRSA 자격증명을 계속 사용**한다. association을 만들고 콘솔에서 Success를 봤어도 실제 호출은 `AssumeRoleWithWebIdentity`로 나간다.
- 반대로 전환을 마치려면 **IRSA 어노테이션을 제거하고 Pod를 재시작**해 Pod Identity 환경변수만 남겨야 한다.

또 같은 이유로, 앱이 직접 `AWS_ACCESS_KEY_ID`·`AWS_SECRET_ACCESS_KEY`·`AWS_PROFILE` 같은 더 앞선 자격증명을 설정하고 있으면 Pod Identity보다 그것이 우선한다. SDK 설정에 `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`가 있으면 `AWS_CONTAINER_CREDENTIALS_FULL_URI`가 무시되는 것도 함께 확인한다.

### 6-2. 전환 순서

1. **애드온 설치** — 클러스터에 `eks-pod-identity-agent` 애드온을 설치하고 `kubectl get pods -n kube-system | grep eks-pod-identity-agent`로 Running을 확인한다(EKS Auto Mode는 생략).
2. **Trust Policy에 Pod Identity 문장 추가** — 기존 IRSA용 Federated 문장은 그대로 두고, `pods.eks.amazonaws.com` + `sts:AssumeRole`·`sts:TagSession` 문장을 추가한다. 전환 중에는 두 주체가 모두 신뢰된다.
3. **Association 생성** — 기존 ServiceAccount와 같은 namespace·이름, 기존 IAM Role로 association을 만든다.
4. **Pod 재시작 후 확인** — 새 Pod에 `AWS_CONTAINER_CREDENTIALS_FULL_URI`와 토큰 파일이 붙는지, `aws sts get-caller-identity`와 CloudTrail이 어느 경로(IRSA `AssumeRoleWithWebIdentity`인지 Pod Identity `AssumeRoleForPodIdentity`인지)로 찍히는지 확인한다. 이 시점에는 IRSA 어노테이션이 남아 있으면 IRSA가 우선할 수 있다.
5. **IRSA 어노테이션 제거 · 재시작** — ServiceAccount 매니페스트(그리고 Helm 값·GitOps 소스)에서 `eks.amazonaws.com/role-arn` 어노테이션을 지우고 `kubectl rollout restart deployment/my-app`로 Pod를 새로 띄운다. 새 Pod에서 `AWS_CONTAINER_CREDENTIALS_FULL_URI`만 있고, CloudTrail에 `AssumeRoleForPodIdentity`와 성공한 S3 호출이 보이는지 확인한다.
6. **IRSA 신뢰 정리** — 모든 Pod가 Pod Identity로 넘어간 것을 확인한 뒤 Trust Policy에서 OIDC Federated 문장을 제거한다. 다른 클러스터·역할에서 IRSA를 더 쓰지 않으면 해당 IAM OIDC 공급자도 삭제한다.

순서를 바꾸면 문제가 된다. **association을 만들기 전에 어노테이션을 먼저 제거하면** 새 Pod가 아무 자격증명도 못 받아 노드 역할(IMDS)로 떨어질 수 있다. 반대로 **어노테이션을 제거하지 않고 재시작만 하면** 웹훅이 IRSA 환경변수를 다시 주입하므로, 콘솔만 보면 전환된 것처럼 보이지만 실제로는 계속 IRSA로 동작한다.

### 6-3. 전환·운영 시 주의사항

- **캐시와 반영 지연** — Agent는 자격증명을 캐시한다(일반 association은 6시간, 대상 역할을 쓰면 59분). association의 `roleArn`·세션 정책·대상 역할을 바꿔도 **기존 캐시는 즉시 리셋되지 않는다.** 변경을 바로 반영하려면 Pod를 재생성해야 하고, association 생성·변경 자체도 반영까지 수 초가 걸릴 수 있다.
- **세션 태그와 `sts:TagSession`** — 신뢰 정책에 `aws:RequestTag/...` 조건을 걸었다면 `sts:TagSession`을 빠뜨리거나 association에서 세션 태그를 끄면 안 된다. 인라인 세션 정책(`policy`)은 세션 태그를 끈 경우에만 쓸 수 있다. 세션 태그·정책을 합친 크기가 커져 `PackedPolicyTooLarge` 오류가 나면 세션 태그를 끄거나 정책 크기를 줄인다.
- **노드 역할과 네트워크** — Agent는 노드 IAM 역할(`AmazonEKSWorkerNodePolicy`의 `eks-auth:AssumeRoleForPodIdentity`)로 EKS Auth API를 호출한다. 프라이빗 서브넷이면 NAT 또는 `com.amazonaws.<region>.eks-auth` 인터페이스 엔드포인트가 필요하다. 노드가 ECR 이미지를 받을 수 있어야 애드온 Pod도 뜬다.
- **지원 범위** — Pod Identity는 Linux Amazon EC2 노드에서만 동작한다. Fargate(Linux·Windows)와 Windows EC2 노드, Outposts, EKS Anywhere, EC2 자체 관리 Kubernetes는 지원하지 않는다. Fargate 프로파일이나 Windows 노드 그룹에 AWS 권한이 필요한 워크로드가 있다면 그 워크로드는 IRSA로 남겨 두고 공존시키는 편이 낫다.
- **IPv6 클러스터** — Agent는 기본으로 IPv4·IPv6를 모두 듣는다. IPv6를 비활성화한 클러스터에서는 Agent도 IPv6를 끄도록 설정(`-b 169.254.170.23`)하지 않으면 Agent가 뜨지 않는다. IPv6 클러스터에서 Pod에는 `AWS_CONTAINER_CREDENTIALS_FULL_URI=http://[fd00:ec2::23]/v1/credentials`가 주입되는데, 대괄호가 붙은 IPv6 호스트를 검증하지 못하던 SDK 버그(예: Java v2는 2.48.1, C++는 1.11.726에서 수정)가 있었다. IPv6 클러스터라면 SDK·CLI 버전을 먼저 확인한다.
- **프록시·Security Groups for Pods** — 프록시를 쓰는 Pod는 `NO_PROXY`에 `169.254.170.23`와 `[fd00:ec2::23]`을 넣어야 한다. Security Groups for Pods(VPC CNI)를 쓰면 `ENABLE_POD_ENI=true`, `POD_SECURITY_GROUP_ENFORCING_MODE=standard` 설정이 필요하다.
- **hostNetwork Pod** — `hostNetwork: true` Pod는 IMDS 접근이 항상 가능하지만, SDK·CLI는 가능한 경우 Pod Identity 자격증명을 사용한다.
- **교차 계정** — Pod Identity 역할은 클러스터와 같은 계정에 있어야 한다(IAM PassRole 요건). 다른 계정 리소스는 association의 대상 역할(target role)로 역할 체이닝하거나 IAM 역할 위임으로 접근하고, 세션 태그가 대상 역할의 Trust Policy 조건으로 전달된다. 세션 태그를 껐다면 `sts:ExternalId`에 `region/account/cluster/namespace/serviceaccount` 형식 값이 설정된다.

## 7. 적용 체크리스트

1. 클러스터가 지원 버전인지(1.28이면 platform `eks.4` 이상), 워크로드가 Linux Amazon EC2 노드에서 도는지 확인한다. Fargate·Windows·Outposts 워크로드는 IRSA로 남긴다.
2. `eks-pod-identity-agent` 애드온을 설치하고 `kube-system`의 Agent Pod가 Running인지 본다(EKS Auto Mode는 내장).
3. 노드 IAM 역할에 `AmazonEKSWorkerNodePolicy`(=`eks-auth:AssumeRoleForPodIdentity`)가 있는지, 프라이빗 서브넷이면 `com.amazonaws.<region>.eks-auth` 인터페이스 엔드포인트가 있는지 확인한다.
4. IAM Role Trust Policy에 `pods.eks.amazonaws.com` + `sts:AssumeRole`·`sts:TagSession`을 추가한다. 조건을 걸 거면 `aws:RequestTag/...`와 세션 태그 활성 상태를 맞춘다.
5. ServiceAccount 이름·namespace를 확정하고 association을 만든다(CLI 또는 Terraform).
6. 컨테이너 SDK·CLI가 최소 버전 이상인지 확인하고, Pod를 재시작해 `AWS_CONTAINER_CREDENTIALS_FULL_URI`와 토큰 마운트를 본다.
7. `aws sts get-caller-identity`와 CloudTrail의 `AssumeRoleForPodIdentity`로 실제 사용 경로를 확인한다.
8. IRSA에서 옮기는 경우 어노테이션 제거 → `rollout restart` → 확인 → OIDC 신뢰 문장·공급자 정리 순으로 마무리한다.
9. 프록시(`NO_PROXY`), IPv6, Security Groups for Pods, 세션 태그 조건 여부를 점검한다.

## 정리

- IRSA는 클러스터마다 IAM OIDC 공급자(계정당 100개 한도)와 클러스터별 OIDC URL이 들어간 Trust Policy(2,048자 ≒ 관계 4개)를 필요로 하고, Pod마다 STS를 호출하며 세션 태그를 지원하지 않는다.
- EKS Pod Identity는 `pods.eks.amazonaws.com` 서비스 주체 하나와 association으로 동작한다. 역할을 클러스터 간에 재사용할 수 있고, STS 호출은 노드당 Agent 한 번으로 줄며, 클러스터·namespace·SA·Pod 세션 태그로 ABAC를 쓸 수 있다.
- 대신 Linux EC2 노드만 지원하고(Fargate·Windows 불가), 노드 역할에 `eks-auth:AssumeRoleForPodIdentity`, 프라이빗 서브넷이면 `eks-auth` PrivateLink가 필요하다.
- IRSA에서 전환할 때는 association을 먼저 만들고 → 확인 → 어노테이션 제거 → rollout restart → OIDC 정리 순으로 한다. 어노테이션이 남아 있으면 SDK 자격증명 체인에서 IRSA가 먼저 선택되므로, CloudTrail과 `get-caller-identity`로 확인하며 옮긴다.

## 참고

- Amazon EKS, Learn how EKS Pod Identity grants pods access to AWS services: https://docs.aws.amazon.com/eks/latest/userguide/pod-identities.html
- Amazon EKS, Understand how EKS Pod Identity works: https://docs.aws.amazon.com/eks/latest/userguide/pod-id-how-it-works.html
- Amazon EKS, Set up the Amazon EKS Pod Identity Agent: https://docs.aws.amazon.com/eks/latest/userguide/pod-id-agent-setup.html
- Amazon EKS, Assign an IAM role to a Kubernetes service account: https://docs.aws.amazon.com/eks/latest/userguide/pod-id-association.html
- Amazon EKS, Create IAM role with trust policy required by EKS Pod Identity: https://docs.aws.amazon.com/eks/latest/userguide/pod-id-role.html
- Amazon EKS, Use pod identity with the AWS SDK (최소 SDK 버전): https://docs.aws.amazon.com/eks/latest/userguide/pod-id-minimum-sdk.html
- Amazon EKS, Grant Pods access to AWS resources based on tags (ABAC): https://docs.aws.amazon.com/eks/latest/userguide/pod-id-abac.html
- Amazon EKS, Access AWS Resources using EKS Pod Identity Target IAM Roles: https://docs.aws.amazon.com/eks/latest/userguide/pod-id-assign-target-role.html
- Amazon EKS, Disable IPv6 in the EKS Pod Identity Agent: https://docs.aws.amazon.com/eks/latest/userguide/pod-id-agent-config-ipv6.html
- Amazon EKS, Granting Kubernetes workloads access to AWS using service accounts (IRSA vs Pod Identity 비교): https://docs.aws.amazon.com/eks/latest/userguide/service-accounts.html
- Amazon EKS, IAM roles for service accounts: https://docs.aws.amazon.com/eks/latest/userguide/iam-roles-for-service-accounts.html
- Amazon EKS, Configure Pods to use a Kubernetes service account (IRSA): https://docs.aws.amazon.com/eks/latest/userguide/pod-configuration.html
- Amazon EKS, Access Amazon EKS using AWS PrivateLink: https://docs.aws.amazon.com/eks/latest/userguide/vpc-interface-endpoints.html
- Amazon EKS API Reference, AssumeRoleForPodIdentity: https://docs.aws.amazon.com/eks/latest/APIReference/API_auth_AssumeRoleForPodIdentity.html
- AWS SDKs and Tools Reference Guide, Standardized credential providers: https://docs.aws.amazon.com/sdkref/latest/guide/standardized-credentials.html
- AWS SDKs and Tools Reference Guide, Container credential provider: https://docs.aws.amazon.com/sdkref/latest/guide/feature-container-credentials.html
- Boto3 Documentation, Credentials (자격증명 체인 순서): https://docs.aws.amazon.com/boto3/latest/guide/credentials.html
- Terraform Registry, aws_eks_pod_identity_association: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/eks_pod_identity_association
- Terraform Registry, aws_eks_addon: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/eks_addon
- AWS Containers Blog, Amazon EKS Pod Identity: a new way for applications on EKS to obtain IAM credentials (2023-12-28): https://aws.amazon.com/blogs/containers/amazon-eks-pod-identity-a-new-way-for-applications-on-eks-to-obtain-iam-credentials/
- AWS What's New, Amazon EKS Pod Identity (2023-11): https://aws.amazon.com/about-aws/whats-new/2023/11/amazon-eks-pod-identity/
