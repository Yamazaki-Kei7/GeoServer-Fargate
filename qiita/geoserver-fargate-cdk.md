---
title: 【AWS CDK】GeoServer + PostGIS on Fargate をコード一発で構築する
tags:
  - AWS
  - CDK
  - GeoServer
  - PostGIS
  - Fargate
private: false
updated_at: ''
id: null
organization_url_name: null
slide: false
ignorePublish: false
---

:::note warn
FOSS4G Auckland 2025のワークショップ「Running and Auto Scaling Geoserver and PostgreSQL/PostGIS without managing servers in the AWS cloud Workshop」をおさらいする記事です。
ワークショップの資料は以下になります。

https://catalog.us-east-1.prod.workshops.aws/workshops/6c88d70d-b69d-435f-9990-3a651cdf5311/en-US

ワークショップではAWSマネジメントコンソールで作業しましたが、今回の記事ではCDKで構築していきます。
:::

## はじめに

GeoServerは、PostGIS拡張機能を追加したPostgreSQLを含む、多様なデータソースを活用できます。PostGISは、PostgreSQLオブジェクトリレーショナルデータベースに空間情報処理機能を追加する拡張機能です。

Aurora ServerlessにおいてPostGIS拡張機能付きのPostgreSQLがAWSでサポートされたことを受け、本稿ではGeoServerをPostgreSQLソースに接続し、マルチティア（多層）アーキテクチャの構成例を紹介します。また、Amazon Elastic File System（EFS）の共有ファイルシステムを利用して、GeoServerのウェブ層をスケールアウトする方法についても探っていきます。

### 完成アーキテクチャ

本記事で構築するアーキテクチャの全体像です。

```mermaid
graph TB
    User([Internet]) --> ALB

    subgraph VPC["VPC (3 AZ)"]
        subgraph Public["Public Subnets"]
            ALB["ALB<br/>HTTP:80"]
            ECS1["GeoServer Task 1<br/>:8080"]
            ECS2["GeoServer Task 2<br/>:8080"]
            ECSN["GeoServer Task N<br/>Auto Scaling"]
        end

        subgraph Private["Private Subnets"]
            EFS["EFS<br/>Encrypted"]
            Aurora["Aurora Serverless v2<br/>PostgreSQL 15.10 + PostGIS"]
            NAT["NAT Gateway"]
        end
    end

    subgraph Monitoring
        CWLogs["CloudWatch Logs<br/>/ecs/geoserver"]
        Secrets["Secrets Manager<br/>DB Credentials"]
    end

    ALB --> ECS1
    ALB --> ECS2
    ALB --> ECSN
    ECS1 --> EFS
    ECS2 --> EFS
    ECSN --> EFS
    ECS1 --> Aurora
    ECS2 --> Aurora
    ECSN --> Aurora
    ECS1 -.-> CWLogs
    ECS1 -.-> NAT
    Aurora -.-> Secrets
```

ワークショップではマネジメントコンソールで1つずつリソースを作成しましたが、CDKを使えば `cdk deploy` 一発で上記の全リソースをデプロイできます。

### 前提条件

- AWSアカウント（自分のアカウントを使用）
- Node.js がインストール済み
- AWS CLI が設定済み（`aws configure` 完了）
- AWS CDK CLI（`npm install -g aws-cdk` またはプロジェクト内の `npx cdk` を使用）

## プロジェクトのセットアップ

まず、CDKプロジェクトを初期化します。

```bash
mkdir geoserver-fargate && cd geoserver-fargate
npx cdk init app --language typescript
```

次に、`cdk.json` の `context` に設定パラメータを定義します。ワークショップの各手順でハードコードしていた値を、ここに集約して外部化するのがポイントです。

```json:cdk.json
{
  "app": "npx ts-node --prefer-ts-exts bin/app.ts",
  "context": {
    "databaseName": "geoserverdb",
    "geoserverImage": "docker.osgeo.org/geoserver:2.26.0",
    "auroraMaxCapacity": 2,
    "auroraMinCapacity": 0,
    "ecsTaskCpu": 1024,
    "ecsTaskMemory": 2048,
    "desiredTaskCount": 2,
    "maxTaskCount": 9,
    "minTaskCount": 2,
    "cpuTargetUtilization": 70
  }
}
```

