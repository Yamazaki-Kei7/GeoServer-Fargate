# Technology Stack

## Architecture

単一 CDK スタックによるマルチティアアーキテクチャ。VPC (3 AZ) → ALB → ECS Fargate (GeoServer) → Aurora Serverless v2 (PostGIS) / EFS の構成。全リソースを `GeoServerStack` に集約。

## Core Technologies

- **Language**: TypeScript (ES2022 target, strict mode)
- **IaC Framework**: AWS CDK v2 (2.178.0)
- **Runtime**: Node.js (ts-node で直接実行)
- **Constructs**: constructs ^10.0.0

## Key Libraries

- `aws-cdk-lib`: CDK v2 本体 (EC2, ECS, RDS, EFS, ELB v2, CloudWatch Logs モジュールを主に使用)
- `constructs`: CDK Construct の基盤ライブラリ

## Development Standards

### Type Safety

- TypeScript strict mode 有効 (`noImplicitAny`, `strictNullChecks`, `alwaysStrict`)
- `any` / `unknown` 型の使用禁止
- TypeScript `class` は必要最小限 (CDK Stack の定義以外は避ける)

### Code Quality

- ハードコーディング禁止: 設定値は CDK Context (`cdk.json`) で外部化
- 各 AWS リソースは L2 Construct を優先使用

### Testing

- Jest + ts-jest でユニットテスト
- `aws-cdk-lib/assertions` の `Template` + `Match` でスタック合成結果を検証
- テストファイルは `test/` ディレクトリに配置
- テストパターン: `createTemplate()` ヘルパーで Context 付き Template を共有、`describe` で要件ごとにグループ化
- スナップショットテスト (`toMatchSnapshot()`) でテンプレート全体の回帰検出

## Development Environment

### Required Tools

- Node.js
- AWS CDK CLI (`npx cdk`)
- AWS CLI (デプロイ時)

### Common Commands

```bash
# Build: npx tsc
# Test: npx jest
# Deploy: npx cdk deploy
# Destroy: npx cdk destroy
# Synth: npx cdk synth
```

## Key Technical Decisions

- **単一スタック構成**: ワークショップの忠実な再現のため、全リソースを 1 スタックに集約
- **CDK Context でパラメータ管理**: `cdk.json` の `context` に DB名、イメージタグ、タスクスペック等を定義
- **NAT Gateway 1 台**: コスト最適化のためシングル NAT 構成 (ワークショップ準拠)
- **HTTP のみ**: TLS/HTTPS は対応しない (ワークショップ仕様)

---
_Document standards and patterns, not every dependency_
