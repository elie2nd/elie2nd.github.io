---
layout: post
title: "Amazon EKS Auto Mode 실무 가이드 — Karpenter 기반 컴퓨트·스토리지·네트워킹 자동화와 서울 리전 비용"
date: 2026-12-31 09:00:00 +0900
categories: [AWS, Containers, Operations]
tags: [AWS, EKS, EKS Auto Mode, Karpenter, NodePool, NodeClass, Bottlerocket, EBS, ELB, CoreDNS, VPC CNI, Terraform, eksctl, FinOps]
description: "EKS Auto Mode가 AWS 관리로 넘기는 데이터 플레인 범위(컴퓨트·스토리지·네트워킹·로드밸런싱)를 공식 문서 기준으로 정리하고, 내장 NodePool(general-purpose·system)과 NodeClass, IAM 역할, Managed Node Group·Fargate·자체 Karpenter와의 비교, 활성화(CLI·eksctl·Terraform), 마이그레이션 주의사항, 서울 리전(ap-northeast-2) 인스턴스별 관리 수수료와 비용 가드레일까지 담았습니다."
---

## 들어가며

Amazon EKS는 Kubernetes **컨트롤 플레인**(API 서버·etcd)을 관리해 준다. 그런데 실제로 애플리케이션을 돌리는 **데이터 플레인**은 여전히 사용자 몫이다. 노드 확장은 Managed Node Group과 Cluster Autoscaler, 또는 직접 올린 Karpenter가 맡고, 로드밸런서는 AWS Load Balancer Controller, 볼륨은 EBS CSI Driver, Pod IP는 VPC CNI, 클러스터 DNS는 CoreDNS Deployment, 서비스 프록시는 kube-proxy가 담당한다. 이 컴포넌트들의 설치·업그레이드·버전 호환성·장애 대응을 팀이 계속 들고 가야 한다.

**Amazon EKS Auto Mode** 는 이 데이터 플레인 컴포넌트를 AWS 관리 영역으로 넘긴다. 2024년 12월 re:Invent에서 일반 출시(GA)되었고, Kubernetes **1.29 이상**이면 새 클러스터든 기존 클러스터든 활성화할 수 있다. 기존 Managed Node Group·Fargate·자체 Karpenter와 한 클러스터에서 공존할 수 있어서, 한 번에 갈아엎지 않고 워크로드 단위로 옮길 수도 있다.

![Amazon EKS Auto Mode 아키텍처 — 표준 EKS 직접 운영에서 EKS Auto Mode로](/assets/images/2026-12-31-aws-eks-auto-mode/eks-auto-mode-architecture.png)

이 글은 2026년 12월 현재 공식 AWS 문서와 서울 리전(`ap-northeast-2`) Price List API를 기준으로, Auto Mode가 무엇을 대신 관리하는지, 내장 NodePool과 NodeClass는 어떻게 생겼는지, 어떻게 활성화하는지, 이전·혼용 때 무엇을 조심해야 하는지, 비용은 어떻게 붙는지를 정리한다.

> 다이어그램의 왼쪽 **Ⓐ~Ⓒ**는 1번 절의 표준 EKS 운영 부담, 가운데 **①~⑤**는 2~3번 절의 Auto Mode 관리 영역, 오른쪽 **⑥**은 7번 절 비용, **⑦**은 6번 절 이전·혼용 주의사항과 1:1로 대응한다.

## 1. 표준 EKS에서 직접 운영하던 것 (Ⓐ~Ⓒ)

### Ⓐ EKS 컨트롤 플레인이 AWS 책임의 끝

EKS가 관리하는 것은 Kubernetes API 서버, etcd, 컨트롤 플레인 컴포넌트다. 표준 EKS와 Auto Mode 모두 클러스터당 **$0.10/시간**이 붙는다(서울 리전 기준, 표준 지원 버전). Extended support 버전은 $0.60/시간이다. 여기까지는 두 모드가 같다. 차이는 그 아래, 노드에서 시작된다.

### Ⓑ 컴퓨트 — 노드 프로비저닝과 수명주기

표준 EKS에서 노드를 굴리는 방법은 크게 둘이다. **Managed Node Group**은 Auto Scaling Group·노드 AMI·업그레이드를 관리형으로 묶어 주지만, 인스턴스 선택이 노드 그룹 단위로 제한된다. 더 유연하게 가려면 **Karpenter**를 직접 설치해 NodePool·NodeClass(또는 EC2NodeClass)를 정의하고, Karpenter 컨트롤러(Deployment)와 CRD·IAM 역할을 자체적으로 운영한다.

어느 쪽이든 팀이 계속 쥐고 있어야 하는 일이 있다.

- 파드가 스케줄되지 않을 때 어떤 인스턴스로 노드를 늘리고, 유휴 노드를 어떻게 합칠지(consolidation) 정하고 튜닝
- 노드 AMI와 패치, 드레이닝, 노드 드리프트·수명 관리
- Karpenter 컨트롤러의 업그레이드·모니터링·스레드/메모리 튜닝
- 컨트롤 플레인을 올리기 전에 노드와 애드온의 버전 호환성 검증

### Ⓒ 애드온·네트워킹·스토리지 — 설치와 업그레이드는 팀이

Auto Mode가 없으면 다음 컴포넌트를 각각 EKS 애드온·Helm·매니페스트로 설치하고 업그레이드 일정을 잡아야 한다.

| 컴포넌트 | 표준 EKS에서 하는 일 | EKS Auto Mode에서 |
| --- | --- | --- |
| VPC CNI | Pod IP 할당, 애드온 업그레이드, ENI·IP 워밍 설정 | 내장 네트워킹(노드 밖 관리). NodeClass로 설정 |
| kube-proxy | Service 프록시, 애드온 업그레이드 | 내장. 애드온 불필요 |
| CoreDNS | Deployment·`coredns` ConfigMap 운영 | 노드 내 시스템 서비스로 내장 |
| Amazon EBS CSI Driver | 전용 StorageClass(`ebs.csi.aws.com`), IAM 역할, 볼륨 수정 도구 | 블록 스토리지 내장(`ebs.csi.eks.amazonaws.com`) |
| AWS Load Balancer Controller | Deployment·IAM 정책, Service/Ingress 어노테이션 | 내장 컨트롤러(`eks.amazonaws.com/alb`·`nlb`) |
| Karpenter | 컨트롤러 Pod·CRD·IAM 역할·확장 정책 | AWS가 관리(Karpenter 기반) |
| EKS Pod Identity Agent | DaemonSet 애드온 | 내장(설치 불필요) |
| Node Monitoring Agent | 별도 관측 도구로 보완 | 내장 |

## 2. EKS Auto Mode가 AWS 관리로 넘기는 것 (①~⑤)

EKS Auto Mode는 Kubernetes의 여러 기능을 **애드온이 아니라 클러스터 코어 컴포넌트**로 취급한다. AWS 문서가 관리 대상으로 꼽는 범위는 컴퓨트 오토스케일링, Pod·Service 네트워킹, 로드밸런싱, 클러스터 DNS, 블록 스토리지, GPU 지원, Pod Identity다.

