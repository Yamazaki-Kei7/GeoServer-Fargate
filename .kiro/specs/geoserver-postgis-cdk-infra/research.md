# リサーチ & 設計決定ログ

## サマリー
- **機能**: `geoserver-postgis-cdk-infra`
- **ディスカバリースコープ**: 新規機能（グリーンフィールド）
- **主要な発見**:
  - PostgreSQL 15.4はAWS RDSで非推奨。Aurora Serverless v2の0 ACU（自動一時停止）を利用するには15.7以上が必要
  - CDK L3コンストラクト（`ApplicationLoadBalancedFargateService`）はEFSマウント・スティッキーセッション・カスタムSG設定の制御が不十分。L2コンストラクトを使用して個別構築する
  - ECS Fargate + EFSボリュームマウントはCDKで完全にサポートされており、公式サンプルが存在する

## リサーチログ

### Aurora PostgreSQLエンジンバージョンの互換性

- **コンテキスト**: 要件4.2でPostgreSQL 15.4互換を指定しているが、CDKでの対応状況を確認
- **参照ソース**:
  - AWS CDK `AuroraPostgresEngineVersion` API リファレンス（constructs.dev）
  - Aurora Serverless v2 スケーリング to zero ドキュメント（docs.aws.amazon.com）
- **発見**:
  - `VER_15_4`はCDK v2.239.0で`deprecated`とマークされている。理由: "Version 15.4 is no longer supported by Amazon RDS"
  - Aurora Serverless v2の0 ACUサポートはPostgreSQL 13.15+、14.12+、**15.7+**、16.3+で利用可能
  - 要件4.4で最小キャパシティ0 ACUを指定しているが、15.4では実現不可能
- **含意**:
  - エンジンバージョンを**15.7以上**（推奨: `VER_15_10`など最新の15.x系パッチ）に変更する必要がある
  - CDKのContextパラメータで外部化し、将来のバージョンアップに対応

### CDK L3 vs L2コンストラクト選択

- **コンテキスト**: `ApplicationLoadBalancedFargateService`（L3）で一括構築するか、L2コンストラクトで個別構築するか
- **参照ソース**:
  - AWS CDK `aws-ecs-patterns` README
  - AWS CDK Examples: `fargate-service-with-efs`
  - Context7 CDKドキュメント
- **発見**:
  - L3コンストラクトは便利だが以下の制限がある:
    - EFSボリュームの直接的なサポートがない（カスタムタスク定義を渡す必要あり）
    - セキュリティグループの個別制御が困難（要件2の4つのSGを明示的に管理する必要）
    - スティッキーセッションは生成後の`targetGroup`に対して設定可能
  - L2コンストラクト使用時:
    - `ec2.Vpc`, `ec2.SecurityGroup`, `efs.FileSystem`, `rds.DatabaseCluster`, `ecs.Cluster`, `ecs.FargateTaskDefinition`, `ecs.FargateService`, `elbv2.ApplicationLoadBalancer`を個別にインスタンス化
    - 全リソース間の依存関係とセキュリティグループルールを明示的に制御可能
- **含意**: L2コンストラクトを採用し、要件の全セキュリティグループルールを明示的に定義する

### EFS + ECS Fargateの統合パターン

- **コンテキスト**: GeoServerのデータディレクトリをEFSで複数タスク間で共有する方法
- **参照ソース**:
  - AWS CDK Examples: `typescript/ecs/fargate-service-with-efs/index.ts`
  - `aws-cdk-lib.aws_ecs.Volume` APIドキュメント
- **発見**:
  - `FargateTaskDefinition`のコンストラクタに`volumes`プロパティで`efsVolumeConfiguration`を指定
  - `ContainerDefinition.addMountPoints()`でコンテナ内パスにマウント
  - EFSアクセスにはIAMロールへの`grantRootAccess()`とセキュリティグループ間の接続許可が必要
  - Fargateは内部的にEFSマウント用のsupervisorコンテナを自動生成する（少量のメモリを消費）
