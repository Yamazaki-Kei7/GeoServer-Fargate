# 技術設計ドキュメント

## 概要

**目的**: 本機能は、FOSS4G Auckland 2025ワークショップ「Running and Auto Scaling Geoserver and PostgreSQL/PostGIS without managing servers in the AWS cloud Workshop」で手動構築されたインフラストラクチャを、AWS CDK（TypeScript）によるIaCで再現する。GeoServerをECS Fargate上で、Aurora Serverless v2（PostgreSQL + PostGIS）をデータソースとして、EFSを共有ストレージとして使用するマルチティアアーキテクチャを`cdk deploy`一発でデプロイ可能にする。

**ユーザー**: インフラ管理者・開発者が`cdk deploy`/`cdk destroy`で環境のライフサイクルを管理する。

**影響**: 新規プロジェクトとしてゼロからCDKスタックを構築する。既存システムへの影響なし。

### ゴール

- AWS CDK v2（TypeScript）で全9要件のリソースを単一スタックとして構築する
- ワークショップの手動構築と同等の構成をIaCで再現する
- 設定値をCDK Contextで外部化し、再利用性を確保する
- `cdk deploy`一発で全リソースをデプロイ、`cdk destroy`で全削除可能にする

### ノンゴール

- HTTPS/TLS対応（ワークショップではHTTPのみ）
- カスタムドメイン・Route 53統合
- PostGIS拡張の自動セットアップ（データベース内のSQL実行は範囲外）
- GeoServerの初期設定・データロード（EFSにマウントされたデータディレクトリの事前構成）
- CI/CDパイプラインの構築
- マルチリージョン対応

## アーキテクチャ

### アーキテクチャパターン & バウンダリマップ

```mermaid
graph TB
    subgraph Internet
        User[User Browser]
    end

    subgraph VPC 3AZ
        subgraph Public Subnets
            ALB[Application Load Balancer]
            ECS1[GeoServer Task 1]
            ECS2[GeoServer Task 2]
        end

        subgraph Private Subnets
            EFS[Amazon EFS]
            AuroraW[Aurora Writer]
            AuroraR[Aurora Reader]
        end

        NAT[NAT Gateway]
    end

    User -->|HTTP 80| ALB
    ALB -->|TCP 8080| ECS1
    ALB -->|TCP 8080| ECS2
    ECS1 -->|NFS 2049| EFS
    ECS2 -->|NFS 2049| EFS
    ECS1 -->|TCP 5432| AuroraW
    ECS2 -->|TCP 5432| AuroraW
    AuroraW --> AuroraR
    ECS1 --> NAT
    ECS2 --> NAT
```

**アーキテクチャ統合**:
- **選択パターン**: マルチティア（Web/App/Data）。ワークショップ構成に準拠し、パブリックサブネットにALBとECSタスク、プライベートサブネットにEFSとAuroraを配置
- **ドメイン/機能境界**: ネットワーク層（VPC/SG）、ストレージ層（EFS）、データ層（Aurora）、アプリケーション層（ECS/Fargate）、ロードバランサー層（ALB）の5つの論理境界
- **新規コンポーネントの理由**: 全リソースが新規構築（グリーンフィールド）
- **L2コンストラクト採用**: 要件の4つのセキュリティグループを明示的に制御し、EFS統合・スティッキーセッション等の詳細設定を正確に実装するため（詳細は`research.md`参照）

### テクノロジースタック

| レイヤー | 選択 / バージョン | 機能での役割 | メモ |
|-------|------------------|-----------------|-------|
| IaCフレームワーク | AWS CDK v2（TypeScript） | 全インフラの定義・デプロイ | `aws-cdk-lib`パッケージ |
| コンテナランタイム | ECS Fargate | GeoServerコンテナのサーバーレス実行 | マネージドインフラ不要 |
| コンテナイメージ | `docker.osgeo.org/geoserver:2.26.0` | GeoServer本体 | CDK Contextで外部化 |
| ロードバランサー | Application Load Balancer | HTTPトラフィック分散、ヘルスチェック | スティッキーセッション有効 |
| 共有ファイルシステム | Amazon EFS | GeoServerデータディレクトリの共有 | General Purpose、Bursting throughput |
| データベース | Aurora Serverless v2（PostgreSQL 15.7+互換） | 地理空間データ格納（PostGIS） | 0 ACUサポート。15.4は非推奨のため変更（`research.md`参照） |
| ネットワーク | VPC（3 AZ、Public/Private サブネット） | 全リソースのネットワーク基盤 | NAT Gateway×1 |
| シークレット管理 | AWS Secrets Manager | Aurora マスターユーザー認証情報 | CDK自動生成 |
| ログ | CloudWatch Logs | GeoServerコンテナログの集約 | ロググループ: `/ecs/geoserver` |

