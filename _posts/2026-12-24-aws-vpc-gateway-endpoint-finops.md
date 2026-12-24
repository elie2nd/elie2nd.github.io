---
layout: post
title: "NAT Gateway 비용을 줄이는 가장 확실한 첫 단계: VPC Gateway Endpoint (S3 · DynamoDB)"
date: 2026-12-24 09:00:00 +0900
categories: [AWS, Networking, FinOps]
tags: [AWS, VPC, Gateway Endpoint, NAT Gateway, PrivateLink, FinOps, Terraform, S3, DynamoDB]
description: "프라이빗 서브넷의 S3·DynamoDB 트래픽이 NAT Gateway를 거치며 처리 요금이 쌓이는 구조를 짚고, 추가 요금이 없는 VPC Gateway Endpoint로 우회하는 방법을 비교 표, Terraform 예시, 검증 명령, 보안 정책, 주의사항까지 정리합니다."
---

## 들어가며

프라이빗 서브넷의 EC2·EKS 워크로드가 바깥으로 나가는 유일한 길을 NAT Gateway로 열어 두는 구성은 가장 흔한 VPC 설계다. 보안 그룹과 라우팅 테이블만 맞추면 인터넷이든 AWS 서비스든 전부 동작하니, 처음에는 문제가 없어 보인다.

문제는 청구서에서 드러난다. NAT Gateway는 시간당 요금과 처리한 GB당 요금을 함께 부과하고, 데이터 처리 요금은 **트래픽의 출발지와 목적지를 가리지 않는다**. 인터넷으로 나가는 트래픽뿐 아니라, 같은 리전의 Amazon S3와 Amazon DynamoDB로 가는 요청까지 전부 NAT Gateway를 거치면 GB당 요금이 붙는다. 이 트래픽은 AWS 데이터 전송 요금이 $0인데도 NAT 처리 요금은 그대로 나온다. AWS 기술 블로그도 "NAT Gateway 처리량의 큰 부분은 인터넷이 아니라 같은 리전의 AWS 서비스로 향하는 트래픽인 경우가 많다"고 짚는다.

S3와 DynamoDB에는 **VPC Gateway Endpoint**라는 무료 우회로가 있다. 엔드포인트를 만들고 라우팅 테이블에 연결하면 끝이고, 시간당 요금도 GB당 처리 요금도 없다. 이 글에서는 NAT Gateway 요금이 어디서 쌓이는지, Gateway Endpoint와 Interface Endpoint(PrivateLink)를 어떻게 골라야 하는지, Terraform·검증 명령·보안 정책까지 실무 순서대로 정리한다.

## 1. NAT Gateway 요금이 조용히 쌓이는 구조

프라이빗 서브넷 워크로드가 같은 리전의 S3 또는 DynamoDB 퍼블릭 엔드포인트로 요청을 보내면, 라우팅 테이블의 기본 경로(`0.0.0.0/0 → NAT Gateway`)를 타고 NAT Gateway → Internet Gateway를 거쳐 AWS 서비스 엔드포인트로 도착한다. 서울 리전(`ap-northeast-2`) 공개 요금 기준으로 이 경로에는 다음이 부과된다.

- **NAT Gateway 시간당 요금**: 게이트웨이당 시간당 $0.059 (월 730시간 기준 약 $43.07)
- **NAT Gateway 데이터 처리 요금**: 처리한 GB당 $0.059 (방향·목적지와 무관)
- **데이터 전송 요금**: 같은 리전의 AWS 서비스(DTO)는 $0. 인터넷으로 나가면 별도로 서울 리전 인터넷 DTO $0.126/GB(월 10TB 구간, 계정 합산 월 100GB 무료)

즉, S3 · DynamoDB로 가는 트래픽은 데이터 전송료가 0원인데 **NAT 처리 요금 $0.059/GB만 조용히 붙는다**. 월 10TB(10,240GB)를 같은 리전 S3로 보내는 워크로드라면 NAT Gateway 처리 요금 $604.16에, NAT Gateway 2개(AZ 2개)의 시간당 요금 $86.14가 더해져 월 약 **$690**이다. AZ 3개에 NAT Gateway를 하나씩 둔 구성이라면 트래픽이 없어도 시간당 요금만 월 $129.21이 나간다.

