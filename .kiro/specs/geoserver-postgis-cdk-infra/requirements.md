# 要件ドキュメント

## プロジェクト説明（入力）

FOSS4G Auckland 2025のワークショップ「Running and Auto Scaling Geoserver and PostgreSQL/PostGIS without managing servers in the AWS cloud Workshop」の内容をAWS CDKで再現する。

ワークショップではAWSマネジメントコンソールを使用して手動構築を行ったが、本プロジェクトでは同等のインフラストラクチャをAWS CDK（TypeScript）によるIaCで構築する。自分のAWSアカウントを使用する前提とする。

参照元ワークショップ: https://catalog.us-east-1.prod.workshops.aws/workshops/6c88d70d-b69d-435f-9990-3a651cdf5311/en-US

## 導入

本プロジェクトは、GeoServerをAWS Fargate上でホストし、Aurora Serverless v2（PostgreSQL + PostGIS）をデータソースとして接続するマルチティアアーキテクチャをAWS CDKで構築するものである。Amazon EFSを共有ファイルシステムとして利用し、GeoServerのウェブ層をスケールアウトする構成を実現する。

## 要件

### 要件 1: VPCネットワーク構成

**目的:** インフラ管理者として、GeoServerアーキテクチャの全コンポーネントを収容するセキュアなネットワーク基盤を構築したい。これにより、各層（ウェブ層・アプリケーション層・データ層）の適切なネットワーク分離を実現するため。

#### 受け入れ基準

1. The CDK stack shall VPCを3つのアベイラビリティゾーンにまたがって作成する
2. The CDK stack shall 各アベイラビリティゾーンにパブリックサブネットとプライベートサブネットを1つずつ（計3組）作成する
3. The CDK stack shall 1つのNATゲートウェイを作成し、プライベートサブネットからのインターネットアクセスを可能にする
4. The CDK stack shall VPCエンドポイントを作成しない（ワークショップ仕様に準拠）

### 要件 2: セキュリティグループ構成

**目的:** インフラ管理者として、各コンポーネント間の通信を最小権限の原則に基づいて制御したい。これにより、不正アクセスを防止しつつ必要な通信のみを許可するため。

#### 受け入れ基準

1. The CDK stack shall ALB用セキュリティグループを作成し、インターネット（0.0.0.0/0）からのHTTP（ポート80）インバウンドトラフィックを許可する
2. The CDK stack shall GeoServer用セキュリティグループを作成し、ALBセキュリティグループからのTCPポート8080のインバウンドトラフィックを許可する
3. The CDK stack shall EFS用セキュリティグループを作成し、GeoServerセキュリティグループからのNFS（ポート2049）インバウンドトラフィックを許可する
4. The CDK stack shall Aurora用セキュリティグループを作成し、GeoServerセキュリティグループからのPostgreSQL（ポート5432）インバウンドトラフィックを許可する
5. The CDK stack shall 各セキュリティグループをVPCに関連付ける

### 要件 3: EFS共有ファイルシステム

**目的:** インフラ管理者として、複数のGeoServerインスタンス間で設定・データディレクトリを共有するためのファイルシステムを構築したい。これにより、スケールアウト時にも統一された構成を維持するため。

#### 受け入れ基準

1. The CDK stack shall Amazon EFSファイルシステムを作成する
2. The CDK stack shall EFSのマウントターゲットをプライベートサブネットに配置する
3. The CDK stack shall EFSマウントターゲットにEFS用セキュリティグループを適用する
4. The CDK stack shall EFSファイルシステムがGeoServerの`/opt/geoserver_data/`パスにマウント可能である

### 要件 4: Aurora Serverless v2 PostgreSQLデータベース

**目的:** インフラ管理者として、PostGIS拡張を持つサーバーレスPostgreSQLデータベースを構築したい。これにより、地理空間データの格納とGeoServerからの利用を可能にし、需要に応じた自動スケーリングを実現するため。

#### 受け入れ基準

1. The CDK stack shall Aurora Serverless v2クラスター（PostgreSQL互換）を作成する
2. The CDK stack shall PostgreSQLエンジンバージョン15.4互換を使用する
3. The CDK stack shall Aurora Standardストレージ構成を使用する
4. The CDK stack shall Serverless v2のスケーリング構成で最小キャパシティを0 ACU（コールドスタート／自動一時停止）に設定する
5. The CDK stack shall 初期データベース名を設定する
6. The CDK stack shall マスターユーザー認証情報をAWS Secrets Managerで管理する
7. The CDK stack shall Writerインスタンスに加えて別のアベイラビリティゾーンにReaderインスタンスを作成する（Multi-AZ）
8. The CDK stack shall データベースクラスターをプライベートサブネットに配置する
9. The CDK stack shall Aurora用セキュリティグループをクラスターに適用する