### ① 관리 계층 — 컨트롤러는 AWS 소유 인프라에서 돈다

Karpenter, AWS Load Balancer Controller, VPC CNI, EBS CSI, Pod Identity Agent 같은 컨트롤러가 **클러스터 밖의 AWS 소유 인프라에서 실행**된다. eksctl이나 콘솔로 새 Auto Mode 클러스터를 만들면 클러스터 안에는 Kubernetes Metrics Server 파드만 보이고, 나머지 컨트롤러 파드는 클러스터에 뜨지 않는다. 그래서 컨트롤러 업그레이드·패치를 사용자가 하지 않는 대신, 로그를 들여다보며 직접 디버깅하는 방식도 통하지 않는다. 문제가 있으면 AWS Support 케이스로 확인한다.

특징은 **EKS API로 기능 단위 활성화**다. 클러스터 설정에 세 가지가 있다.

- `computeConfig` — 노드 프로비저닝과 스케일링 (`enabled`, `nodeRoleArn`, `nodePools`)
- `kubernetesNetworkConfig.elasticLoadBalancing` — ALB·NLB 자동 프로비저닝
- `storageConfig.blockStorage` — EBS 블록 스토리지 자동화

세 가지는 **함께 켜거나 함께 꺼야 한다**. Auto Mode를 끌 때도 셋 다 `false`여야 한다.

### ② 컴퓨트 — Karpenter 기반, EC2 managed instance

Auto Mode는 스케줄되지 않는 파드를 감지하면 가장 비용 효율적인 인스턴스 타입을 골라 EC2 인스턴스를 만들고 노드로 붙인다. 수요가 줄면 bin-packing·consolidation·right-sizing으로 파드를 합치고 유휴 노드를 회수한다. EC2 Spot 중단 알림, 인스턴스 상태 검사 실패, 예약된 유지보수 이벤트도 자동으로 처리한다. Amazon Application Recovery Controller(ARC)의 zonal shift와 연동해 장애 AZ에는 노드 프로비저닝을 멈추고 자발적 중단도 보류한다.

Auto Mode가 띄우는 EC2 인스턴스는 일반 EC2가 아닌 **EC2 managed instance**다. 차이가 분명하다.

| 항목 | 표준 EC2 인스턴스 | EKS Auto Mode managed instance |
| --- | --- | --- |
| OS·AMI | 사용자가 선택 | AWS가 결정(Bottlerocket 변형, 보통 매주 CVE·보안 패치 AMI 배포) |
| 패치·업데이트 | 사용자 책임 | AWS가 OS·kubelet·컨테이너 런타임 패치 |
| 접속 | SSH·SSM 가능 | **SSH·SSM 모두 불가**. EKS API와 Kubernetes API로만 관리 |
| 인스턴스 수 | 사용자가 결정 | EKS가 결정(노드 수·타입) |
| 수명 | 사용자 관리 | **최대 21일**(줄일 수 있음) — 이후 자동 교체 |
| OS 제약 | Windows·Ubuntu 등 자유 | Linux 컨테이너, OS 종속 기능 없이 |
| 메타데이터 | IMDS 설정 가능 | **IMDSv2 hop limit 1 고정**, 변경 불가 |
| 인스턴스 조건 | 자유 | vCPU 2개 이상, nano·micro·small 제외 |

- AMI는 **불변**이고 SELinux enforcing·읽기 전용 루트 파일 시스템을 쓴다. AMI를 커스터마이즈할 수 없으므로, 보안 스캐너 같은 호스트 레벨 에이전트는 노드에 직접 설치하지 말고 **DaemonSet**으로 배포한다.
- 21일 최대 수명은 구성 드리프트를 막고 정기적으로 노드를 교체하기 위한 안전장치다. 컨트롤 플레인 업그레이드, AMI 패치, 롤백도 이 교체 메커니즘 위에서 컨트롤러의 disruption 제어(Pod Disruption Budget, NodePool Disruption Budget)를 존중하며 이뤄진다.
- 2026년 4월 22일부터 새로 만들어지는 managed instance와 연관 리소스(EBS 볼륨, ENI, 시작 템플릿)는 EC2 콘솔·`DescribeInstances` 같은 목록 API에서 **기본으로 숨겨진다**. 비용·운영 현황은 EKS 콘솔의 Compute 페이지나 `kubectl get nodes`로 보고, 필요하면 managed resource visibility 설정으로 보이게 바꾼다.
- IMDS 접근이 꼭 필요한 파드만 `hostNetwork: true`로 띄운다. 그만큼 노드 메타데이터 접근에 신경 써야 한다.

### ③ NodePool과 NodeClass — 스케줄링 규칙과 인프라 규칙

Auto Mode는 Karpenter의 `NodePool`(스케줄링 규칙)과 Auto Mode 전용 `NodeClass`(`eks.amazonaws.com/v1`, 인프라 규칙) 두 오브젝트로 노드를 정의한다. 새 클러스터에는 **내장 NodePool 두 개**가 기본으로 생긴다.

| NodePool | 아키텍처 | Taint | 인스턴스 | 용도 |
| --- | --- | --- | --- | --- |
| `general-purpose` | `amd64`만 | 없음 | On-Demand, C·M·R 패밀리, 5세대 이상 | 일반 애플리케이션 워크로드 |
| `system` | `amd64`·`arm64` | `CriticalAddonsOnly` | On-Demand, C·M·R 패밀리, 5세대 이상 | 클러스터 핵심 애드온 |

- 내장 NodePool은 **수정할 수 없고 켜고 끌 수만 있다**. `computeConfig.nodePools`에서 이름을 빼면 해당 NodePool 오브젝트가 클러스터에서 삭제되고, 그 풀이 띄운 노드는 드레인·종료된다. 다시 넣으면 오브젝트가 새로 만들어진다.
- 내장 NodePool은 둘 다 기본 `default` NodeClass를 쓴다. **내장 NodePool을 하나 이상 켜야 `default` NodeClass가 생성**된다. 모두 끄면 커스텀 NodeClass와 NodePool을 직접 만들어야 한다.
- 내장 NodePool은 확장성·비용을 위한 기본 가드레일을 이미 갖고 있다. 가속 인스턴스(P·G·Inf·Trn) 제외, On-Demand만, 5세대 이상, C·M·R 패밀리 한정이다. 다만 CPU·메모리 `limits`는 설정되어 있지 않다.

표준 Karpenter와 라벨 체계가 다르다. EC2 managed instance 관련 라벨은 `eks.amazonaws.com` 접두사를 쓴다.

| 라벨 | 예 | 의미 |
| --- | --- | --- |
| `eks.amazonaws.com/instance-category` | `c`, `m`, `r`, `g` | 인스턴스 패밀리 분류 |
| `eks.amazonaws.com/instance-generation` | `7` | 세대 |
| `eks.amazonaws.com/instance-cpu` | `8` | vCPU 수 |
| `eks.amazonaws.com/compute-type` | `auto` | Auto Mode 관리 노드 식별 |
| `karpenter.sh/capacity-type` | `spot`, `on-demand`, `reserved` | 용량 유형(미지정 시 reserved → spot → on-demand 순 우선) |
| `kubernetes.io/arch` | `amd64`, `arm64` | 아키텍처 |
| `topology.kubernetes.io/zone` | `ap-northeast-2a` | 가용 영역 |