이런 트래픽은 생각보다 흔하다.

- **S3 로그·백업·데이터 레이크 적재**: CloudWatch Logs, 애플리케이션 로그, 배치 백업이 모두 S3로 올라간다.
- **ECR 이미지 풀**: Amazon ECR의 이미지 레이어는 S3에 저장된다. EKS 노드가 프라이빗 서브넷에 있고 ECR API·DKR용 인터페이스 엔드포인트가 없으면 이미지 풀 트래픽이 그대로 NAT를 탄다. ECR 인터페이스 엔드포인트(`ecr.api`, `ecr.dkr`)와 S3 게이트웨이 엔드포인트를 **함께** 두어야 이미지 풀 전체가 NAT를 우회한다.
- **DynamoDB 호출**: 세션·메타데이터·이벤트 저장이 DynamoDB로 나가는 경우가 많다.
- **SQS · Kinesis · 소수의 S3 프로모션 요청 등** 다른 서비스도 같은 구조로 요금이 붙는다.

아래 다이어그램은 Before(NAT Gateway 경유)와 After(VPC Gateway Endpoint 직결)의 경로와 요금을 비교한 것이다.

![NAT Gateway 경유(Before)와 VPC Gateway Endpoint 직결(After) 아키텍처 비교](/assets/images/2026-12-24-aws-vpc-gateway-endpoint-finops/vpc-gateway-endpoint-architecture.png)

### Before와 After에서 달라지는 것

- **Before** — 라우팅 테이블의 기본 경로가 `0.0.0.0/0 → NAT Gateway`다. S3 · DynamoDB 요청도 NAT Gateway → Internet Gateway를 거치고, 데이터 처리 요금 $0.059/GB가 붙는다.
- **After** — 라우팅 테이블에 AWS 관리형 prefix list(`com.amazonaws.ap-northeast-2.s3`, `com.amazonaws.ap-northeast-2.dynamodb`)를 목적지로 하는 경로가 추가되고 대상이 VPC Gateway Endpoint가 된다. S3 · DynamoDB 트래픽은 NAT Gateway를 거치지 않고 AWS 내부망으로 직결되며, 엔드포인트 자체에 대한 요금은 없다.

## 2. Gateway Endpoint vs Interface Endpoint (PrivateLink)

VPC 엔드포인트는 크게 게이트웨이 엔드포인트와 인터페이스 엔드포인트로 나뉜다. S3와 DynamoDB는 **두 유형을 모두 지원**하므로, 어떤 걸 쓸지 먼저 따져야 한다. 서울 리전 공개 요금(2026년 12월 기준)으로 비교하면 다음과 같다.

| 항목 | Gateway Endpoint | Interface Endpoint (AWS PrivateLink) |
| --- | --- | --- |
| 지원 대상 | Amazon S3, Amazon DynamoDB만 | ECR API/DKR, CloudWatch Logs, Secrets Manager, SQS, Kinesis, Systems Manager 등 대부분의 AWS 서비스 + 자체·파트너 서비스 |
| 시간당 요금 (서울) | **$0** | **AZ당 $0.013** (엔드포인트가 배치된 AZ마다) |
| 데이터 처리 요금 (서울) | **GB당 $0** | GB당 **$0.01** (월 1PB까지), 다음 4PB $0.006, 5PB 초과 $0.004 |
| 동작 방식 | 라우팅 테이블에 prefix list 경로 추가. ENI를 만들지 않고 AZ 개념이 없음 | 서브넷에 ENI를 만들어 서비스에 연결. 보안 그룹·Private DNS 사용 |
| 접근 범위 | VPC 내부에서만. 온프레미스(VPN·Direct Connect), 다른 리전의 피어링 VPC, Transit Gateway 경유 트래픽은 사용 불가 | 온프레미스·다른 리전에서도 사용 가능 (리전 간 엔드포인트 서비스 연결 및 전송 요금 별도) |
| 보안 제어 | 보안 그룹 아웃바운드 443에 prefix list 허용 + NACL은 prefix list의 CIDR로 허용 | 엔드포인트 보안 그룹·NACL |
| 리전 제약 | 같은 리전의 S3 · DynamoDB만 | 다른 리전의 엔드포인트 서비스에도 연결 가능 |
| 적합한 경우 | 같은 리전의 S3 · DynamoDB 접근 — 기본값 | 그 외 모든 AWS 서비스, 온프레미스·교차 리전 접근 |