| パラメータ | 説明 |
|---|---|
| `databaseName` | Aurora のデータベース名 |
| `geoserverImage` | GeoServer の Docker イメージ URI |
| `auroraMinCapacity` / `auroraMaxCapacity` | Aurora Serverless v2 の ACU 範囲 |
| `ecsTaskCpu` / `ecsTaskMemory` | Fargate タスクのスペック |
| `desiredTaskCount` | 初期のタスク数 |
| `minTaskCount` / `maxTaskCount` | Auto Scaling のタスク数範囲 |
| `cpuTargetUtilization` | CPU 使用率の閾値（%） |

## インフラストラクチャを構築する

ここから `lib/geoserver-stack.ts` にリソースを定義していきます。まずはファイルの骨格とContext パラメータの読み込みから始めます。

```typescript:lib/geoserver-stack.ts
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';

export class GeoServerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // --- Context Parameters ---
    const databaseName = this.node.tryGetContext('databaseName') ?? 'geoserverdb';
    const geoserverImage = this.node.tryGetContext('geoserverImage') ?? 'docker.osgeo.org/geoserver:2.26.0';
    const auroraMaxCapacity = this.node.tryGetContext('auroraMaxCapacity') ?? 2;
    const auroraMinCapacity = this.node.tryGetContext('auroraMinCapacity') ?? 0;
    const ecsTaskCpu = this.node.tryGetContext('ecsTaskCpu') ?? 1024;
    const ecsTaskMemory = this.node.tryGetContext('ecsTaskMemory') ?? 2048;
    const desiredTaskCount = this.node.tryGetContext('desiredTaskCount') ?? 2;
    const maxTaskCount = this.node.tryGetContext('maxTaskCount') ?? 9;
    const minTaskCount = this.node.tryGetContext('minTaskCount') ?? 2;
    const cpuTargetUtilization = this.node.tryGetContext('cpuTargetUtilization') ?? 70;

    // 以降、この中にリソースを追加していきます
  }
}
```

`this.node.tryGetContext()` で `cdk.json` の値を読み込み、`??` で万一未定義の場合のフォールバック値を提供しています。

### VPCを設定する

ワークショップでは「VPC and more」を選択して VPC を作成しました。CDK ではわずか数行で同等の構成を実現できます。

```typescript:lib/geoserver-stack.ts
// --- VPC ---
const vpc = new ec2.Vpc(this, 'Vpc', {
  maxAzs: 3,
  natGateways: 1,
  subnetConfiguration: [
    {
      cidrMask: 24,
      name: 'Public',
      subnetType: ec2.SubnetType.PUBLIC,
    },
    {
      cidrMask: 24,
      name: 'Private',
      subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
    },
  ],
});
```

**ポイント:**

- `maxAzs: 3` で3つのアベイラビリティゾーンに展開（ワークショップと同じ）
- `natGateways: 1` でNATゲートウェイを1台に制限（コスト最適化）
- パブリックサブネットとプライベートサブネットが各AZに1つずつ自動的に作成される
- ワークショップでは「VPC endpoints: none」を選択しましたが、CDKでは指定しなければ作成されないのでそのままでOK

:::note info
マネジメントコンソールでは VPC ID をメモして後続の手順で参照する必要がありましたが、CDK では変数 `vpc` を直接参照できるため、ID の管理が不要です。
:::

### セキュリティグループを作成する

ワークショップでは4つのセキュリティグループ（ALB / GeoServer / EFS / PostGIS）を1つずつ作成し、それぞれのインバウンドルールを手動で設定しました。CDK では以下のように定義します。