커스텀 NodePool 예시다. Spot과 arm64를 섞고, 가용 영역과 인스턴스 크기를 제한하고, CPU·메모리 상한을 비용 가드레일로 둔다.

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: app-spot-arm
spec:
  template:
    metadata:
      labels:
        billing-team: platform
    spec:
      nodeClassRef:
        group: eks.amazonaws.com
        kind: NodeClass
        name: private-compute
      requirements:
        - key: "eks.amazonaws.com/instance-category"
          operator: In
          values: ["c", "m", "r"]
        - key: "eks.amazonaws.com/instance-cpu"
          operator: In
          values: ["4", "8", "16"]
        - key: "kubernetes.io/arch"
          operator: In
          values: ["arm64"]
        - key: "karpenter.sh/capacity-type"
          operator: In
          values: ["spot", "on-demand"]
        - key: "topology.kubernetes.io/zone"
          operator: In
          values: ["ap-northeast-2a", "ap-northeast-2b", "ap-northeast-2c"]
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 1m
  limits:
    cpu: "400"
    memory: 800Gi
```

NodeClass는 서브넷·보안 그룹 선택, 노드 ephemeral 스토리지, SNAT 정책, Network Policy 기본값 같은 **인프라 규칙**을 담는다.

```yaml
apiVersion: eks.amazonaws.com/v1
kind: NodeClass
metadata:
  name: private-compute
spec:
  subnetSelectorTerms:
    - tags:
        kubernetes.io/role/internal-elb: "1"
  securityGroupSelectorTerms:
    - tags:
        Name: "eks-cluster-sg-my-auto-cluster"
  ephemeralStorage:
    size: "160Gi"
    iops: 3000
    throughput: 125
  snatPolicy: Random        # Random | Disabled
  networkPolicy: DefaultAllow  # DefaultAllow | DefaultDeny
```

- 커스텀 NodeClass를 쓰려면 **노드 역할에 EKS Access Entry를 직접 만들어야 한다**. 내장 NodeClass·NodePool은 이 연결을 EKS가 자동으로 만든다. Access Entry 타입은 `EC2`이고, `AmazonEKSAutoNodePolicy` 클러스터 액세스 정책을 연결한다.
- 커스텀 NodeClass 이름으로 `default`는 쓰지 않는다. 이름이 겹치면 내장 `default` NodeClass와 충돌한다.
- 예약 인스턴스·고정 용량이 필요하면 NodePool에 `replicas`를 지정한 **정적 용량 NodePool**을 쓴다. 파드 수요와 무관하게 노드 수를 유지하고, 한 번 `replicas`를 설정하면 동적 풀로 되돌릴 수 없다. `limits.nodes`만 지원하며, `limits.nodes`는 `replicas`보다 크게 두어 교체 중 일시 확장을 허용하는 것이 권장된다.

### ④ 스토리지 — 블록 스토리지 자동화

Auto Mode는 EBS CSI 컨트롤러를 내장하지만, **StorageClass는 직접 만들어야 한다**. `StorageClass`의 `provisioner`가 `ebs.csi.eks.amazonaws.com`이어야 한다.

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: auto-ebs-gp3
  annotations:
    storageclass.kubernetes.io/is-default-class: "true"
allowedTopologies:
  - matchLabelExpressions:
      - key: eks.amazonaws.com/compute-type
        values: ["auto"]
provisioner: ebs.csi.eks.amazonaws.com
volumeBindingMode: WaitForFirstConsumer
parameters:
  type: gp3
  encrypted: "true"
```

- `allowedTopologies`에 `eks.amazonaws.com/compute-type: auto`를 넣으면 Auto Mode 노드에만 스케줄되도록 강제한다. 혼용 클러스터에서 특히 중요하다. Auto Mode StorageClass로 만든 볼륨은 Auto Mode 노드에만 붙는다.
- 파라미터는 `type`(기본 gp3), `iops`, `throughput`(기본 125 MiB/s), `encrypted`, `kmsKeyId`, `csi.storage.k8s.io/fstype` 등을 지원한다.
- 노드의 ephemeral(임시) 스토리지는 NodeClass의 `ephemeralStorage`로 크기·IOPS·처리량·KMS 키를 정하고, 노드 종료 시 삭제 정책도 Auto Mode가 관리한다.
- 볼륨의 `type`·`iops`·`throughput`을 나중에 바꾸려면 Kubernetes 1.34 이상에서 **`VolumeAttributesClass`** 를 쓴다. 기존에 쓰던 volume-modifier-for-k8s 주석 방식은 2026년 10월 31일 이후 Auto Mode에서 지원되지 않는다.
- 외부에서 만든 EBS 볼륨을 정적 프로비저닝으로 쓰려면 볼륨에 `eks:eks-cluster-name=<클러스터 이름>` 태그를 직접 붙여야 한다. `--extra-tag` 같은 동적 프로비저닝 볼륨의 사용자 정의 태그 CLI 플래그는 지원되지 않고, StorageClass 태깅으로 대신한다.
- 표준 EBS CSI 드라이버(`ebs.csi.aws.com`)가 만든 PVC/PV는 Auto Mode CSI가 마운트할 수 없다. 프로비저너가 달라 호환되지 않는다.

### ⑤ 네트워킹·로드밸런싱

기존 VPC CNI **애드온 설정은 Auto Mode에 적용되지 않는다**. 네트워크 동작은 NodeClass로 조정한다.

- **Pod IP** — 기본은 `/28` **prefix delegation**이고, 사용 중인 파드 수에 맞춰 IP 풀을 미리 유지한다. 서브넷 파편화가 감지되면 보조 IPv4(`/32`)를 할당하고, 회수된 주소는 cooldown 풀을 거쳐 VPC로 돌려준다. 노드당 최대 파드 수는 인스턴스 타입의 ENI·IP 수에서 계산한다. IPv6 클러스터는 노드마다 `/80` 프리픽스를 주고 모든 인스턴스에서 최대 파드를 110으로 둔다(NodeClass `maxPods`가 더 작으면 그 값).
- **CoreDNS** — 전통적인 CoreDNS Deployment 대신 **노드에서 시스템 서비스로 도는 CoreDNS**가 DNS를 처리한다. 순수 Auto Mode 클러스터에는 `kube-system`의 `coredns` ConfigMap이 없고, Corefile을 바꾸려면 별도 ConfigMap을 만들어 NodeClass에서 참조한다. **Auto Mode 노드와 표준 노드를 섞은 클러스터는 기존 CoreDNS Deployment를 유지해야 한다.** 표준 노드는 노드 로컬 DNS 서비스에 접근할 수 없기 때문이다. 표준 클러스터에서 넘어온 뒤 Auto Mode 노드로 워크로드를 다 옮겼으면 그때 CoreDNS Deployment를 제거한다.
- **Network Policy** — NodeClass의 `networkPolicy`로 `DefaultAllow`·`DefaultDeny`를 정하고, 네트워크 정책 이벤트 로그는 파일로 남긴다. conntrack 타이머 조정(기본 300초)과 이벤트 로그의 CloudWatch 내보내기는 지원되지 않는다.
- **로드밸런서** — Ingress를 만들면 ALB, Service를 만들면 NLB를 Auto Mode 내장 컨트롤러가 만든다. 기본 타깃 모드는 Instance 모드가 아니라 **IP 모드**이고, NLB는 **보안 그룹 모드만** 지원한다. Gateway API도 지원한다.