정리하면 S3와 DynamoDB에는 **같은 리전이라면 Gateway Endpoint가 거의 항상 답이다**. 시간당 요금도 처리 요금도 0이고, ENI나 AZ를 추가로 관리할 필요도 없다. 다만 다음 경우에는 Interface Endpoint가 필요하다.

- 온프레미스 네트워크(VPN, Direct Connect), 다른 리전의 피어링 VPC, Transit Gateway에서 S3 · DynamoDB에 접근해야 할 때
- 리전을 넘어 다른 리전의 엔드포인트 서비스에 연결해야 할 때

Interface Endpoint는 트래픽이 적으면 오히려 비쌀 수 있다. AZ 하나에 엔드포인트 하나를 두면 고정비가 월 $9.49(730 × $0.013)이고, NAT Gateway 대비 GB당 절감액은 $0.049($0.059 − $0.01)다. **AZ당 월 약 194GB 이하**로 쓰는 서비스라면 인터페이스 엔드포인트를 만드는 것이 더 비싸다. 서비스마다 무작정 만들지 말고, NAT Gateway를 타는 트래픽이 많은 서비스부터 골라 붙이는 편이 낫다.

참고로 2022년 4월부터 인터페이스 엔드포인트를 거치는 같은 리전 AZ 간 트래픽에는 별도 데이터 전송 요금이 부과되지 않는다. 처리 요금만 계산하면 된다.

## 3. Terraform으로 S3 · DynamoDB Gateway Endpoint 만들기

필요한 것은 엔드포인트 리소스 2개뿐이다. `route_table_ids`에 프라이빗 서브넷이 연결된 라우팅 테이블을 지정하면 AWS가 prefix list 경로를 자동으로 추가하고, 라우팅 테이블 연결을 해제하거나 엔드포인트를 삭제하면 그 경로도 자동으로 지운다. 이 경로는 콘솔에서 직접 수정하거나 삭제할 수 없다.

```hcl
variable "aws_region" {
  default = "ap-northeast-2"
}

variable "vpc_id" {
  type = string
}

variable "private_route_table_ids" {
  description = "프라이빗 서브넷이 연결된 라우팅 테이블 ID 목록"
  type        = list(string)
}

# --- Amazon S3 Gateway Endpoint ---
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = var.vpc_id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = var.private_route_table_ids

  tags = {
    Name = "vpce-s3-gateway"
  }
}

# --- Amazon DynamoDB Gateway Endpoint ---
resource "aws_vpc_endpoint" "dynamodb" {
  vpc_id            = var.vpc_id
  service_name      = "com.amazonaws.${var.aws_region}.dynamodb"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = var.private_route_table_ids

  tags = {
    Name = "vpce-dynamodb-gateway"
  }
}

output "s3_vpc_endpoint_id" {
  value = aws_vpc_endpoint.s3.id
}

output "dynamodb_vpc_endpoint_id" {
  value = aws_vpc_endpoint.dynamodb.id
}
```

`aws_vpc_endpoint`의 `vpc_endpoint_type` 기본값은 `Gateway`지만, 의도가 드러나도록 명시하는 편이 좋다. 게이트웨이 엔드포인트에는 `private_dns_enabled`나 `subnet_ids`를 쓰지 않는다.

### 엔드포인트 정책으로 허용 범위 좁히기 (선택)