- **含意**: 公式サンプルのパターンに従い、タスク定義でEFSボリュームを宣言しマウントポイントを設定

### ALBスティッキーセッション設定

- **コンテキスト**: GeoServerはHTTPセッションを使用するため、同一ユーザーのリクエストを同一コンテナにルーティングする必要がある
- **参照ソース**:
  - AWS CDK `aws-elasticloadbalancingv2` README
  - Context7 CDKドキュメント（sticky sessions）
- **発見**:
  - `ApplicationTargetGroup`の`stickinessCookieDuration`プロパティで設定可能
  - Duration-based sticky（LBが生成するcookie）で十分
  - CDK例: `stickinessCookieDuration: Duration.hours(1)`
- **含意**: ターゲットグループ作成時に`stickinessCookieDuration`を設定

### ECSサービスのパブリックサブネット配置

- **コンテキスト**: 要件7.3でECSサービスをパブリックサブネットに配置すると指定
- **参照ソース**:
  - AWS CDK `aws-ecs` API、`aws-events-targets` README
- **発見**:
  - Fargateタスクをパブリックサブネットに配置する場合、`assignPublicIp: true`が必要
  - ワークショップではパブリックサブネット+パブリックIPでタスクを配置している（NATゲートウェイ経由ではなく直接インターネットアクセス）
  - `FargateService`の`vpcSubnets`と`assignPublicIp`で制御
- **含意**: サービス定義で`assignPublicIp: true`と`vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC }`を指定

### Aurora Serverless v2の0 ACU（自動一時停止）設定

- **コンテキスト**: 要件4.4で最小0 ACUを指定。CDKでの設定方法を確認
- **参照ソース**:
  - AWS公式発表: "Amazon Aurora Serverless v2 supports scaling to zero capacity"（2024年11月）
  - AWS RDS APIリファレンス: `ServerlessV2ScalingConfiguration`
- **発見**:
  - `serverlessV2MinCapacity: 0`で設定可能（対応エンジンバージョンが必要）
  - `SecondsUntilAutoPause`パラメータで自動一時停止までの待機時間を設定（デフォルト300秒、範囲: 300-86400秒）
  - CDKではL1 `CfnDBCluster`のoverrideまたはCDK側のサポート状況を確認する必要あり
  - CDK v2の`DatabaseCluster`では`serverlessV2MinCapacity`に`0`を設定可能（対応バージョン以降）
- **含意**: エンジンバージョンを15.7+に変更し、`serverlessV2MinCapacity: 0`を設定

## アーキテクチャパターン評価

| オプション | 説明 | 強み | リスク / 制限 | メモ |
|--------|-------------|-----------|---------------------|-------|
| L3コンストラクト（`ApplicationLoadBalancedFargateService`） | ECS Patterns L3で一括構築 | コード量が少ない、ベストプラクティス内蔵 | EFS統合、カスタムSG、スティッキーセッションの細かい制御が困難 | 要件の詳細なSG制御と合致しない |
| L2コンストラクト個別構築 | VPC、SG、EFS、Aurora、ECS、ALBを個別にインスタンス化 | 全リソースを明示的に制御、要件との1:1マッピングが可能 | コード量が多い、CDK知識が必要 | **採用** — 要件の全SGルールを正確に再現可能 |
| 単一スタック構成 | 全リソースを1つのCDKスタックに配置 | デプロイ/破棄が単純、依存関係管理が容易 | 大規模化時にスタック制限に到達する可能性 | ワークショップ規模では問題なし |

## 設計決定

### 決定: L2コンストラクトによる個別構築

- **コンテキスト**: 要件で4つのセキュリティグループの明示的な定義、EFS統合、カスタムヘルスチェック、スティッキーセッション等を要求
- **代替案**:
  1. `ApplicationLoadBalancedFargateService` L3コンストラクト — 簡潔だがカスタマイズ性が不足
  2. L2コンストラクト個別構築 — フルコントロール