### 要件 5: ECSクラスターとFargateタスク定義

**目的:** インフラ管理者として、GeoServerコンテナを実行するためのサーバーレスコンテナ基盤を構築したい。これにより、サーバー管理なしにGeoServerを運用するため。

#### 受け入れ基準

1. The CDK stack shall ECSクラスターを作成する
2. The CDK stack shall Fargateタスク定義を作成し、GeoServerコンテナ（`docker.osgeo.org/geoserver:2.26.0`）を含める
3. The CDK stack shall コンテナポートを8080に設定する
4. The CDK stack shall コンテナのヘルスチェックを設定する（パス: `/geoserver/web`、インターバル: 30秒、タイムアウト: 10秒、開始期間: 10秒、リトライ: 3回）
5. The CDK stack shall EFSボリュームをタスク定義に追加し、コンテナの`/opt/geoserver_data/`にマウントする
6. The CDK stack shall コンテナログをCloudWatch Logs（ロググループ: `/ecs/geoserver`）に出力する

### 要件 6: Application Load Balancerとターゲットグループ

**目的:** インフラ管理者として、GeoServerへのトラフィックを複数コンテナに分散したい。これにより、高可用性と負荷分散を実現するため。

#### 受け入れ基準

1. The CDK stack shall Application Load Balancer（ALB）をパブリックサブネットに作成する
2. The CDK stack shall ALBにHTTP（ポート80）リスナーを設定する
3. The CDK stack shall IPアドレスタイプのターゲットグループを作成し、プロトコルHTTP、ポート8080を設定する
4. The CDK stack shall ターゲットグループのヘルスチェックパスを`/geoserver/web`に設定し、成功コードを`200,302`とする
5. The CDK stack shall ターゲットグループのスティッキーセッションを有効にする（GeoServerのセッション管理に必要）
6. The CDK stack shall ALBにALB用セキュリティグループを適用する

### 要件 7: ECSサービスとオートスケーリング

**目的:** インフラ管理者として、GeoServerをロードバランスされたサービスとして実行し、負荷に応じて自動スケーリングさせたい。これにより、需要変動に対する弾力性のある運用を実現するため。

#### 受け入れ基準

1. The CDK stack shall ECSサービスを作成し、ALBと統合する
2. The CDK stack shall サービスの希望タスク数を2に設定する
3. The CDK stack shall サービスをパブリックサブネットに配置し、GeoServer用セキュリティグループを適用する
4. The CDK stack shall ヘルスチェック猶予期間を300秒に設定する
5. The CDK stack shall サービスオートスケーリングを設定する（最小タスク数: 2、最大タスク数: 9）
6. The CDK stack shall CPU使用率ベースのターゲット追跡スケーリングポリシーを設定する（ターゲット値: 70%）
7. The CDK stack shall スケールアウト・スケールインのクールダウン期間をそれぞれ300秒に設定する

### 要件 8: CDKプロジェクト構成

**目的:** 開発者として、CDKプロジェクトをTypeScriptで構築し、`cdk deploy`一発で全リソースをデプロイ可能にしたい。これにより、再現性のあるインフラ管理を実現するため。

#### 受け入れ基準

1. The CDK stack shall TypeScriptでAWS CDK v2プロジェクトとして構成する
2. The CDK stack shall `cdk deploy`コマンドで全リソースをデプロイ可能にする
3. The CDK stack shall `cdk destroy`コマンドで全リソースを削除可能にする
4. The CDK stack shall 設定値（データベース名、GeoServerイメージバージョンなど）を環境変数またはContextパラメータで外部化する
5. When `cdk deploy`が完了した時、the CDK stack shall ALBのDNS名をCloudFormation Outputsとして出力する

### 要件 9: 運用・監視

**目的:** インフラ管理者として、GeoServerとインフラの状態を監視できるようにしたい。これにより、障害の早期発見と対応を可能にするため。

#### 受け入れ基準

1. The CDK stack shall GeoServerコンテナのログをCloudWatch Logsに集約する
2. The CDK stack shall ECSサービスのCPU使用率メトリクスを利用してオートスケーリング判定を行う
3. The CDK stack shall ALBのターゲットグループヘルスチェックによるコンテナ死活監視を行う