```typescript:lib/geoserver-stack.ts
// --- Security Groups ---

// ALB用: インターネットからHTTP(80)を許可
const albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
  vpc,
  description: 'Security group for ALB',
  allowAllOutbound: true,
});
albSecurityGroup.addIngressRule(
  ec2.Peer.anyIpv4(),
  ec2.Port.tcp(80),
  'Allow HTTP from internet',
);

// GeoServer用: ALBからTCP 8080を許可
const geoserverSecurityGroup = new ec2.SecurityGroup(this, 'GeoServerSecurityGroup', {
  vpc,
  description: 'Security group for GeoServer ECS tasks',
  allowAllOutbound: true,
});
geoserverSecurityGroup.addIngressRule(
  albSecurityGroup,
  ec2.Port.tcp(8080),
  'Allow TCP 8080 from ALB',
);

// EFS用: GeoServerからNFS(2049)を許可
const efsSecurityGroup = new ec2.SecurityGroup(this, 'EfsSecurityGroup', {
  vpc,
  description: 'Security group for EFS',
  allowAllOutbound: true,
});
efsSecurityGroup.addIngressRule(
  geoserverSecurityGroup,
  ec2.Port.tcp(2049),
  'Allow NFS from GeoServer',
);

// Aurora用: GeoServerからPostgreSQL(5432)を許可
const auroraSecurityGroup = new ec2.SecurityGroup(this, 'AuroraSecurityGroup', {
  vpc,
  description: 'Security group for Aurora',
  allowAllOutbound: true,
});
auroraSecurityGroup.addIngressRule(
  geoserverSecurityGroup,
  ec2.Port.tcp(5432),
  'Allow PostgreSQL from GeoServer',
);
```

**ポイント:**

- ワークショップでは「セキュリティグループIDをメモしてください」と何度も指示がありましたが、CDK ではセキュリティグループオブジェクトを直接参照できるので不要
- `addIngressRule` の第1引数にセキュリティグループオブジェクトを渡すことで、ソースとしてセキュリティグループを指定（ワークショップの「Source: HOLGeoserver」に相当）
- 最小権限の原則に基づき、必要なポートだけを許可

:::note warn
ワークショップでは本番環境ではHTTPSの使用が推奨されています。本記事でもワークショップに合わせてHTTPのみの構成としています。
:::

### EFSを作成する

ワークショップではEFSコンソールから「Customize」でプライベートサブネットにマウントターゲットを作成し、セキュリティグループを `HOLEFS` に変更しました。CDK では以下の通りです。

```typescript:lib/geoserver-stack.ts
// --- EFS ---
const fileSystem = new efs.FileSystem(this, 'GeoServerEfs', {
  vpc,
  securityGroup: efsSecurityGroup,
  vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
  performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
  throughputMode: efs.ThroughputMode.BURSTING,
  encrypted: true,
  removalPolicy: cdk.RemovalPolicy.DESTROY,
});
```

**ポイント:**

- `vpcSubnets` でプライベートサブネットを指定すると、各AZのプライベートサブネットにマウントターゲットが自動作成される（ワークショップで手動で3つのAZそれぞれにセキュリティグループを設定した作業が不要）
- `encrypted: true` で保存時の暗号化を有効化
- `removalPolicy: cdk.RemovalPolicy.DESTROY` で `cdk destroy` 時に自動削除（ワークショップ用途のため）

### Aurora PostgreSQLデータベースを作成する

ワークショップではRDSコンソールから多数の設定項目を1つずつ選択してデータベースを作成しました。CDK では以下のように定義します。

```typescript:lib/geoserver-stack.ts
// --- Aurora Serverless v2 ---
const auroraCluster = new rds.DatabaseCluster(this, 'AuroraCluster', {
  engine: rds.DatabaseClusterEngine.auroraPostgres({
    version: rds.AuroraPostgresEngineVersion.VER_15_10,
  }),
  writer: rds.ClusterInstance.serverlessV2('writer'),
  readers: [rds.ClusterInstance.serverlessV2('reader')],
  serverlessV2MinCapacity: auroraMinCapacity,
  serverlessV2MaxCapacity: auroraMaxCapacity,
  storageType: rds.DBClusterStorageType.AURORA,
  credentials: rds.Credentials.fromGeneratedSecret('postgres'),
  defaultDatabaseName: databaseName,
  vpc,
  vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
  securityGroups: [auroraSecurityGroup],
  removalPolicy: cdk.RemovalPolicy.DESTROY,
});
```

**ポイント:**

- `AuroraPostgresEngineVersion.VER_15_10` で PostgreSQL 15.10 互換の Aurora を指定（ワークショップでは 15.4 を使用）
- `ClusterInstance.serverlessV2` で Writer と Reader の2インスタンス構成（ワークショップの「Multi AZ: Create an Aurora Replica or Reader node in a different AZ」に相当）
- `Credentials.fromGeneratedSecret('postgres')` で **Secrets Manager による自動的なパスワード管理** を実現。ワークショップでは手動でパスワードを入力していましたが、CDK ではベストプラクティスに従い Secrets Manager を使用
- `storageType: DBClusterStorageType.AURORA` でAurora Standardストレージを指定

