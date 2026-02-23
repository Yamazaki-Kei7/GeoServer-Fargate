# GeoServer on AWS Fargate with PostGIS (CDK)

FOSS4G Auckland 2025 ワークショップ「[Running and Auto Scaling Geoserver and PostgreSQL/PostGIS without managing servers in the AWS cloud](https://catalog.us-east-1.prod.workshops.aws/workshops/6c88d70d-b69d-435f-9990-3a651cdf5311/en-US)」の構成を AWS CDK (TypeScript) で再現するプロジェクトです。

## Architecture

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

### AWS Resources

| Resource | Description |
|---|---|
| VPC | 3 AZ, Public/Private Subnets, NAT Gateway x1 |
| Security Groups | ALB / GeoServer / EFS / Aurora (最小権限) |
| EFS | 暗号化有効, GeoServer データディレクトリの共有ストレージ |
| Aurora Serverless v2 | PostgreSQL 15.10, Writer + Reader, Secrets Manager 管理 |
| ECS Fargate | GeoServer コンテナ, EFS マウント, CloudWatch Logs |
| ALB | HTTP リスナー, スティッキーセッション, ヘルスチェック (`/geoserver/web`) |
| Auto Scaling | CPU 使用率ベースのターゲット追跡スケーリング |

## Prerequisites

- Node.js
- AWS CLI (認証情報設定済み)
- AWS CDK CLI (`npm install -g aws-cdk` or `npx cdk`)

## Getting Started

```bash
# 依存関係のインストール
npm install

# スタックの合成 (CloudFormation テンプレート生成)
npx cdk synth

# デプロイ
npx cdk deploy

# 削除
npx cdk destroy
```

デプロイ後、出力される `AlbDnsName` で GeoServer にアクセスできます:

```
http://<AlbDnsName>/geoserver/web
```

## Configuration

設定パラメータは `cdk.json` の `context` で管理しています。デプロイ時に `-c` オプションで上書きも可能です。

| Key | Default | Description |
|---|---|---|
| `databaseName` | `geoserverdb` | Aurora データベース名 |
| `geoserverImage` | `docker.osgeo.org/geoserver:2.26.0` | GeoServer Docker イメージ |
| `auroraMinCapacity` | `0` | Aurora Serverless v2 最小 ACU |
| `auroraMaxCapacity` | `2` | Aurora Serverless v2 最大 ACU |
| `ecsTaskCpu` | `1024` | Fargate タスク CPU (millicores) |
| `ecsTaskMemory` | `2048` | Fargate タスクメモリ (MiB) |
| `desiredTaskCount` | `2` | ECS サービス希望タスク数 |
| `minTaskCount` | `2` | Auto Scaling 最小タスク数 |
| `maxTaskCount` | `9` | Auto Scaling 最大タスク数 |
| `cpuTargetUtilization` | `70` | CPU 使用率スケーリング閾値 (%) |

例: GeoServer イメージを変更してデプロイ

```bash
npx cdk deploy -c geoserverImage=docker.osgeo.org/geoserver:2.27.0
```

## Development

```bash
# ビルド
npx tsc

# テスト
npx jest

# ウォッチモード (ファイル変更時に自動合成)
npx cdk watch
```

## Project Structure

```
bin/
  app.ts                  # CDK App エントリポイント
lib/
  geoserver-stack.ts      # メインスタック (全 AWS リソース定義)
test/
  geoserver-stack.test.ts # ユニットテスト + スナップショットテスト
cdk.json                  # CDK 設定 & Context パラメータ
```

## Tech Stack

- **IaC**: AWS CDK v2 (TypeScript)
- **Runtime**: Node.js + ts-node
- **Testing**: Jest + aws-cdk-lib/assertions

## Notes

- HTTPS/TLS は対応していません (ワークショップ仕様に準拠)
- PostGIS 拡張の有効化 (DB 内での `CREATE EXTENSION postgis`) は手動で実行してください
- GeoServer の初期設定・データロードは範囲外です
- `removalPolicy: DESTROY` を設定しているため、`cdk destroy` で全リソースが削除されます

## Reference

- [FOSS4G Auckland 2025 Workshop](https://catalog.us-east-1.prod.workshops.aws/workshops/6c88d70d-b69d-435f-9990-3a651cdf5311/en-US)
- [GeoServer Docker Image](https://github.com/geoserver/docker)
- [AWS CDK v2 Documentation](https://docs.aws.amazon.com/cdk/v2/guide/home.html)