## システムフロー

### デプロイフロー

```mermaid
sequenceDiagram
    participant Dev as Developer
    participant CDK as CDK CLI
    participant CFn as CloudFormation
    participant AWS as AWS Services

    Dev->>CDK: cdk deploy
    CDK->>CFn: テンプレート送信
    CFn->>AWS: VPC, Subnets, NAT GW作成
    CFn->>AWS: Security Groups作成
    CFn->>AWS: EFS FileSystem作成
    CFn->>AWS: Aurora Cluster作成
    CFn->>AWS: ECS Cluster, Task Definition作成
    CFn->>AWS: ALB, Target Group作成
    CFn->>AWS: ECS Service作成
    AWS-->>CFn: 全リソース作成完了
    CFn-->>CDK: Stack Output ALB DNS
    CDK-->>Dev: ALB DNS名を表示
```

### リクエストフロー

```mermaid
sequenceDiagram
    participant User as User Browser
    participant ALB as ALB Port 80
    participant TG as Target Group Sticky
    participant ECS as GeoServer Port 8080
    participant EFS as EFS Data Dir
    participant DB as Aurora PostgreSQL

    User->>ALB: HTTP GET /geoserver/web
    ALB->>TG: ルーティング（スティッキーセッション）
    TG->>ECS: TCP 8080へ転送
    ECS->>EFS: 設定ファイル読み込み
    ECS->>DB: 地理空間クエリ（PostGIS）
    DB-->>ECS: クエリ結果
    ECS-->>ALB: HTTP 200 レスポンス
    ALB-->>User: レスポンス返却
```

## 要件トレーサビリティ

| 要件 | サマリー | コンポーネント | インターフェース | フロー |
|------|---------|------------|------------|-------|
| 1.1-1.4 | VPCネットワーク構成 | VpcConstruct | VPC, Subnets, NAT GW | デプロイフロー |
| 2.1-2.5 | セキュリティグループ構成 | SecurityGroupConstruct | 4つのSG定義 | デプロイフロー |
| 3.1-3.4 | EFS共有ファイルシステム | EfsConstruct | FileSystem, MountTarget | リクエストフロー |
| 4.1-4.9 | Aurora Serverless v2 | AuroraConstruct | DatabaseCluster, Instances | リクエストフロー |
| 5.1-5.6 | ECSクラスターとタスク定義 | EcsTaskConstruct | Cluster, TaskDef, Container | デプロイフロー、リクエストフロー |
| 6.1-6.6 | ALBとターゲットグループ | AlbConstruct | ALB, Listener, TargetGroup | リクエストフロー |
| 7.1-7.7 | ECSサービスとオートスケーリング | EcsServiceConstruct | FargateService, AutoScaling | デプロイフロー、リクエストフロー |
| 8.1-8.5 | CDKプロジェクト構成 | GeoServerStack（メインスタック） | Stack, Context, Outputs | デプロイフロー |
| 9.1-9.3 | 運用・監視 | EcsTaskConstruct, EcsServiceConstruct, AlbConstruct | CloudWatch Logs, Metrics | リクエストフロー |

## コンポーネント & インターフェース