:::note info
ワークショップでは「Note: While we do not use AWS Secrets Manager in the lab this would be a best practice for a production deployment.」と記載されていました。CDK版ではこのベストプラクティスをデフォルトで採用しています。
:::

### ECSクラスターを作成する

ワークショップではECSコンソールから「HOLCluster」という名前でクラスターを作成しました。CDK ではたった3行です。

```typescript:lib/geoserver-stack.ts
// --- ECS Cluster ---
const cluster = new ecs.Cluster(this, 'EcsCluster', {
  vpc,
});
```

CDK で ECS クラスターを作成すると、Fargate のサポートがデフォルトで有効になります。

### ECSタスク定義の作成

ワークショップでは多くの手順がありました。コンテナの設定、ポートマッピング、ヘルスチェック、ロギング、EFSボリュームのマウントなどをすべて1つの画面で設定しました。CDK では以下のように構造的に定義できます。

```typescript:lib/geoserver-stack.ts
// --- CloudWatch Logs ---
const logGroup = new logs.LogGroup(this, 'GeoServerLogGroup', {
  logGroupName: '/ecs/geoserver',
  removalPolicy: cdk.RemovalPolicy.DESTROY,
  retention: logs.RetentionDays.ONE_MONTH,
});

// --- Task Definition ---
const taskDefinition = new ecs.FargateTaskDefinition(this, 'GeoServerTaskDef', {
  cpu: ecsTaskCpu,
  memoryLimitMiB: ecsTaskMemory,
  volumes: [
    {
      name: 'geoserver-data',
      efsVolumeConfiguration: {
        fileSystemId: fileSystem.fileSystemId,
        transitEncryption: 'ENABLED',
        authorizationConfig: {
          iam: 'ENABLED',
        },
      },
    },
  ],
});

// --- Container ---
const container = taskDefinition.addContainer('geoserver', {
  image: ecs.ContainerImage.fromRegistry(geoserverImage),
  logging: ecs.LogDriver.awsLogs({
    streamPrefix: 'geoserver',
    logGroup,
  }),
  healthCheck: {
    command: ['CMD-SHELL', 'curl -f http://localhost:8080/geoserver/web || exit 1'],
    interval: cdk.Duration.seconds(30),
    timeout: cdk.Duration.seconds(10),
    startPeriod: cdk.Duration.seconds(10),
    retries: 3,
  },
});

container.addPortMappings({
  containerPort: 8080,
});

container.addMountPoints({
  sourceVolume: 'geoserver-data',
  containerPath: '/opt/geoserver_data/',
  readOnly: false,
});

// EFSへのアクセス権限を付与
fileSystem.grantRootAccess(taskDefinition.taskRole.grantPrincipal);
```

**ポイント:**

- `ecs.ContainerImage.fromRegistry(geoserverImage)` で公開レジストリ（`docker.osgeo.org/geoserver:2.26.0`）から直接イメージを取得（ワークショップの「Image URI」に相当）
- ヘルスチェックの設定はワークショップの値をそのまま使用
- `containerPath: '/opt/geoserver_data/'` で GeoServer の標準データディレクトリにEFSをマウント（ワークショップの「Container Path」に相当）
- CloudWatch Logs のロググループを明示的に作成し、ログの保持期間を1ヶ月に設定

:::note info
ワークショップでは「Cloudwatch log groupが作成されていなければ手動で作成してください」という注意書きがありましたが、CDK ではロググループを明示的に定義するため、この問題は発生しません。
:::

### ターゲットグループを作成する

ワークショップでは EC2 コンソールからターゲットグループを作成し、ヘルスチェックパスやスティッキーセッションを設定しました。CDK では以下の通りです。

```typescript:lib/geoserver-stack.ts
// --- Target Group ---
const targetGroup = new elbv2.ApplicationTargetGroup(this, 'GeoServerTargetGroup', {
  vpc,
  port: 8080,
  protocol: elbv2.ApplicationProtocol.HTTP,
  targetType: elbv2.TargetType.IP,
  healthCheck: {
    path: '/geoserver/web',
    healthyHttpCodes: '200,302',
  },
  stickinessCookieDuration: cdk.Duration.hours(1),
});
```