```yaml
apiVersion: eks.amazonaws.com/v1
kind: IngressClassParams
metadata:
  name: alb
spec:
  scheme: internet-facing
---
apiVersion: networking.k8s.io/v1
kind: IngressClass
metadata:
  name: alb
  annotations:
    ingressclass.kubernetes.io/is-default-class: "true"
spec:
  controller: eks.amazonaws.com/alb
  parameters:
    apiGroup: eks.amazonaws.com
    kind: IngressClassParams
    name: alb
```

- ELB 기능을 쓰려면 서브넷에 태그가 필요하다. 퍼블릭 서브넷은 `kubernetes.io/role/elb`, 프라이빗 서브넷은 `kubernetes.io/role/internal-elb`다. `eksctl`로 만든 클러스터에는 이미 붙어 있다.
- 노드 보안 그룹이 `eks-cluster-sg-` 패턴이 아닌 커스텀 보안 그룹이면, 기본 EKS 관리형 정책만으로는 ALB·NLB 트래픽용 인바운드 규칙을 넣을 수 없다. 클러스터 역할에 해당 보안 그룹을 수정할 권한을 추가해야 한다.
- **Pod Identity Agent가 내장**되어 있다. Pod에 AWS 권한을 주려면 association만 만들면 된다(동작 원리와 전환 방법은 [EKS Pod Identity 글](/posts/2026/12/25/aws-eks-pod-identity-vs-irsa/) 참고).

**지원되지 않는 네트워킹 기능**은 분명히 정리해 둘 필요가 있다.

- `ENIConfig` 기반 Custom Networking (대신 NodeClass의 Pod 서브넷·보안 그룹 분리로 격리)
- Warm IP / warm prefix / warm ENI, minimum IP targets 같은 VPC CNI 세부 설정
- Cilium·Calico 같은 대체 CNI와 대체 Network Policy 플러그인
- conntrack 타이머 커스터마이즈, 네트워크 이벤트 로그의 CloudWatch 전송
- 개별 Pod 보안 그룹(`SecurityGroupPolicy`)은 Kubernetes **1.36 이상**에서만 지원

## 3. IAM 역할 — 클러스터 역할과 노드 역할

Auto Mode는 표준 EKS와 달리 **클러스터 역할에 데이터 플레인 권한을 더한다**.

**클러스터 IAM 역할**에는 다음 관리형 정책 다섯 개를 붙인다.

- `AmazonEKSClusterPolicy`
- `AmazonEKSComputePolicy`
- `AmazonEKSBlockStoragePolicyV2`
- `AmazonEKSLoadBalancingPolicy`
- `AmazonEKSNetworkingPolicy`

신뢰 정책에는 `sts:TagSession`이 포함되어야 한다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "eks.amazonaws.com" },
      "Action": ["sts:AssumeRole", "sts:TagSession"]
    }
  ]
}
```

**노드 IAM 역할**은 EC2가 맡고(`ec2.amazonaws.com`), 정책은 두 개면 충분하다.

- `AmazonEKSWorkerNodeMinimalPolicy`
- `AmazonEC2ContainerRegistryPullOnly`

AWS는 계정당 클러스터 역할 하나(`AmazonEKSAutoClusterRole`), 노드 역할 하나(`AmazonEKSAutoNodeRole`)를 만들어 재사용하도록 권장한다. Auto Mode가 쓰는 서비스 연결 역할(`AWSServiceRoleForAmazonEKS`)은 AWS가 자동으로 만든다. IAM 역할과 Kubernetes 권한은 **Access Entry**로 자동 연결되어 `aws-auth` ConfigMap을 손댈 일이 없다.

## 4. 표준 EKS 옵션과 비교 — 언제 무엇을 고르나

| 항목 | Managed Node Group | Fargate | 자체 Karpenter | **EKS Auto Mode** |
| --- | --- | --- | --- | --- |
| 노드 관리 | 노드 그룹·ASG를 AWS가 관리 | 노드 없음(파드 단위) | Karpenter 컨트롤러·NodePool을 직접 운영 | AWS가 Karpenter 기반으로 프로비저닝·패치·교체 |
| 인스턴스 선택 | 노드 그룹 단위 | vCPU·메모리 조합 | 유연(EC2 Fleet) | 유연(요구사항에 맞춰 자동 선택) |
| AMI·OS 접근 | AMI 선택, SSH 가능 | 없음 | AMI 선택, SSH 가능 | Bottlerocket 불변 AMI, SSH·SSM 불가 |
| 확장·통합 | Cluster Autoscaler 등 별도 | Fargate 프로파일 | 확장·통합 정책 직접 튜닝 | 내장(bin-packing·consolidation·right-sizing) |
| 애드온 | VPC CNI·CoreDNS·kube-proxy 등 직접 | VPC CNI 등 직접 | 애드온 직접 | 내장(혼용 시에만 필요) |
| 스토리지·LB | EBS CSI·AWS LBC 직접 | EBS CSI 등 직접 | 직접 | 내장 CSI·LB 컨트롤러 |
| 비용 구조 | EC2 요금 + 클러스터 요금 | Fargate 파드 요금 | EC2 요금 + 컨트롤러 리소스·운영 인력 | EC2 요금 + 클러스터 요금 + **인스턴스별 관리 수수료** |
| 공존 | 가능 | 가능 | 가능 | 가능(워크로드 단위 점진 이전) |

**Auto Mode가 잘 맞는 경우**

- 플랫폼 팀이 작고, 노드·애드온·LB·볼륨 운영 인력 부담을 줄이고 싶을 때
- 스파이크가 잦거나 인스턴스 선택을 자동화해 비용을 최적화하고 싶을 때
- 표준 베이스라인(Bottlerocket, 불변 AMI, 21일 교체, SSH 차단)을 보안 요구사항으로 삼고 싶을 때
- Linux 컨테이너로 돌아가는 일반적 마이크로서비스·배치 워크로드

**Auto Mode가 맞지 않는 경우**

- Windows 노드가 필요하거나, 커스텀 AMI·호스트 레벨 에이전트 설치가 필수일 때
- Cilium·Calico 등 대체 CNI나 `ENIConfig` 기반 Custom Networking에 의존할 때
- 노드에 SSH로 들어가 디버깅하는 절차가 운영 표준일 때
- 기존 AWS Load Balancer Controller의 로드밸런서나 EBS CSI가 만든 영구 볼륨을 그대로 옮겨야 할 때(아래 6번 절)
- 이미 표준 EKS + 자체 Karpenter로 비용·확장을 충분히 최적화해 두었고, 운영 인력이 옮겨도 된다고 판단할 때 — 관리 수수료가 순증한다

## 5. 활성화 방법 (CLI · eksctl · Terraform)

### 5-1. 새 클러스터 만들기 — AWS CLI

클러스터 역할·노드 역할을 먼저 만들고, `create-cluster`에 세 가지 Auto Mode 설정을 함께 넣는다. 문서 기준으로 클러스터 생성에는 보통 15분 정도 걸린다.

```bash
aws eks create-cluster \
  --region ap-northeast-2 \
  --cli-input-json '{
    "name": "my-auto-cluster",
    "version": "1.37",
    "roleArn": "arn:aws:iam::123456789012:role/AmazonEKSAutoClusterRole",
    "resourcesVpcConfig": {
      "subnetIds": ["subnet-0123456789abcdef0", "subnet-0fedcba9876543210"],
      "endpointPublicAccess": true,
      "endpointPrivateAccess": true
    },
    "computeConfig": {
      "enabled": true,
      "nodeRoleArn": "arn:aws:iam::123456789012:role/AmazonEKSAutoNodeRole",
      "nodePools": ["general-purpose", "system"]
    },
    "kubernetesNetworkConfig": {
      "elasticLoadBalancing": { "enabled": true }
    },
    "storageConfig": {
      "blockStorage": { "enabled": true }
    },
    "accessConfig": { "authenticationMode": "API" }
  }'