기본 엔드포인트 정책은 전체 허용이다. 게이트웨이 엔드포인트는 `Principal`을 반드시 `"*"`로 두어야 하고, 특정 주체를 제한하려면 `aws:PrincipalArn` 같은 조건 키를 쓴다. S3 엔드포인트에서 이 VPC가 특정 버킷에만 접근하도록 좁히는 예시는 다음과 같다.

```hcl
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = var.vpc_id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = var.private_route_table_ids

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowAppBucketsOnly"
        Effect    = "Allow"
        Principal = "*"
        Action    = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"]
        Resource = [
          "arn:aws:s3:::my-app-bucket",
          "arn:aws:s3:::my-app-bucket/*",
        ]
      }
    ]
  })

  tags = {
    Name = "vpce-s3-gateway"
  }
}
```

DynamoDB 엔드포인트도 같은 방식으로 특정 테이블 ARN만 허용하는 정책을 붙일 수 있다. 엔드포인트 정책은 identity 기반 정책이나 리소스 기반 정책을 대체하지 않고 그 위에 추가로 동작한다는 점을 기억하자.

## 4. 적용 후 제대로 동작하는지 확인하기

엔드포인트를 만들었다고 끝이 아니다. 라우팅 테이블 연결, prefix list 경로, 실제 트래픽 감소까지 세 단계로 확인한다.

### 4-1. 엔드포인트 상태와 연결된 라우팅 테이블

```bash
aws ec2 describe-vpc-endpoints \
  --filters "Name=vpc-id,Values=vpc-0123456789abcdef0" "Name=vpc-endpoint-type,Values=Gateway" \
  --query "VpcEndpoints[].{Id:VpcEndpointId,Service:ServiceName,State:State,RouteTables:RouteTableIds}" \
  --output table
```

`State`가 `available`이고 `RouteTables`에 프라이빗 라우팅 테이블 ID가 들어 있으면 된다.

### 4-2. 라우팅 테이블의 prefix list 경로

```bash
aws ec2 describe-route-tables \
  --route-table-ids rtb-0123456789abcdef0 \
  --query "RouteTables[0].Routes[?DestinationPrefixListId != null].{PrefixList:DestinationPrefixListId,Target:GatewayId,State:State}" \
  --output table
```

`DestinationPrefixListId`와 `Target`이 `vpce-...`인 경로가 S3용·DynamoDB용으로 각각 하나씩 보여야 한다. prefix list ID가 궁금하면 AWS 관리형 prefix list를 직접 조회할 수 있다.

```bash
aws ec2 describe-prefix-lists --region ap-northeast-2 \
  --query "PrefixLists[?PrefixListName=='com.amazonaws.ap-northeast-2.s3' || PrefixListName=='com.amazonaws.ap-northeast-2.dynamodb'].{Name:PrefixListName,Id:PrefixListId,Cidrs:Cidrs}" \
  --output table
```

### 4-3. NAT Gateway 트래픽이 줄었는지 확인

NAT Gateway는 CloudWatch의 `AWS/NATGateway` 네임스페이스로 1분 간격 지표를 보낸다. `BytesOutToDestination`은 NAT Gateway에서 목적지로 나간 바이트, `BytesInFromDestination`은 목적지에서 NAT Gateway로 돌아온 바이트다. 엔드포인트를 붙이기 전후로 이 값이 줄면 효과가 있다.

```bash
aws cloudwatch get-metric-statistics \
  --namespace AWS/NATGateway \
  --metric-name BytesOutToDestination \
  --dimensions Name=NatGatewayId,Value=nat-0a1b2c3d \
  --start-time 2026-12-01T00:00:00Z \
  --end-time 2026-12-24T00:00:00Z \
  --period 86400 --statistics Sum \
  --query "sort_by(Datapoints,&Timestamp)[].{Time:Timestamp,Bytes:Sum}" \
  --output table
```