**ポイント:**

- `targetType: elbv2.TargetType.IP` で Fargate タスクの IP アドレスを直接ターゲットに登録（ワークショップの「Choose Target Type: IP addresses」に相当）
- `/geoserver/web` に対するヘルスチェックで、200 と 302（リダイレクト）の両方を正常とみなす
- `stickinessCookieDuration` でスティッキーセッションを有効化。GeoServer はセッション状態を保持するため、ロードバランサー配下で動作させるにはスティッキーセッションが必要

### ロードバランサーを作成する

ワークショップでは ALB を作成し、リスナーにターゲットグループを紐付けました。

```typescript:lib/geoserver-stack.ts
// --- ALB ---
const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
  vpc,
  internetFacing: true,
  vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
  securityGroup: albSecurityGroup,
});

const listener = alb.addListener('HttpListener', {
  port: 80,
});

listener.addTargetGroups('GeoServerTarget', {
  targetGroups: [targetGroup],
});
```

**ポイント:**

- `internetFacing: true` でインターネット向けのALBを作成
- パブリックサブネットに配置し、先ほど作成した ALB 用セキュリティグループを関連付け
- ポート80のHTTPリスナーを追加し、GeoServerターゲットグループにルーティング

### 負荷分散されたGeoServerを作成する

ワークショップの最終ステップです。ECS サービスを作成し、ロードバランサーと接続し、オートスケーリングを設定します。

```typescript:lib/geoserver-stack.ts
// --- ECS Service ---
const service = new ecs.FargateService(this, 'GeoServerService', {
  cluster,
  taskDefinition,
  desiredCount: desiredTaskCount,
  assignPublicIp: true,
  vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
  securityGroups: [geoserverSecurityGroup],
  healthCheckGracePeriod: cdk.Duration.seconds(300),
});

service.attachToApplicationTargetGroup(targetGroup);

// EFSへの接続を許可
fileSystem.connections.allowDefaultPortFrom(service.connections);

// --- Auto Scaling ---
const scalableTarget = service.autoScaleTaskCount({
  minCapacity: minTaskCount,
  maxCapacity: maxTaskCount,
});

scalableTarget.scaleOnCpuUtilization('CpuScaling', {
  targetUtilizationPercent: cpuTargetUtilization,
  scaleInCooldown: cdk.Duration.seconds(300),
  scaleOutCooldown: cdk.Duration.seconds(300),
});

// --- CloudFormation Outputs ---
new cdk.CfnOutput(this, 'AlbDnsName', {
  value: alb.loadBalancerDnsName,
  description: 'ALB DNS Name for GeoServer access',
});

new cdk.CfnOutput(this, 'AuroraClusterEndpoint', {
  value: auroraCluster.clusterEndpoint.hostname,
  description: 'Aurora cluster endpoint',
});

new cdk.CfnOutput(this, 'AuroraSecretArn', {
  value: auroraCluster.secret?.secretArn ?? '',
  description: 'Aurora master credentials secret ARN',
});
```

**ポイント:**

- `desiredCount: 2` で初期タスク数を2に設定（ワークショップの「Desired tasks: 2」に相当）
- `assignPublicIp: true` + パブリックサブネット配置（ワークショップの構成に準拠）
- `healthCheckGracePeriod: 300秒` でGeoServerの起動時間を考慮
- `attachToApplicationTargetGroup` でサービスをターゲットグループに接続
- Auto Scaling はワークショップの値をそのまま使用（最小2、最大9、CPU 70%）
- `CfnOutput` でデプロイ後に必要な情報を出力

## デプロイ

```bash
# スタックの合成（テンプレートの生成確認）
npx cdk synth

# デプロイ
npx cdk deploy
```

デプロイには10〜15分程度かかります。完了すると以下のような出力が表示されます。

```
Outputs:
GeoServerStack.AlbDnsName = GeoSe-Alb-XXXXX.ap-northeast-1.elb.amazonaws.com
GeoServerStack.AuroraClusterEndpoint = geoserverstack-auroracluster-XXXXX.cluster-XXXXX.ap-northeast-1.rds.amazonaws.com
GeoServerStack.AuroraSecretArn = arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:AuroraClusterSecret-XXXXX
```