```

생성이 끝나면 kubeconfig를 받고 내장 NodePool을 확인한다.

```bash
aws eks update-kubeconfig --name my-auto-cluster --region ap-northeast-2
kubectl get nodepools
kubectl get nodeclasses
```

### 5-2. 기존 클러스터에 활성화 — AWS CLI

이미 쓰던 클러스터라면 **클러스터 역할에 정책 다섯 개와 `sts:TagSession`을 먼저 추가**한 뒤, 세 설정을 한 번의 요청으로 켠다.

```bash
aws eks update-cluster-config \
  --name my-cluster \
  --region ap-northeast-2 \
  --compute-config '{"enabled": true, "nodeRoleArn": "arn:aws:iam::123456789012:role/AmazonEKSAutoNodeRole", "nodePools": ["system"]}' \
  --kubernetes-network-config '{"elasticLoadBalancing": {"enabled": true}}' \
  --storage-config '{"blockStorage": {"enabled": true}}'
```

기존 클러스터에서 Auto Mode로 넘어가는 경우, 설치된 애드온이 아래 **최소 버전 이상**인지 확인해야 한다. 새 Auto Mode 클러스터에는 적용되지 않는다.

| 애드온 | 최소 버전 |
| --- | --- |
| Amazon VPC CNI plugin for Kubernetes | v1.19.0-eksbuild.1 |
| kube-proxy | v1.26.15-eksbuild.19 · v1.27.16-eksbuild.14 · v1.28.15-eksbuild.4 · v1.29.10-eksbuild.3 · v1.30.6-eksbuild.3 · v1.31.2-eksbuild.3 |
| Amazon EBS CSI driver | v1.37.0-eksbuild.1 |
| CSI snapshot controller | v8.1.0-eksbuild.2 |
| EKS Pod Identity Agent | v1.3.4-eksbuild.1 |

### 5-3. eksctl

`eksctl` 0.195.0 이상이 필요하다. 명령 한 줄로도 만들 수 있다.

```bash
eksctl create cluster --name my-auto-cluster --region ap-northeast-2 --enable-auto-mode
```

YAML로 세부 설정을 정할 수도 있다. `nodePools`를 비우면 기본값(`general-purpose`, `system`)이 생기고, 빈 배열 `[]`로 두면 노드풀을 만들지 않는다.

```yaml
apiVersion: eksctl.io/v1alpha5
kind: ClusterConfig

metadata:
  name: my-auto-cluster
  region: ap-northeast-2

iam:
  serviceRoleARN: arn:aws:iam::123456789012:role/AmazonEKSAutoClusterRole

autoModeConfig:
  enabled: true
  # nodePools: ["general-purpose", "system"]   # 생략 시 기본값
  # nodeRoleARN: arn:aws:iam::123456789012:role/AmazonEKSAutoNodeRole
```

### 5-4. Terraform

`aws_eks_cluster` 리소스에 `compute_config`, `kubernetes_network_config.elastic_load_balancing`, `storage_config.block_storage`를 함께 넣는다. Auto Mode를 켤 때는 **`bootstrap_self_managed_addons = false`** 가 필요하다.

```hcl
resource "aws_eks_cluster" "auto" {
  name     = "my-auto-cluster"
  version  = "1.37"
  role_arn = aws_iam_role.cluster.arn

  bootstrap_self_managed_addons = false

  access_config {
    authentication_mode = "API"
  }

  compute_config {
    enabled       = true
    node_pools    = ["general-purpose", "system"]
    node_role_arn = aws_iam_role.node.arn
  }

  kubernetes_network_config {
    elastic_load_balancing {
      enabled = true
    }
  }

  storage_config {
    block_storage {
      enabled = true
    }
  }

  vpc_config {
    subnet_ids              = [aws_subnet.a.id, aws_subnet.b.id, aws_subnet.c.id]
    endpoint_private_access = true
    endpoint_public_access  = true
  }

  depends_on = [
    aws_iam_role_policy_attachment.cluster_AmazonEKSClusterPolicy,
    aws_iam_role_policy_attachment.cluster_AmazonEKSComputePolicy,
    aws_iam_role_policy_attachment.cluster_AmazonEKSBlockStoragePolicyV2,
    aws_iam_role_policy_attachment.cluster_AmazonEKSLoadBalancingPolicy,
    aws_iam_role_policy_attachment.cluster_AmazonEKSNetworkingPolicy,
  ]
}
```

- `compute_config.enabled`, `kubernetes_network_config.elastic_load_balancing.enabled`, `storage_config.block_storage.enabled`는 **모두 `true`이거나 모두 `false`**여야 한다.
- `compute_config.node_role_arn`은 컴퓨트 기능을 켠 뒤에는 바꿀 수 없다.
- 클러스터 역할에 정책을 붙이는 리소스에 `depends_on`을 걸어 두지 않으면, EKS가 권한 없이 리소스를 만들거나 삭제하지 못한다.

## 6. 이전과 혼용 — 무엇이 이어지고 무엇이 끊기나 (⑦)

Auto Mode는 기존 클러스터를 통째로 바꾸지 않고 워크로드 단위로 옮길 수 있다. AWS가 공식 지원하는 이전 경로는 **Managed Node Group**, **자체 Karpenter**, **Fargate** 세 가지다. 지원하지 않는 경로도 분명하다.

### 6-1. Managed Node Group → Auto Mode

클러스터에 Auto Mode를 켠 뒤, 각 노드 그룹을 하나씩 드레인한다. 노드가 빠지면 Auto Mode가 그 파드를 받을 새 노드를 만든다.

```bash
eksctl delete nodegroup --cluster=my-cluster --region=ap-northeast-2 --name=old-ng-1
```

이 전제 조건은 클러스터에 **Karpenter가 설치되어 있지 않을 것**이다.

### 6-2. 자체 Karpenter → Auto Mode

Karpenter v1.1 이상이 필요하다. 전환 중에는 **내장 `general-purpose` 노드풀을 켜지 않는다**. 선택 조건이 없는 풀이라 기존 파드까지 새 노드로 끌어들일 수 있다. 대신 다음 순서로 옮긴다.

1. Auto Mode를 켠다(내장 노드풀은 `system`만, 또는 비워 둔다).
2. **taint를 건 Auto Mode NodePool**을 만든다. `nodeClassRef`는 내장 `default` NodeClass를 가리킨다.
3. 옮길 워크로드에 toleration과 `nodeSelector: { eks.amazonaws.com/compute-type: auto }`를 추가한다.
4. 워크로드를 하나씩 옮기고 확인한다.
5. 기존 Karpenter NodePool을 지우고, Karpenter를 제거한다.

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: eks-auto-mode
spec:
  template:
    spec:
      nodeClassRef:
        group: eks.amazonaws.com
        kind: NodeClass
        name: default
      requirements:
        - key: "eks.amazonaws.com/instance-category"
          operator: In
          values: ["c", "m", "r"]
      taints:
        - key: "eks-auto-mode"
          effect: "NoSchedule"
```

