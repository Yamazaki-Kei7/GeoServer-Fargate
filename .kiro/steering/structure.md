# Project Structure

## Organization Philosophy

標準的な AWS CDK TypeScript プロジェクト構成。CDK CLI (`cdk init`) が生成する規約に準拠し、シンプルなフラット構造を維持。単一スタックプロジェクトのため、深いディレクトリ階層は不要。

## Directory Patterns

### エントリポイント (`bin/`)
**Location**: `bin/`
**Purpose**: CDK App のブートストラップ。`cdk.App` の生成とスタックのインスタンス化
**Example**: `bin/app.ts` - App 生成 → `GeoServerStack` をインスタンス化

### スタック定義 (`lib/`)
**Location**: `lib/`
**Purpose**: CDK Stack および Construct の定義。AWS リソースの宣言
**Example**: `lib/geoserver-stack.ts` - 全 AWS リソースを定義するメインスタック

### テスト (`test/`)
**Location**: `test/`
**Purpose**: Jest ユニットテスト。`Template.fromStack()` によるスタック合成結果の検証
**Example**: `test/geoserver-stack.test.ts` - スタックの合成テスト

### 仕様 (`.kiro/specs/`)
**Location**: `.kiro/specs/{feature-name}/`
**Purpose**: 機能の要件・設計・タスク定義ドキュメント

### Steering (`.kiro/steering/`)
**Location**: `.kiro/steering/`
**Purpose**: プロジェクト知識のメモリ。AI エージェントへのコンテキスト提供

## Naming Conventions

- **Stack ファイル**: kebab-case (`geoserver-stack.ts`)
- **Stack クラス**: PascalCase (`GeoServerStack`)
- **テストファイル**: `{stack-name}.test.ts` パターン
- **CDK Context キー**: camelCase (`databaseName`, `ecsTaskCpu`)

## Import Organization

```typescript
// AWS CDK ライブラリ (aws-cdk-lib) - サービスモジュールをアルファベット順
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
// Constructs
import { Construct } from 'constructs';
// テストでは assertions モジュールを名前付きインポート
import { Match, Template } from 'aws-cdk-lib/assertions';
```

**パターン**: 名前空間インポート (`import * as xxx`) を CDK サービスモジュールに使用し、アルファベット順に並べる。`constructs` は名前付きインポート。

## Code Organization Principles

- **単一スタック**: `GeoServerStack` に全リソースを集約 (サブ Construct への分割はスタックが大きくなった場合に検討)
- **Context 駆動**: 可変パラメータは `cdk.json` の `context` で管理し、`this.node.tryGetContext()` で取得。フォールバック値は `??` で提供
- **L2 Construct 優先**: CloudFormation の低レベルリソース (CfnXxx) より CDK の L2 Construct を使用
- **要件ベースのコメント**: スタック内のリソース定義は `// --- Requirement N: 名前 ---` コメントで要件に対応付け
- **テストの構造**: `describe` ブロックで要件ごとにグループ化し、各テストは 1 つの受け入れ基準を検証

---
_Document patterns, not file trees. New files following patterns shouldn't require updates_