처리량을 집계할 때는 `BytesOutToDestination`+`BytesOutToSource` 쌍 또는 `BytesInFromSource`+`BytesInFromDestination` 쌍 중 **한 쌍만** 더해야 한다. 네 지표를 모두 더하면 같은 패킷을 두 번 세게 된다.

어디로 가는 트래픽이 많은지 목적지별로 보고 싶으면 프라이빗 서브넷의 VPC Flow Logs를 S3나 CloudWatch Logs로 보내 목적지 주소·포트(443) 기준으로 집계하면 된다. 비용 관점에서는 Cost and Usage Report(CUR)의 `lineItem/UsageType`에서 NAT Gateway 데이터 처리 항목(`APN2-NatGateway-Bytes`) 추이를 보는 것이 가장 직접적이다.

## 5. 보안 강화 팁: 엔드포인트 밖의 접근 막기

게이트웨이 엔드포인트를 붙였다고 해서 S3 버킷이나 DynamoDB 테이블이 "VPC 안에서만 접근 가능"해지지는 않는다. 인터넷에 열린 퍼블릭 엔드포인트 경로는 그대로 남아 있기 때문이다. 이때 `aws:SourceVpce`(또는 `aws:SourceVpc`) 조건으로 엔드포인트를 거치지 않은 요청을 거부할 수 있다.

### S3 버킷 정책 예시

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyNotFromVpce",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": [
        "arn:aws:s3:::my-app-bucket",
        "arn:aws:s3:::my-app-bucket/*"
      ],
      "Condition": {
        "StringNotEquals": {
          "aws:SourceVpce": "vpce-0a1b2c3d4e5f67890"
        }
      }
    }
  ]
}
```

`aws:SourceVpce`에는 ARN이 아니라 VPC 엔드포인트 ID만 넣는다. 요청이 지정한 엔드포인트를 거치지 않으면 `StringNotEquals` 조건이 성립해 `Deny`가 적용된다.

이 정책은 강력한 만큼 부작용도 분명하다. **S3 콘솔 접근을 포함해 지정한 엔드포인트를 거치지 않는 모든 요청이 차단된다.** 운영 계정의 관리자 도구, 다른 VPC의 배치 작업, CloudFront나 다른 계정의 접근까지 막힐 수 있으므로, 먼저 버킷 정책을 복제한 테스트 버킷에서 검증하고 관리자 예외가 필요하면 별도 `Allow` 문(특정 IAM Role ARN 등)을 함께 두는 편이 안전하다. 조건 키를 `aws:SourceVpc`로 바꾸면 VPC 단위로 제한할 수도 있다.

### DynamoDB 접근 제한 예시

DynamoDB에는 S3 버킷 정책 같은 리소스 기반 정책이 없으므로, AWS 문서는 `aws:sourceVpce` 조건을 넣은 IAM 정책으로 엔드포인트를 거치지 않은 접근을 거부하는 예시를 안내한다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyAccessNotFromSpecificEndpoint",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "dynamodb:*",
      "Resource": "arn:aws:dynamodb:ap-northeast-2:123456789012:table/*",
      "Condition": {
        "StringNotEquals": {
          "aws:SourceVpce": "vpce-0a1b2c3d4e5f67890"
        }
      }
    }
  ]
}
```

이 문장은 필요한 접근을 이미 허용하는 다른 정책이 있다는 전제에서 동작한다. 요청이 지정한 엔드포인트를 거치지 않으면 `Deny`가 이긴다. 게이트웨이 엔드포인트를 통과한 DynamoDB 요청은 CloudTrail 로그에 EC2 인스턴스의 프라이빗 IP와 엔드포인트 ID가 함께 남는다.

## 6. 실무 주의사항

### 같은 리전 제약 — 다른 리전 S3는 여전히 NAT 경유

게이트웨이 엔드포인트는 만든 리전의 S3 · DynamoDB에만 동작한다. AWS 관리형 prefix list도 리전별로 따로 있다. 서울 리전 VPC에서 us-east-1 버킷에 접근하면 그 트래픽은 게이트웨이 엔드포인트 경로에 매칭되지 않고 라우팅 테이블의 기본 경로(NAT Gateway 또는 Internet Gateway)를 탄다. 게다가 리전 간 전송 요금(서울 → us-east-1은 GB당 $0.08)도 붙는다. 리전 간 접근이 반복된다면 데이터를 워크로드가 있는 리전으로 복제해 같은 리전에서 읽는 구조를 검토하자.