Karpenter와 Auto Mode는 `nodepools.karpenter.sh`·`nodeclaims.karpenter.sh` CRD를 공유한다. 전환 중에는 이 CRD를 수정하지 않는다.

### 6-3. 애드온 정리 — 혼용이면 남기고, 아니면 제거

Auto Mode 컴퓨트에서는 **Amazon VPC CNI, kube-proxy, CoreDNS, Amazon EBS CSI Driver, EKS Pod Identity Agent** 애드온이 중복이다. 하지만 자체 관리 EC2·Managed Node Group·Fargate를 한 클러스터에 함께 두면 그 노드들은 이 애드온이 필요하다. AWS는 애드온에 안티 어피니티 규칙을 넣어 지원되는 컴퓨트 유형에만 애드온 파드가 뜨도록 했다. `DescribeAddonVersions` API로 각 애드온 버전의 `supported computeTypes`를 확인할 수 있다. 활성화한 뒤 이미 다른 컨트롤러(AWS Load Balancer Controller, 자체 Karpenter 등)를 쓰고 있었다면, Auto Mode가 관리하는 해당 기능과 충돌하지 않게 정리한다.

### 6-4. 영구 볼륨 — 프로비저너가 달라 그대로는 못 쓴다

| 자원 | 필드 | 표준(자체 관리) | EKS Auto Mode |
| --- | --- | --- | --- |
| StorageClass | `provisioner` | `ebs.csi.aws.com` | `ebs.csi.eks.amazonaws.com` |
| Service | `loadBalancerClass` | `service.k8s.aws/nlb` | `eks.amazonaws.com/nlb` |
| IngressClass | `controller` | `ingress.k8s.aws/alb` | `eks.amazonaws.com/alb` |
| IngressClassParams | `apiVersion` | `elbv2.k8s.aws/v1beta1` | `eks.amazonaws.com/v1` |
| TargetGroupBinding | `apiVersion` | `elbv2.k8s.aws/v1beta1` | `eks.amazonaws.com/v1` |
| NodeClass | `apiVersion` | `karpenter.sh/v1` | `eks.amazonaws.com/v1` |

EBS CSI 프로비저너가 다르므로 **기존 PVC/PV는 Auto Mode CSI가 마운트하지 못한다**. AWS가 안내하는 방법은 PV의 `persistentVolumeReclaimPolicy`를 `Retain`으로 바꿔 실제 EBS 볼륨을 남긴 뒤, PV를 지우고 같은 볼륨을 가리키는 새 PV를 정적으로 프로비저닝해 새 PVC에 연결하는 것이다. 애플리케이션을 멈추고 백업한 뒤 PV마다 반복해야 한다. AWS Labs의 `eks-auto-mode-ebs-migration-tool`도 있지만 PVC/PV를 삭제·재생성해야 하므로 비프로덕션에서 먼저 검증한다.

### 6-5. 로드밸런서 — 이전은 불가, 블루-그린으로

자체 AWS Load Balancer Controller가 만든 로드밸런서를 Auto Mode 관리로 **직접 넘기는 것은 지원되지 않는다**. 대신 두 컨트롤러를 함께 두고 `IngressClass`나 `loadBalancerClass`로 어느 쪽이 처리할지 고른 뒤, Auto Mode로 새 로드밸런서를 만들고 Route 53 같은 DNS 라우팅으로 트래픽을 조금씩 옮긴다. 검증이 끝나면 기존 로드밸런서와 컨트롤러를 정리한다.

### 6-6. 네트워킹·노드에서 공존 시 주의

- **혼용 클러스터는 CoreDNS Deployment를 유지**한다. 표준 노드는 Auto Mode의 노드 로컬 DNS에 접근할 수 없다. Auto Mode 노드로만 워크로드를 다 옮긴 뒤 제거한다.
- Auto Mode StorageClass로 만든 PVC는 Auto Mode 노드에만 스케줄된다. 혼용 클러스터에서 특정 워크로드를 Auto Mode로 보내려면 NodeClass의 `subnetSelectorTerms`·`securityGroupSelectorTerms` 태그 선택을 신중히 정한다. 태그 선택은 나중에 붙은 태그까지 잡으므로, 정확히 통제하려면 클러스터 역할의 `ec2:CreateNetworkInterface`를 특정 서브넷·보안 그룹으로 제한한 고객 관리형 정책을 쓰는 것이 안전하다.
- 커스텀 보안 그룹·`ENIConfig`·대체 CNI처럼 지원되지 않는 조합이 섞여 있으면 Auto Mode 노드로 넘어갈 수 없다.
- Auto Mode 노드는 SSH·SSM이 막혀 있다. 노드에서 무언가를 확인해야 하면 `kubectl debug`나 DaemonSet 기반 수집으로 대체한다.

### 6-7. 업그레이드와 롤백

컨트롤 플레인을 새 Kubernetes 버전으로 올리면, 새로 뜨는 Auto Mode 노드는 새 버전으로 시작하고 기존 노드는 PDB·NodePool Disruption Budget을 존중하며 점진적으로 교체된다. 롤백을 시작하면 EKS는 컨트롤 플레인을 되돌리기 전에 Karpenter 기반으로 **노드를 먼저 목표 버전으로 되돌린다**. 노드 롤백 시간은 disruption 제어에 따라 몇 분에서 최대 7일까지 걸릴 수 있고, `rollbackConfig.timeoutMinutes` 기본값은 720분(12시간)이다. `nodes: 0`인 드리프트 예산이나 노드의 `karpenter.sh/do-not-disrupt` 주석은 롤백을 막으므로 정리한다.

## 7. 비용 — 서울 리전(ap-northeast-2) 기준 (⑥)

### 7-1. 과금 구조

EKS Auto Mode 비용은 세 줄로 나뉜다.