ブラウザで `http://<AlbDnsName>/geoserver/web` にアクセスし、GeoServer の Web UI が表示されればインフラの構築は成功です。

## デプロイ後の設定

CDKによるインフラ構築が完了したら、PostGISの設定とGeoServerの設定を行います。これらはデータベース操作やWeb UI操作が必要なため、CDKの範囲外のマニュアル作業です。

### PostGISのインストールとデータのロード

#### データベース接続情報の取得

CDKデプロイ後のCloudFormation Outputsから接続情報を取得します。

```bash
# Aurora エンドポイントの取得
AURORA_ENDPOINT=$(aws cloudformation describe-stacks --stack-name GeoServerStack \
  --query 'Stacks[0].Outputs[?OutputKey==`AuroraClusterEndpoint`].OutputValue' \
  --output text)

# Secrets Manager ARN の取得
SECRET_ARN=$(aws cloudformation describe-stacks --stack-name GeoServerStack \
  --query 'Stacks[0].Outputs[?OutputKey==`AuroraSecretArn`].OutputValue' \
  --output text)

# postgres ユーザーのパスワードを取得
aws secretsmanager get-secret-value --secret-id $SECRET_ARN \
  --query 'SecretString' --output text | jq -r '.password'
```

#### データベースへの接続

Aurora はプライベートサブネットに配置されているため、VPC内からアクセスする必要があります。AWS CloudShell の VPC 環境や、パブリックサブネットに配置した踏み台EC2インスタンス等から接続してください。

```bash
psql --host=$AURORA_ENDPOINT \
  --port=5432 \
  --username=postgres \
  --password \
  --dbname=geoserverdb
```

パスワードを求められたら、上記で取得した Secrets Manager のパスワードを入力します。

#### PostGIS用ロールとデータベースの作成

`postgres` ユーザーで接続後、PostGIS管理用のロールとデータベースを作成します。

```sql
-- PostGIS管理用ロールの作成
CREATE ROLE gis_admin LOGIN PASSWORD '<任意のパスワード>';

-- rds_superuser権限の付与（拡張機能のインストールに必要）
GRANT rds_superuser TO gis_admin;

-- PostGIS用データベースの作成
CREATE DATABASE lab_gis;

-- gis_adminに全権限を付与
GRANT ALL PRIVILEGES ON DATABASE lab_gis TO gis_admin;
```

#### PostGIS拡張機能の有効化

一度 `quit` でセッションを終了し、`gis_admin` ユーザーで `lab_gis` データベースに再接続します。

```bash
psql --host=$AURORA_ENDPOINT \
  --port=5432 \
  --username=gis_admin \
  --password \
  --dbname=lab_gis
```

PostGIS拡張機能をインストールします。

```sql
CREATE EXTENSION postgis;
CREATE EXTENSION postgis_raster;
CREATE EXTENSION fuzzystrmatch;
CREATE EXTENSION postgis_tiger_geocoder;
CREATE EXTENSION postgis_topology;
CREATE EXTENSION address_standardizer_data_us;
```

スキーマの所有権を `gis_admin` に変更します。

```sql
ALTER SCHEMA tiger OWNER TO gis_admin;
ALTER SCHEMA tiger_data OWNER TO gis_admin;
ALTER SCHEMA topology OWNER TO gis_admin;
```

PostGISオブジェクトの所有権も一括変更します。

```sql
CREATE FUNCTION exec(text) returns text language plpgsql volatile AS $f$ BEGIN EXECUTE $1; RETURN $1; END; $f$;

SELECT exec('ALTER TABLE ' || quote_ident(s.nspname) || '.' || quote_ident(s.relname) || ' OWNER TO gis_admin;')
FROM (
  SELECT nspname, relname
  FROM pg_class c JOIN pg_namespace n ON (c.relnamespace = n.oid)
  WHERE nspname in ('tiger','topology') AND relkind IN ('r','S','v') ORDER BY relkind = 'S') s;
```

#### インストールの確認

PostGISが正しくインストールされたか確認します。