### 라우팅 우선순위와 자동 관리 경로

- 같은 VPC 안에서는 **가장 긴 접두사 일치**가 적용된다. `0.0.0.0/0 → Internet Gateway/NAT Gateway` 경로가 있어도, 목적지가 같은 리전 S3 · DynamoDB라면 엔드포인트 경로(prefix list)가 우선한다.
- 반대로 S3 리전 IP 대역을 정확히 지정한 IP 기반 경로가 있으면 그 경로가 엔드포인트 경로보다 우선한다.
- 라우팅 테이블 하나에 같은 서비스(S3 또는 DynamoDB) 엔드포인트 경로는 하나만 둘 수 있다. 엔드포인트 경로는 AWS가 관리하므로 수정·삭제할 수 없고, 라우팅 테이블 연결을 해제하거나 엔드포인트를 삭제해야 사라진다.

### 보안 그룹과 NACL

- 게이트웨이 엔드포인트를 통과하는 요청은 **서비스의 퍼블릭 엔드포인트**로 접근하는 것과 같은 방식으로 처리된다. 인스턴스의 보안 그룹이 S3 · DynamoDB로 나가는 트래픽을 허용해야 한다. 보안 그룹 아웃바운드 규칙에 해당 서비스의 prefix list ID를 대상으로 TCP 443을 허용하면 된다.
- 네트워크 ACL은 prefix list를 참조할 수 없다. `describe-prefix-lists`로 확인한 CIDR을 사용해야 한다.
- AWS 관리형 prefix list는 AWS가 IP 범위를 갱신하므로 CIDR을 수동으로 하드코딩하지 않는 것이 좋다.

### DNS · Private DNS 관련 함정

- 게이트웨이 엔드포인트는 ENI를 만들지 않고 Private DNS를 사용하지 않는다. 라우팅 테이블의 prefix list 경로가 경로를 결정한다. 다만 DynamoDB 게이트웨이 엔드포인트는 Amazon DNS 서버를 쓰는 경우 VPC의 **DNS hostnames와 DNS resolution이 모두 활성화**되어 있어야 한다.
- S3용으로 인터페이스 엔드포인트도 함께 만들고 Private DNS를 켜면, VPC 안의 S3 요청이 무료인 게이트웨이 엔드포인트 경로 대신 유료 인터페이스 엔드포인트(ENI)로 간다. 게이트웨이 엔드포인트를 쓰는 VPC에서는 S3 인터페이스 엔드포인트의 Private DNS를 켜지 않는다.

### 그 밖의 제약

- 게이트웨이 엔드포인트 연결은 VPC 밖으로 확장되지 않는다. VPN·Direct Connect·다른 리전 VPC 피어링·Transit Gateway 너머의 자원은 게이트웨이 엔드포인트를 쓸 수 없다.
- DynamoDB 게이트웨이 엔드포인트는 문서상 IPv4 트래픽만 지원한다. IPv6 워크로드가 있다면 서브넷·prefix list의 IP 주소 유형을 따로 확인해야 한다.
- 엔드포인트를 만들면 해당 서브넷 인스턴스의 DynamoDB 요청 출발지 IPv4 주소가 퍼블릭 IP에서 VPC 프라이빗 IP로 바뀌고, 기존 TCP 연결은 끊어진다. 중요한 배치가 도는 시간은 피해 적용하거나, 애플리케이션이 재연결을 잘 하는지 먼저 확인하자.
- 게이트웨이 엔드포인트를 붙여도 NAT Gateway를 바로 없앨 수는 없다. 인터넷으로 나가는 트래픽(패키지 업데이트, 외부 API 호출)이 남아 있다면 NAT Gateway는 그대로 필요하다. 다만 NAT 트래픽에서 S3 · DynamoDB 비중이 대부분이었다면, 나머지 서비스(ECR, CloudWatch Logs 등)까지 인터페이스 엔드포인트로 정리한 뒤 NAT Gateway 자체를 제거하는 것도 검토할 수 있다.