| コンポーネント | ドメイン/レイヤー | 意図 | 要件カバレッジ | 主要依存関係 | コントラクト |
|-----------|--------------|--------|--------------|------------|-----------|
| GeoServerStack | CDK / メインスタック | 全リソースを束ねる単一スタック | 8.1-8.5 | 全コンポーネント (P0) | — |
| VpcConstruct | ネットワーク | VPC・サブネット・NATの構築 | 1.1-1.4 | なし | Service |
| SecurityGroupConstruct | ネットワーク | 4つのSGとルールの定義 | 2.1-2.5 | VpcConstruct (P0) | Service |
| EfsConstruct | ストレージ | EFSファイルシステムの構築 | 3.1-3.4 | VpcConstruct (P0), SecurityGroupConstruct (P0) | Service |
| AuroraConstruct | データ | Aurora Serverless v2クラスターの構築 | 4.1-4.9 | VpcConstruct (P0), SecurityGroupConstruct (P0) | Service |
| EcsTaskConstruct | アプリケーション | ECSクラスター・タスク定義・コンテナの構築 | 5.1-5.6, 9.1 | EfsConstruct (P0) | Service |
| AlbConstruct | ロードバランサー | ALB・リスナー・ターゲットグループの構築 | 6.1-6.6, 9.3 | VpcConstruct (P0), SecurityGroupConstruct (P0) | Service |
| EcsServiceConstruct | アプリケーション | Fargateサービス・オートスケーリングの構築 | 7.1-7.7, 9.2 | EcsTaskConstruct (P0), AlbConstruct (P0), SecurityGroupConstruct (P0), VpcConstruct (P0) | Service |

### ネットワーク層

#### VpcConstruct

| フィールド | 詳細 |
|-------|--------|
| 意図 | 3 AZにまたがるVPCとサブネットを構築し、全リソースのネットワーク基盤を提供する |
| 要件 | 1.1, 1.2, 1.3, 1.4 |

**責務 & 制約**
- VPCを3つのアベイラビリティゾーンにまたがって作成
- 各AZにパブリックサブネット1つとプライベートサブネット1つを作成（計6サブネット）
- NATゲートウェイを1つ作成（コスト最適化のためシングル）
- VPCエンドポイントは作成しない（ワークショップ仕様）

**依存関係**
- Inbound: なし（基盤コンポーネント）
- Outbound: なし

**コントラクト**: Service [x]

##### サービスインターフェース

```typescript
interface VpcOutputs {
  readonly vpc: ec2.IVpc;
  readonly publicSubnets: ec2.ISubnet[];
  readonly privateSubnets: ec2.ISubnet[];
}
```

**実装メモ**
- `ec2.Vpc`コンストラクタの`maxAzs: 3`、`natGateways: 1`で構築
- `subnetConfiguration`で`PUBLIC`と`PRIVATE_WITH_EGRESS`を定義
- `gatewayEndpoints`は設定しない

---

#### SecurityGroupConstruct

| フィールド | 詳細 |
|-------|--------|
| 意図 | 4つのセキュリティグループを作成し、コンポーネント間のトラフィックを最小権限で制御する |
| 要件 | 2.1, 2.2, 2.3, 2.4, 2.5 |

**責務 & 制約**
- ALB用SG: 0.0.0.0/0からHTTP 80を許可
- GeoServer用SG: ALB SGからTCP 8080を許可
- EFS用SG: GeoServer SGからNFS 2049を許可
- Aurora用SG: GeoServer SGからPostgreSQL 5432を許可
- 全SGはVPCに関連付け

**依存関係**
- Inbound: VpcConstruct — VPC参照 (P0)

**コントラクト**: Service [x]

##### サービスインターフェース

```typescript
interface SecurityGroupOutputs {
  readonly albSecurityGroup: ec2.ISecurityGroup;
  readonly geoserverSecurityGroup: ec2.ISecurityGroup;
  readonly efsSecurityGroup: ec2.ISecurityGroup;
  readonly auroraSecurityGroup: ec2.ISecurityGroup;
}
```

**実装メモ**
- 各SGを`ec2.SecurityGroup`で個別に作成
- `addIngressRule()`でソースSGとポートを明示的に指定
- ALB SGのみ`ec2.Peer.anyIpv4()`を使用

---

### ストレージ層

#### EfsConstruct

| フィールド | 詳細 |
|-------|--------|
| 意図 | 複数GeoServerタスク間で共有されるファイルシステムを構築する |
| 要件 | 3.1, 3.2, 3.3, 3.4 |

**責務 & 制約**
- EFSファイルシステムを作成
- マウントターゲットをプライベートサブネットに配置
- EFS用セキュリティグループを適用
- GeoServerの`/opt/geoserver_data/`パスにマウント可能な構成を提供

**依存関係**
- Inbound: VpcConstruct — VPC・プライベートサブネット (P0)
- Inbound: SecurityGroupConstruct — EFS用SG (P0)

**コントラクト**: Service [x]

##### サービスインターフェース

```typescript
interface EfsOutputs {
  readonly fileSystem: efs.IFileSystem;
  readonly fileSystemId: string;
}
```