```sql
-- tigerスキーマのテスト
SET search_path=public,tiger;
SELECT address, streetname, streettypeabbrev, zip
FROM normalize_address('1 Devonshire Place, Boston, MA 02109') AS na;

-- topologyスキーマのテスト
SELECT topology.createtopology('my_new_topo',26986,0.5);
```

#### サンプルデータのロード

`quit` でpsqlを終了し、PostGISチュートリアル用のサンプルデータをダウンロードしてデータベースにロードします。

```bash
# サンプルデータのダウンロードと展開
curl -o postgis-workshop-2020.zip \
  https://s3.amazonaws.com/s3.cleverelephant.ca/postgis-workshop-2020.zip
unzip postgis-workshop-2020.zip
cd postgis-workshop/data

# データベースへリストア
pg_restore --host=$AURORA_ENDPOINT \
  --port=5432 \
  --username=gis_admin \
  --password \
  --dbname=lab_gis nyc_data.backup
```

:::note info
リストア時に `role "postgres" does not exist` 関連の ALTER TABLE エラーが出力されますが、無視して問題ありません。
:::

### GeoServerの使用と設定

GeoServer の Web UI でワークスペースの作成、データストアの追加、レイヤーの公開を行います。

#### GeoServer Web UIへのアクセス

ブラウザで以下のURLにアクセスします。URLは大文字・小文字を区別するので注意してください。

```
http://<AlbDnsName>/geoserver/web
```

`AlbDnsName` はデプロイ時のCloudFormation Outputsに表示されています。コマンドで取得する場合は以下を実行します。

```bash
aws cloudformation describe-stacks --stack-name GeoServerStack \
  --query 'Stacks[0].Outputs[?OutputKey==`AlbDnsName`].OutputValue' \
  --output text
```

GeoServer のホーム画面が表示されたら、右上の **Sign in** から以下のデフォルト認証情報でログインします。

| 項目 | 値 |
|---|---|
| Username | `admin` |
| Password | `geoserver` |

:::note warn
これはGeoServerのデフォルト認証情報です。本番環境では必ず変更してください。
:::

ログイン後、左メニューの **Layer Preview** をクリックすると、GeoServer組み込みのデモレイヤーを確認できます。

#### ワークスペースの作成

ワークスペースはGeoServerでデータを整理するための論理的なコンテナです。

1. 左メニューの **Workspaces** をクリック
2. **Add new workspace** をクリック
3. 以下を入力して **Save** をクリック

| 項目 | 値 |
|---|---|
| Name | `HOLworkspace` |
| Namespace URI | `http://www.myholworkspace.com` |

#### EFS上のShapefileをデータストアとして追加

GeoServerコンテナにマウントされたEFS（`/opt/geoserver_data/`）上にあるビルトインのShapefileを使って、最初のレイヤーを公開します。

1. 左メニューの **Stores** をクリック
2. **Add new Store** をクリック
3. **Vector Data Sources** セクションの **Shapefile** を選択
4. 以下を入力

| 項目 | 値 |
|---|---|
| Workspace | `HOLworkspace` |
| Data Source Name | `HOLefsusstates` |
| Description | `US states from EFS` |

5. **Shapefile location** フィールドの横にある **browse** リンクをクリック
6. `data/` → `shapefiles/` → `states.shp` の順にリンクをクリックして選択
7. **Save** をクリック

#### Shapefileレイヤーの公開

ストア保存後、自動的に **New Layer** 画面に遷移します。

1. `states` の横にある **Publish** リンクをクリック
2. **Edit Layer** 画面で以下を入力

| 項目 | 値 |
|---|---|
| Name | `HOL EFS US States` |
| Title | `HOL EFS US States` |

3. 画面を下にスクロールし、**Bounding Boxes** セクションの **Compute from Native bounds** リンクをクリック（座標の範囲が自動計算される）
4. **Save** をクリック

**Layer Preview** 画面に移動し、`HOL EFS US States` の横にある **OpenLayers** リンクをクリックすると、米国の州境界マップが新しいタブで表示されます。これでEFS上のShapefileからレイヤーを公開できました。

#### PostGISデータストアの追加

次に、前のセクションでセットアップしたPostGISデータベースをデータストアとして追加します。