## 7. 적용 체크리스트

1. 프라이빗 서브넷 라우팅 테이블의 NAT Gateway 경유 트래픽 규모를 CloudWatch · CUR · VPC Flow Logs로 먼저 확인한다.
2. 같은 리전 S3 · DynamoDB용 **Gateway Endpoint 2개**를 만들고 프라이빗 라우팅 테이블에 연결한다.
3. 라우팅 테이블에 prefix list 경로가 생겼는지, 애플리케이션이 S3 · DynamoDB에 정상 접근하는지 확인한다.
4. NAT Gateway의 `BytesOutToDestination`이 적용 전후로 줄었는지 확인한다.
5. 필요하면 S3 버킷 정책 · DynamoDB IAM 정책에 `aws:SourceVpce` 조건을 추가해 엔드포인트 밖의 접근을 막는다. 적용 전 테스트와 관리자 예외를 잊지 않는다.
6. ECR 이미지 풀을 쓰는 EKS 환경이라면 `ecr.api` · `ecr.dkr` 인터페이스 엔드포인트와 S3 게이트웨이 엔드포인트를 함께 구성한다.

## 정리

- NAT Gateway는 목적지와 무관하게 처리하는 GB마다 $0.059를 부과한다. 같은 리전 S3 · DynamoDB로 가는 트래픽도 예외가 아니다.
- S3 · DynamoDB에는 **시간당 요금 $0, 처리 요금 $0**인 VPC Gateway Endpoint가 있고, 라우팅 테이블에 연결만 하면 된다.
- S3 · DynamoDB가 아닌 서비스, 온프레미스·교차 리전 접근에는 Interface Endpoint(서울 리전 AZ당 시간당 $0.013 + GB당 $0.01)가 필요하다. 트래픽이 적으면 고정비가 더 들 수 있으니 규모를 보고 고른다.
- 적용 후에는 prefix list 경로와 CloudWatch `BytesOutToDestination`으로 효과를 확인하고, `aws:SourceVpce` 조건으로 엔드포인트 밖의 접근을 좁힌다.

## 참고

- Amazon VPC 요금: https://aws.amazon.com/vpc/pricing/
- AWS PrivateLink 요금: https://aws.amazon.com/privatelink/pricing/
- AWS 기술 블로그, AWS 네트워크 데이터 전송 및 처리 요금, 아키텍처로 이해하기 [1부: 요금 구조와 인터넷 경계] (2026-09-21): https://aws.amazon.com/ko/blogs/tech/aws-networking-dto-dp-01/
- Amazon VPC 문서, Gateway endpoints: https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html
- Amazon VPC 문서, Gateway endpoints for Amazon S3: https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html
- Amazon VPC 문서, Gateway endpoints for Amazon DynamoDB: https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-ddb.html
- Amazon VPC 문서, AWS-managed prefix lists: https://docs.aws.amazon.com/vpc/latest/userguide/working-with-aws-managed-prefix-lists.html
- Amazon VPC 문서, Control access to VPC endpoints using endpoint policies: https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-access.html
- Amazon S3 문서, Controlling access from VPC endpoints with bucket policies: https://docs.aws.amazon.com/AmazonS3/latest/userguide/example-bucket-policies-vpc-endpoint.html
- Amazon VPC 문서, NAT gateway metrics and dimensions: https://docs.aws.amazon.com/vpc/latest/userguide/metrics-dimensions-nat-gateway.html
- Terraform Registry, aws_vpc_endpoint: https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/vpc_endpoint
- AWS Architecture Blog, Choosing Your VPC Endpoint Strategy for Amazon S3: https://aws.amazon.com/blogs/architecture/choosing-your-vpc-endpoint-strategy-for-amazon-s3/