**実装メモ**
- `efs.FileSystem`でVPCとセキュリティグループを指定して作成
- マウントターゲットはCDKが`vpcSubnets`設定に基づいて自動配置
- `removalPolicy: RemovalPolicy.DESTROY`で`cdk destroy`時に削除
- `performanceMode: GENERAL_PURPOSE`、`throughputMode: BURSTING`

---

### データ層

#### AuroraConstruct

| フィールド | 詳細 |
|-------|--------|
| 意図 | PostGIS対応のサーバーレスPostgreSQLデータベースを構築する |
| 要件 | 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9 |

**責務 & 制約**
- Aurora Serverless v2クラスター（PostgreSQL互換）を作成
- エンジンバージョン: PostgreSQL 15.7以上（15.4は非推奨かつ0 ACU非対応。`research.md`参照）
- Aurora Standardストレージ構成を使用
- Serverless v2スケーリング: 最小0 ACU（自動一時停止）、最大ACUはContextで外部化
- 初期データベース名を設定
- マスターユーザー認証情報をSecrets Managerで管理
- Writer + Reader（別AZ）のMulti-AZ構成
- プライベートサブネットに配置
- Aurora用SGを適用

**依存関係**
- Inbound: VpcConstruct — VPC・プライベートサブネット (P0)
- Inbound: SecurityGroupConstruct — Aurora用SG (P0)

**コントラクト**: Service [x]

##### サービスインターフェース

```typescript
interface AuroraOutputs {
  readonly cluster: rds.IDatabaseCluster;
  readonly clusterEndpoint: rds.Endpoint;
  readonly secret: secretsmanager.ISecret;
}
```

**実装メモ**
- `rds.DatabaseCluster`で構築
- `engine: rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_15_10 })`（または利用可能な最新15.x）
- `writer: rds.ClusterInstance.serverlessV2('writer')`
- `readers: [rds.ClusterInstance.serverlessV2('reader')]` — 別AZに自動配置
- `serverlessV2MinCapacity: 0`、`serverlessV2MaxCapacity`はContextで外部化
- `storageType: rds.DBClusterStorageType.AURORA`（Aurora Standard）
- `credentials: rds.Credentials.fromGeneratedSecret('postgres')`
- `defaultDatabaseName`はContextで外部化
- `removalPolicy: RemovalPolicy.DESTROY`

---

### アプリケーション層

#### EcsTaskConstruct

| フィールド | 詳細 |
|-------|--------|
| 意図 | GeoServerコンテナを実行するECSクラスターとFargateタスク定義を構築する |
| 要件 | 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 9.1 |

**責務 & 制約**
- ECSクラスターを作成
- Fargateタスク定義にGeoServerコンテナを含める
- コンテナポート8080を設定
- コンテナヘルスチェック設定（パス: `/geoserver/web`、インターバル: 30秒、タイムアウト: 10秒、開始期間: 10秒、リトライ: 3回）
- EFSボリュームをタスク定義に追加し、`/opt/geoserver_data/`にマウント
- CloudWatch Logsへのログ出力（ロググループ: `/ecs/geoserver`）

**依存関係**
- Inbound: EfsConstruct — EFSファイルシステム (P0)
- Inbound: VpcConstruct — VPC (P0、クラスター紐付け)

**コントラクト**: Service [x]

##### サービスインターフェース

```typescript
interface EcsTaskOutputs {
  readonly cluster: ecs.ICluster;
  readonly taskDefinition: ecs.FargateTaskDefinition;
}
```

**実装メモ**
- `ecs.Cluster`をVPCに紐付けて作成
- `ecs.FargateTaskDefinition`に`volumes`でEFSボリュームを宣言
- `ecs.ContainerDefinition`で`image: ecs.ContainerImage.fromRegistry(imageUri)`（Contextで外部化）
- `addMountPoints({ sourceVolume, containerPath: '/opt/geoserver_data/', readOnly: false })`
- `addPortMappings({ containerPort: 8080 })`
- ヘルスチェック: `healthCheck`プロパティで`command: ['CMD-SHELL', 'curl -f http://localhost:8080/geoserver/web || exit 1']`、`interval: Duration.seconds(30)`、`timeout: Duration.seconds(10)`、`startPeriod: Duration.seconds(10)`、`retries: 3`
- `ecs.LogDriver.awsLogs({ streamPrefix: 'geoserver', logGroup })`でログ出力
- EFSへのアクセス権限: `fileSystem.grantRootAccess(taskDefinition.taskRole.grantPrincipal)`