1. 左メニューの **Stores** をクリック
2. **Add new Store** をクリック
3. **Vector Data Sources** セクションの **PostGIS** を選択
4. 以下を入力

| 項目 | 値 |
|---|---|
| Workspace | `HOLworkspace` |
| Data Source Name | `NYC-postgis` |
| Description | `PostGIS workshop DB` |
| Host | Auroraエンドポイント（CloudFormation Outputsの `AuroraClusterEndpoint`） |
| Port | `5432` |
| Database | `lab_gis` |
| User | `gis_admin` |
| Password | PostGIS設定時に `gis_admin` に設定したパスワード |

5. **Save** をクリック

:::note info
Aurora PostgreSQLのエンドポイントは以下のコマンドで確認できます。

```bash
aws cloudformation describe-stacks --stack-name GeoServerStack \
  --query 'Stacks[0].Outputs[?OutputKey==`AuroraClusterEndpoint`].OutputValue' \
  --output text
```
:::

:::note warn
Aurora PostgreSQL 17以降を使用している場合は、SSL接続が必要です。PostGISストアの設定画面下部にある **SSL mode** ドロップダウンで **REQUIRE** を選択してください。本記事で使用しているPostgreSQL 15.10では不要です。
:::

#### PostGISレイヤーの公開

ストア保存後、**New Layer** 画面に遷移します。サンプルデータとしてロードしたニューヨーク市のデータセットが一覧で表示されます。

1. `nyc_census_blocks` の横にある **Publish** リンクをクリック
2. **Edit Layer** 画面で以下を入力

| 項目 | 値 |
|---|---|
| Name | `HOL_nyc_census_blocks` |
| Title | `HOL_nyc_census_blocks` |

3. 画面を下にスクロールし、**Bounding Boxes** セクションの **Compute from Native bounds** リンクをクリック
4. **Save** をクリック

#### レイヤーのプレビュー

公開した全レイヤーが正しく表示されるか確認します。

1. 左メニューの **Layer Preview** をクリック
2. 公開したレイヤーの横にある **OpenLayers** リンクをクリック

| レイヤー名 | データソース | 表示内容 |
|---|---|---|
| `HOL EFS US States` | EFS上のShapefile | 米国の州境界 |
| `HOL_nyc_census_blocks` | PostGISデータベース | ニューヨーク市の国勢調査ブロック |

それぞれの地図が表示されれば、EFS共有ファイルシステムとPostGISデータベースの両方からGeoServerでデータを配信できていることが確認できます。

:::note info
ここで設定したワークスペース、ストア、レイヤーの情報はEFS上の `/opt/geoserver_data/` に保存されます。EFSを共有ファイルシステムとして使用しているため、ECSサービスがスケールアウトした場合も、全タスクで同じ設定が共有されます。
:::

## クリーンアップ

```bash
npx cdk destroy
```

`removalPolicy: DESTROY` を設定しているため、全リソースが自動的に削除されます。

## まとめ

ワークショップでは、VPC、セキュリティグループ、EFS、Aurora、ECS クラスター、タスク定義、サービス、ロードバランサー、ターゲットグループ、オートスケーリングを **すべて手動で作成** しました。各ステップでIDをメモして次の手順に渡すという作業が煩雑でした。

CDK を使うことで:

- **約240行のTypeScriptコード**で同等の構成を定義
- **`cdk deploy` 一発**で全リソースをデプロイ
- リソース間の参照が**変数参照**で完結（IDのコピペ不要）
- 設定値を**`cdk.json` に集約**して変更が容易
- Secrets Manager による**パスワード自動管理**（ワークショップでは手動入力）
- **`cdk destroy`** で全リソースを確実に削除

ぜひCDKでの構築を試してみてください。

## 参考

- [FOSS4G Auckland 2025 Workshop](https://catalog.us-east-1.prod.workshops.aws/workshops/6c88d70d-b69d-435f-9990-3a651cdf5311/en-US)
- [GeoServer Docker Image](https://docs.geoserver.org/latest/en/user/installation/docker.html)
- [AWS CDK v2 Documentation](https://docs.aws.amazon.com/cdk/v2/guide/home.html)
- [GeoServer Clustering Considerations](https://geoserver.geosolutionsgroup.com/edu/en/clustering/clustering/passive/passive.html)