- **選択アプローチ**: L2コンストラクトで全リソースを個別に定義
- **理由**: 要件の4つのセキュリティグループ（ALB, GeoServer, EFS, Aurora）を明示的に制御する必要があり、EFSボリュームマウント、スティッキーセッション、カスタムヘルスチェックの全てを正確に設定する必要がある
- **トレードオフ**: コード量が増加するが、要件との正確なマッピングとワークショップ構成の忠実な再現を優先
- **フォローアップ**: CDKのバージョンによる`serverlessV2MinCapacity: 0`のサポート状況を実装時に確認

### 決定: PostgreSQLエンジンバージョンの変更

- **コンテキスト**: 要件4.2で15.4互換を指定しているが、非推奨かつ0 ACU非対応
- **代替案**:
  1. 15.4を使用（0 ACU機能を諦める） — 要件4.4と矛盾
  2. 15.7+を使用（0 ACU対応、最小限の変更）
  3. 16.x系を使用（最新メジャーバージョン）
- **選択アプローチ**: PostgreSQL 15.7以上を使用（CDKの`VER_15_10`等の最新パッチを推奨）
- **理由**: 15.4は非推奨であり、要件4.4の0 ACU（自動一時停止）を実現するには15.7以上が必須。15.x系内での変更に留めることで互換性リスクを最小化
- **トレードオフ**: ワークショップのオリジナル指定からの逸脱。ただし機能的には上位互換
- **フォローアップ**: CDK Contextパラメータで外部化し、ユーザーがバージョンを選択可能にする

### 決定: 単一スタック構成

- **コンテキスト**: 要件8.2/8.3で`cdk deploy`/`cdk destroy`一発での操作を要求
- **代替案**:
  1. 単一スタック — 全リソースを1スタックに
  2. マルチスタック（ネットワーク/データ/アプリ） — レイヤー分離
- **選択アプローチ**: 単一スタック
- **理由**: ワークショップ規模のプロジェクトであり、`cdk deploy`一発の要件に直結。マルチスタックは管理複雑性を増すだけ
- **トレードオフ**: 将来的な分離が必要になった場合のリファクタリングコスト
- **フォローアップ**: なし

## リスク & 緩和策

- **PostgreSQLバージョンの互換性** — CDK Contextで外部化し、使用可能なバージョンをバリデーション
- **GeoServer Dockerイメージの可用性** — `docker.osgeo.org/geoserver:2.26.0`は公開レジストリだがSLA保証なし。CDK Contextで外部化しイメージ変更を容易にする
- **EFS + Fargateのパフォーマンス** — EFS throughput modeをBurstingで開始。必要に応じてProvisioned Throughputに変更可能
- **Aurora 0 ACUのコールドスタート遅延** — 自動一時停止からの復帰に数十秒かかる。開発/テスト環境では許容可能
- **NATゲートウェイコスト** — 1つのNATゲートウェイは要件だが、マルチAZでの可用性は低下する（ワークショップ仕様に準拠）

## リファレンス

- [Aurora Serverless v2 scaling to zero](https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-aurora-serverless-v2-scaling-zero-capacity/) — 0 ACUサポートの公式発表
- [Aurora Serverless v2 auto-pause](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html) — 自動一時停止の詳細設定
- [AWS CDK ECS Fargate with EFS example](https://github.com/aws-samples/aws-cdk-examples/tree/main/typescript/ecs/fargate-service-with-efs) — 公式CDKサンプル
- [AWS CDK Aurora PostgreSQL example](https://github.com/aws-samples/aws-cdk-examples/tree/main/typescript/postgres-lambda) — Aurora Serverless v2 CDKサンプル
- [AWS CDK `AuroraPostgresEngineVersion` API](https://constructs.dev/packages/aws-cdk-lib/v/2.239.0/api/AuroraPostgresEngineVersion?submodule=aws_rds) — エンジンバージョン一覧