---

#### EcsServiceConstruct

| フィールド | 詳細 |
|-------|--------|
| 意図 | GeoServerをロードバランスされたFargateサービスとして実行し、オートスケーリングを設定する |
| 要件 | 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 9.2 |

**責務 & 制約**
- ECSサービスを作成しALBと統合
- 希望タスク数: 2
- パブリックサブネットに配置（`assignPublicIp: true`）、GeoServer用SGを適用
- ヘルスチェック猶予期間: 300秒
- オートスケーリング: 最小2、最大9タスク
- CPU使用率70%ターゲット追跡スケーリング
- スケールアウト/インクールダウン: 各300秒

**依存関係**
- Inbound: EcsTaskConstruct — クラスター・タスク定義 (P0)
- Inbound: AlbConstruct — ターゲットグループ (P0)
- Inbound: SecurityGroupConstruct — GeoServer用SG (P0)
- Inbound: VpcConstruct — パブリックサブネット (P0)
- Inbound: EfsConstruct — EFSセキュリティグループ接続許可 (P0)

**コントラクト**: Service [x]

##### サービスインターフェース

```typescript
interface EcsServiceOutputs {
  readonly service: ecs.FargateService;
  readonly scalableTarget: ecs.ScalableTaskCount;
}
```

**実装メモ**
- `ecs.FargateService`で`assignPublicIp: true`、`vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC }`
- `service.attachToApplicationTargetGroup(targetGroup)`でALB統合
- `healthCheckGracePeriod: Duration.seconds(300)`
- `service.autoScaleTaskCount({ minCapacity: 2, maxCapacity: 9 })`
- `scalableTarget.scaleOnCpuUtilization('CpuScaling', { targetUtilizationPercent: 70, scaleInCooldown: Duration.seconds(300), scaleOutCooldown: Duration.seconds(300) })`
- EFSへの接続許可: `fileSystem.connections.allowDefaultPortFrom(service.connections)`

---

### ロードバランサー層

#### AlbConstruct

| フィールド | 詳細 |
|-------|--------|
| 意図 | HTTPトラフィックを複数GeoServerコンテナに分散し、ヘルスチェックとスティッキーセッションを提供する |
| 要件 | 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 9.3 |

**責務 & 制約**
- ALBをパブリックサブネットに作成
- HTTP（ポート80）リスナーを設定
- IPアドレスタイプのターゲットグループ（HTTP、ポート8080）を作成
- ヘルスチェックパス: `/geoserver/web`、成功コード: `200,302`
- スティッキーセッション有効
- ALB用SGを適用

**依存関係**
- Inbound: VpcConstruct — VPC・パブリックサブネット (P0)
- Inbound: SecurityGroupConstruct — ALB用SG (P0)

**コントラクト**: Service [x]

##### サービスインターフェース

```typescript
interface AlbOutputs {
  readonly loadBalancer: elbv2.IApplicationLoadBalancer;
  readonly listener: elbv2.IApplicationListener;
  readonly targetGroup: elbv2.IApplicationTargetGroup;
}
```

**実装メモ**
- `elbv2.ApplicationLoadBalancer`で`internetFacing: true`、`vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC }`
- `loadBalancer.addListener('HttpListener', { port: 80 })`
- `listener.addTargets('GeoServerTarget', { port: 8080, targetType: elbv2.TargetType.IP })`
- `targetGroup.configureHealthCheck({ path: '/geoserver/web', healthyHttpCodes: '200,302' })`
- `stickinessCookieDuration: Duration.hours(1)`でスティッキーセッション有効化
- セキュリティグループは`loadBalancer`コンストラクタの`securityGroup`パラメータで明示指定

---

### メインスタック

#### GeoServerStack

| フィールド | 詳細 |
|-------|--------|
| 意図 | 全コンポーネントを統合し、CDKスタックとしてデプロイ/削除可能にする |
| 要件 | 8.1, 8.2, 8.3, 8.4, 8.5 |

**責務 & 制約**
- TypeScript AWS CDK v2プロジェクトとして構成
- 全リソースを単一スタック内で構築
- `cdk deploy`で全デプロイ、`cdk destroy`で全削除
- 設定値をCDK Contextパラメータで外部化
- ALB DNS名をCloudFormation Outputsとして出力

