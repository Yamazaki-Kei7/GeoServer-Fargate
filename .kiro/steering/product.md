# Product Overview

GeoServer + PostGIS on AWS の IaC プロジェクト。FOSS4G Auckland 2025 ワークショップ「Running and Auto Scaling Geoserver and PostgreSQL/PostGIS without managing servers in the AWS cloud」の手動構築内容を、AWS CDK (TypeScript) で再現する。

## Core Capabilities

- **GeoServer ホスティング**: ECS Fargate 上で GeoServer コンテナを実行し、ALB 経由でアクセス可能にする
- **PostGIS データソース**: Aurora Serverless v2 (PostgreSQL + PostGIS) をバックエンドデータベースとして接続
- **共有ストレージ**: Amazon EFS で GeoServer のデータディレクトリを複数タスク間で共有
- **オートスケーリング**: CPU 使用率に基づく ECS タスクの自動スケーリング
- **ワンコマンドデプロイ**: `cdk deploy` で全リソースを一括構築、`cdk destroy` で全削除

## Target Use Cases

- GeoServer + PostGIS 環境のサーバーレスデプロイメント
- ワークショップの再現・学習目的
- 地理空間データ配信基盤のプロトタイピング

## Value Proposition

AWS マネジメントコンソールでの手動構築を IaC 化することで、再現性・バージョン管理・環境の再作成を容易にする。CDK Context による設定外部化で、パラメータ調整も柔軟に対応。

---
_Focus on patterns and purpose, not exhaustive feature lists_