1. **클러스터 요금** — 표준 EKS와 같은 **$0.10/시간** (월 730시간 기준 약 $73.00)
2. **EC2 인스턴스 요금** — On-Demand·Reserved Instance·Compute Savings Plans·Spot 모두 사용 가능
3. **Auto Mode 관리 수수료** — **인스턴스 유형별 고정액**. EC2 요금에 더해 **초 단위로 과금하고 1분 최소**가 붙는다. AWS는 이 수수료가 **EC2 구매 옵션과 무관**하다고 명시한다. Reserved Instance·Savings Plans·Spot으로 EC2 비용을 깎아도 관리 수수료는 그대로다.

조직 전체에서 Auto Mode 노드가 **150개를 넘길 계획이면 AWS 계정팀에 문의**하도록 안내한다. EBS 볼륨, ELB, 퍼블릭 IPv4, 노드→컨트롤 플레인 크로스 AZ 데이터 전송료는 별도다.

### 7-2. 서울 리전 단가 (2026-12-15 Price List API 기준)

아래는 AWS Price List API의 AmazonEKS 서울 리전 오퍼(`publicationDate` 2026-12-15T23:10:41Z)와 EC2 온디맨드 서울 리전 요금(2026-12-28 발행)에서 직접 조회한 목록 단가다. 세금·약정 할인은 반영하지 않았다.

| 인스턴스 | EC2 온디맨드 /시간 | Auto Mode 수수료 /시간 | EC2 대비 |
| --- | --- | --- | --- |
| `m5.large` | $0.11800 | **$0.01416** | 12.0% |
| `m5.xlarge` | $0.23600 | **$0.02832** | 12.0% |
| `m5.2xlarge` | $0.47200 | **$0.05664** | 12.0% |
| `m6i.xlarge` | $0.23600 | **$0.02832** | 12.0% |
| `m6g.large` | $0.09400 | **$0.01128** | 12.0% |
| `m6g.xlarge` | $0.18800 | **$0.02256** | 12.0% |
| `m7g.xlarge` | $0.20060 | **$0.02407** | 12.0% |
| `c5.large` | $0.09600 | **$0.01152** | 12.0% |
| `c7g.large` | $0.08160 | **$0.00979** | 12.0% |
| `c7g.xlarge` | $0.16320 | **$0.01958** | 12.0% |
| `r6i.large` | $0.15200 | **$0.01824** | 12.0% |
| `r7g.large` | $0.12920 | **$0.01550** | 12.0% |

- 서울 리전 Auto Mode 수수료 카탈로그는 774개 인스턴스 유형이고, 최소 `$0.00462`(c6g.medium)에서 최대 `$10.04033`(p6-b300.48xlarge)까지 유형별로 정해져 있다.
- 확인한 일반 C·M·R 인스턴스 유형은 모두 서울 리전 온디맨드 목록 단가의 **약 12%**(반올림 오차 범위)로 산출됐다(위 표의 EC2 대비 열은 Price List API 값으로 계산한 수치다). 다만 이 비율은 AWS가 고지한 공식 비율이 아니라 목록 단가 기준 결과이고, 수수료가 고정액이라 **Spot이나 Savings Plans로 EC2 할인을 받으면 실제 부담 비중은 12%보다 커진다.**

### 7-3. 월 비용 감각 (730시간 기준)

| 구성 | EC2 | Auto Mode 수수료 | 합계 |
| --- | --- | --- | --- |
| `m5.xlarge` 1대 | $172.28 | $20.67 | **$192.95** |
| `m5.xlarge` 10대 | $1,722.80 | $206.74 | **$1,929.54** |
| `m5.large` 10대 | $861.40 | $103.37 | **$964.77** |
| `m6g.xlarge` 10대 | $1,372.40 | $164.69 | **$1,537.09** |
| `c7g.xlarge` 10대 | $1,191.36 | $142.93 | **$1,334.29** |
| `r6i.xlarge` 4대 | $887.68 | $106.52 | **$994.20** |

여기에 클러스터 요금 월 $73.00(클러스터당)과 EBS·ELB·퍼블릭 IPv4·크로스 AZ 트래픽이 더해진다. 자체 Karpenter를 운영할 때 컨트롤러 파드·노드·운영 인력에 들던 비용과 비교해 판단한다.

### 7-4. 비용 가드레일

- **내장 NodePool** — C·M·R 패밀리, 5세대 이상, On-Demand만 허용해 비싼 가속 인스턴스나 Spot 중단을 기본으로 막는다. 다만 CPU·메모리 `limits`는 없다.
- **NodePool `limits`** — `cpu`·`memory`(정적 풀은 `nodes`) 상한을 걸면 한도에 닿았을 때 새 노드를 만들지 않는다. 파드는 Pending으로 남는다. 테스트·버스트성 워크로드 풀에 특히 유용하다.
- **통합(consolidation)을 막는 설정** — 파드의 `karpenter.sh/do-not-disrupt: "true"` 주석은 그 파드가 도는 노드를 통합·교체·종료 대상에서 빼고, `maxUnavailable: 0`이거나 `minAvailable`이 현재 레플리카 수와 같은 PDB도 통합을 사실상 멈춘다. 장시간 작업·체크포인트 없는 상태 저장 작업에만 제한적으로 쓰고, 보통은 PDB로 교체 속도만 조절한다.
- **가속 인스턴스 폴백** — 평소 Auto Mode는 가속·특수 인스턴스를 후순위로 두지만, 지속적인 인스턴스 생성 실패가 이어지면 가용성을 우선해 다른 허용 인스턴스로 띄운다. 비싼 인스턴스로의 폴백을 막으려면 NodePool 요구사항을 C·M·R로 명시적으로 제한한다.
- **정적 용량 풀** — 예약 인스턴스나 컴플라이언스상 고정 용량이 필요하면 `replicas`를 지정한 정적 NodePool로 예측 가능한 비용을 만든다.
- AWS 문서는 Auto Mode 리소스 최적화(resource optimization) 기능을 1.36 이상 클러스터 대상 프리뷰로 안내한다. 파드의 CPU·메모리 사용량을 보고 requests를 제자리에서 조정하는 기능으로, 프로덕션 적용 전에 리전·전제 조건을 문서에서 확인한다.

## 8. 운영 체크리스트