**依存関係**
- Outbound: 全コンポーネント (P0)

**コントラクト**: Service [x]

##### サービスインターフェース

```typescript
interface GeoServerStackContext {
  readonly databaseName: string;         // デフォルト: "geoserverdb"
  readonly geoserverImage: string;       // デフォルト: "docker.osgeo.org/geoserver:2.26.0"
  readonly auroraMaxCapacity: number;    // デフォルト: 2
  readonly auroraMinCapacity: number;    // デフォルト: 0
  readonly ecsTaskCpu: number;           // デフォルト: 1024
  readonly ecsTaskMemory: number;        // デフォルト: 2048
  readonly desiredTaskCount: number;     // デフォルト: 2
  readonly maxTaskCount: number;         // デフォルト: 9
  readonly minTaskCount: number;         // デフォルト: 2
  readonly cpuTargetUtilization: number; // デフォルト: 70
}
```

**実装メモ**
- `cdk.json`の`context`セクションでデフォルト値を定義
- `this.node.tryGetContext('key')`で取得し、デフォルト値にフォールバック
- `new cdk.CfnOutput(this, 'AlbDnsName', { value: alb.loadBalancerDnsName })`でALB DNS出力
- CDKプロジェクト構造:
  - `bin/app.ts` — エントリポイント
  - `lib/geoserver-stack.ts` — メインスタック定義
  - `cdk.json` — CDK設定とContextデフォルト値

## エラーハンドリング

### エラー戦略

CDKスタックレベルのエラーはCloudFormationが自動ロールバックで処理する。ランタイムエラーはECSとALBの組み込みメカニズムで対応。

### エラーカテゴリと対応

**デプロイエラー**:
- CloudFormationスタックのロールバック → CDKが自動で処理
- リソース制限・クォータ超過 → エラーメッセージでユーザーに通知

**ランタイムエラー**:
- コンテナクラッシュ → ECSサービスが自動で新タスクを起動
- ヘルスチェック失敗 → ALBがターゲットをunhealthyに設定し、ECSがタスクを置換
- データベース接続エラー → Aurora自動一時停止からの復帰遅延（0 ACU使用時）。GeoServerのリトライで対応

### 監視

- **コンテナログ**: CloudWatch Logs（`/ecs/geoserver`）でGeoServerログを集約（9.1）
- **CPUメトリクス**: ECSサービスのCPU使用率をオートスケーリング判定に使用（9.2）
- **ヘルスチェック**: ALBターゲットグループによる`/geoserver/web`のHTTPヘルスチェック（9.3）

## テスト戦略

### CDKユニットテスト
- VPCが3 AZで作成されることを検証
- セキュリティグループのインバウンドルールが正しいことを検証
- EFS、Aurora、ECS、ALBの各リソースがテンプレートに含まれることを検証
- CloudFormation Outputsが定義されていることを検証

### CDKスナップショットテスト
- 合成されたCloudFormationテンプレートのスナップショットテスト
- 意図しない変更の検出

### インテグレーションテスト
- `cdk synth`でテンプレートが正常に合成されることを検証
- `cdk deploy`後、ALB DNS名でGeoServerの`/geoserver/web`にアクセス可能なことを検証
- `cdk destroy`で全リソースが削除されることを検証

## セキュリティ考慮事項

- **ネットワーク分離**: 4つのセキュリティグループによる最小権限のトラフィック制御
- **認証情報管理**: Auroraのマスターパスワードは Secrets Managerで自動生成・管理。CDKコード内にハードコードしない
- **パブリックアクセス**: ALBのみインターネットに公開（HTTP 80）。GeoServerタスク、EFS、Auroraは直接のインターネットアクセスを受け付けない
- **暗号化**: EFSは暗号化を有効にする
- **注意**: HTTP（非HTTPS）のため、本番環境では別途TLS対応が必要（本プロジェクトのスコープ外）

## パフォーマンス & スケーラビリティ

- **水平スケーリング**: ECSオートスケーリング（2-9タスク）、CPU 70%ターゲット追跡
- **データベーススケーリング**: Aurora Serverless v2が0-N ACUで自動スケーリング
- **EFSスループット**: Burstingモードで開始。高負荷時はProvisioned Throughputへの変更を検討
- **スティッキーセッション**: GeoServerのHTTPセッションを維持しつつ、新規セッションは負荷分散