1. 클러스터가 Kubernetes **1.29 이상**인지 확인하고, 워크로드가 Linux 컨테이너로 커스텀 AMI·호스트 에이전트·Windows에 의존하지 않는지 점검한다.
2. 클러스터 IAM 역할에 정책 다섯 개(`AmazonEKSClusterPolicy`, `AmazonEKSComputePolicy`, `AmazonEKSBlockStoragePolicyV2`, `AmazonEKSLoadBalancingPolicy`, `AmazonEKSNetworkingPolicy`)와 신뢰 정책의 `sts:TagSession`을 추가한다.
3. 노드 IAM 역할에 `AmazonEKSWorkerNodeMinimalPolicy`, `AmazonEC2ContainerRegistryPullOnly`를 붙인다.
4. 기존 클러스터라면 VPC CNI·kube-proxy·EBS CSI·CSI snapshot controller·Pod Identity Agent 애드온을 최소 버전 이상으로 올린다.
5. `computeConfig`·`elasticLoadBalancing`·`blockStorage`를 한 요청으로 함께 켠다. 끌 때도 셋 다 함께 끈다.
6. ELB를 쓸 서브넷에 `kubernetes.io/role/elb`·`kubernetes.io/role/internal-elb` 태그가 있는지 확인한다.
7. 기본 `general-purpose`·`system` NodePool과 `default` NodeClass가 생성됐는지 `kubectl get nodepools,nodeclasses`로 본다.
8. 운영 워크로드용 커스텀 NodePool(Spot·ARM·AZ·크기·`limits`)과 NodeClass(전용 서브넷·보안 그룹·ephemeral 스토리지·Network Policy)를 만들고, 커스텀 NodeClass라면 `EC2` 타입 Access Entry와 `AmazonEKSAutoNodePolicy`를 연결한다.
9. StorageClass를 `ebs.csi.eks.amazonaws.com`으로 만들고 `allowedTopologies`·`WaitForFirstConsumer`·`encrypted: "true"`를 넣는다. 기존 PVC/PV는 `Retain` 후 정적 재프로비저닝 계획을 세운다.
10. IngressClass(`eks.amazonaws.com/alb`)·Service(`eks.amazonaws.com/nlb`)는 블루-그린 + DNS 전환으로 옮기고, 이전 로드밸런서는 검증 후 정리한다.
11. PDB·NodePool disruption budget·`do-not-disrupt`를 점검해 통합과 업그레이드·롤백이 막히지 않게 하고, NodePool `limits`와 비용 알림을 설정한다.
12. IMDS가 필요한 파드는 `hostNetwork: true`로, 호스트 레벨 에이전트는 DaemonSet으로 설계한다. 노드 디버깅은 SSH 대신 `kubectl debug` 절차로 문서화한다.

## 정리

- EKS Auto Mode는 컴퓨트(Karpenter 기반 오토스케일링), 스토리지(EBS CSI), 네트워킹(VPC CNI·노드 로컬 CoreDNS·Network Policy), 로드밸런싱(ALB·NLB 컨트롤러), Pod Identity Agent를 **클러스터 밖 AWS 관리 인프라**로 옮긴다. 1.29 이상 EKS 클러스터면 새 클러스터든 기존 클러스터든 활성화할 수 있다.
- 노드는 **EC2 managed instance**다. Bottlerocket 불변 AMI, SSH·SSM 차단, IMDSv2 hop limit 1 고정, 최대 21일 수명, AWS 자동 패치가 기본값이다. 커스터마이즈는 `NodePool`(스케줄링)과 `NodeClass`(인프라)로 한다. 내장 `general-purpose`·`system`은 켜고 끌 수만 있다.
- 비용은 클러스터 $0.10/시간 + EC2 요금 + **인스턴스 유형별 관리 수수료**다. 서울 리전에서 확인한 일반 C·M·R 유형 수수료는 온디맨드 목록 단가의 약 12%이고, 초 단위·1분 최소 과금이며 EC2 구매 옵션과 무관하다. NodePool `limits`, `do-not-disrupt`·PDB 점검, 요구사항 제한으로 비용을 통제한다.
- 표준 EKS에서 넘어갈 때는 노드 그룹 드레인·Karpenter taint 이전, 애드온 최소 버전, EBS 프로비저너 차이(PV 재생성), 로드밸런서 블루-그린, 혼용 시 CoreDNS Deployment 유지가 핵심이다. Windows·커스텀 AMI·대체 CNI·`ENIConfig`처럼 Auto Mode가 지원하지 않는 영역은 미리 걸러 낸다.

## 참고

- Amazon EKS, Automate cluster infrastructure with EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/automode.html
- Amazon EKS, Create an EKS Auto Mode Cluster with the AWS CLI: https://docs.aws.amazon.com/eks/latest/userguide/automode-get-started-cli.html
- Amazon EKS, Create an EKS Auto Mode Cluster with the eksctl CLI: https://docs.aws.amazon.com/eks/latest/userguide/automode-get-started-eksctl.html
- Amazon EKS, Enable EKS Auto Mode on an existing cluster: https://docs.aws.amazon.com/eks/latest/userguide/auto-enable-existing.html
- Amazon EKS, Enable or Disable Built-in NodePools: https://docs.aws.amazon.com/eks/latest/userguide/set-builtin-node-pools.html
- Amazon EKS, Create a Node Pool for EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/create-node-pool.html
- Amazon EKS, Create a Node Class for Amazon EKS: https://docs.aws.amazon.com/eks/latest/userguide/create-node-class.html
- Amazon EKS, Static Capacity Node Pools in EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/auto-static-capacity.html
- Amazon EKS, Learn about Amazon EKS Auto Mode Managed instances: https://docs.aws.amazon.com/eks/latest/userguide/automode-learn-instances.html
- Amazon EKS, Learn about identity and access in EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/auto-learn-iam.html
- Amazon EKS, Learn about VPC Networking and Load Balancing in EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/auto-networking.html
- Amazon EKS, Create a storage class: https://docs.aws.amazon.com/eks/latest/userguide/create-storage-class.html
- Amazon EKS, Create an IngressClass to configure an Application Load Balancer: https://docs.aws.amazon.com/eks/latest/userguide/auto-configure-alb.html
- Amazon EKS, Tag subnets for EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/tag-subnets-auto.html
- Amazon EKS, Enable EKS Auto Mode on existing EKS clusters (migration reference): https://docs.aws.amazon.com/eks/latest/userguide/migrate-auto.html
- Amazon EKS, Migrate from EKS Managed Node Groups to EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/auto-migrate-mng.html
- Amazon EKS, Migrate from Karpenter to EKS Auto Mode using kubectl: https://docs.aws.amazon.com/eks/latest/userguide/auto-migrate-karpenter.html
- Amazon EKS, Cost optimization in EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/auto-cost-control.html
- Amazon EKS, Rollback EKS Auto Mode clusters: https://docs.aws.amazon.com/eks/latest/userguide/rollback-automode.html
- Amazon EKS, Security considerations for Amazon EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/userguide/auto-security.html
- Amazon EKS, Configure EKS Auto Mode settings: https://docs.aws.amazon.com/eks/latest/userguide/settings-auto.html
- Amazon EKS Best Practices Guide, EKS Auto Mode: https://docs.aws.amazon.com/eks/latest/best-practices/automode.html
- Amazon EKS Pricing: https://aws.amazon.com/eks/pricing/
- Amazon EKS FAQs (Amazon EKS Auto Mode): https://aws.amazon.com/eks/faqs/
- AWS What's New, Announcing Amazon EKS Auto Mode (2024-12): https://aws.amazon.com/about-aws/whats-new/2024/12/amazon-eks-auto-mode/
- Terraform Registry, aws_eks_cluster (compute_config, storage_config): https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/eks_cluster
- AWS Price List API, AmazonEKS 서울 리전 오퍼(2026-12-15 발행): https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEKS/current/ap-northeast-2/index.json
