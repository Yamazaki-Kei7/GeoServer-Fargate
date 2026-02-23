import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { GeoServerStack } from '../lib/geoserver-stack';

function createTemplate(): Template {
  const app = new cdk.App({
    context: {
      databaseName: 'geoserverdb',
      geoserverImage: 'docker.osgeo.org/geoserver:2.26.0',
      auroraMaxCapacity: 2,
      auroraMinCapacity: 0,
      ecsTaskCpu: 1024,
      ecsTaskMemory: 2048,
      desiredTaskCount: 2,
      maxTaskCount: 9,
      minTaskCount: 2,
      cpuTargetUtilization: 70,
    },
  });
  const stack = new GeoServerStack(app, 'TestStack');
  return Template.fromStack(stack);
}

describe('GeoServerStack', () => {
  let template: Template;

  beforeAll(() => {
    template = createTemplate();
  });

  // --- Requirement 1: VPC ---
  describe('VPC (Requirement 1)', () => {
    test('VPCが作成される', () => {
      template.resourceCountIs('AWS::EC2::VPC', 1);
    });

    test('パブリック・プライベートサブネットが作成される（テスト環境ではデフォルト2 AZ）', () => {
      // テスト環境では maxAzs:3 を指定してもデフォルトで2 AZのみ利用可能
      // 2 public + 2 private = 4 subnets（実環境では3 AZ = 6 subnets）
      template.resourceCountIs('AWS::EC2::Subnet', 4);
    });

    test('NATゲートウェイが1つ作成される', () => {
      template.resourceCountIs('AWS::EC2::NatGateway', 1);
    });

    test('VPCエンドポイントが作成されない', () => {
      template.resourceCountIs('AWS::EC2::VPCEndpoint', 0);
    });
  });

  // --- Requirement 2: Security Groups ---
  describe('Security Groups (Requirement 2)', () => {
    test('4つのセキュリティグループが作成される', () => {
      template.resourceCountIs('AWS::EC2::SecurityGroup', 4);
    });

    test('ALB用SGがHTTP 80をインターネットから許可する', () => {
      template.hasResourceProperties('AWS::EC2::SecurityGroup', {
        GroupDescription: 'Security group for ALB',
        SecurityGroupIngress: Match.arrayWith([
          Match.objectLike({
            IpProtocol: 'tcp',
            FromPort: 80,
            ToPort: 80,
            CidrIp: '0.0.0.0/0',
          }),
        ]),
      });
    });

    test('GeoServer用SGがALB SGからTCP 8080を許可する', () => {
      template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
        IpProtocol: 'tcp',
        FromPort: 8080,
        ToPort: 8080,
        Description: 'Allow TCP 8080 from ALB',
      });
    });

    test('EFS用SGがGeoServer SGからNFS 2049を許可する', () => {
      template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
        IpProtocol: 'tcp',
        FromPort: 2049,
        ToPort: 2049,
        Description: 'Allow NFS from GeoServer',
      });
    });

    test('Aurora用SGがGeoServer SGからPostgreSQL 5432を許可する', () => {
      template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
        IpProtocol: 'tcp',
        FromPort: 5432,
        ToPort: 5432,
        Description: 'Allow PostgreSQL from GeoServer',
      });
    });
  });

  // --- Requirement 3: EFS ---
  describe('EFS (Requirement 3)', () => {
    test('EFSファイルシステムが暗号化有効で作成される', () => {
      template.hasResourceProperties('AWS::EFS::FileSystem', {
        Encrypted: true,
        PerformanceMode: 'generalPurpose',
        ThroughputMode: 'bursting',
      });
    });

    test('EFSマウントターゲットがプライベートサブネットに作成される（テスト環境では2 AZ）', () => {
      // テスト環境では2 AZ = 2マウントターゲット（実環境では3 AZ = 3）
      template.resourceCountIs('AWS::EFS::MountTarget', 2);
    });
  });

  // --- Requirement 4: Aurora Serverless v2 ---
  describe('Aurora Serverless v2 (Requirement 4)', () => {
    test('Auroraクラスターがサーバーレス構成で作成される', () => {
      template.hasResourceProperties('AWS::RDS::DBCluster', {
        Engine: 'aurora-postgresql',
        DatabaseName: 'geoserverdb',
        ServerlessV2ScalingConfiguration: {
          MinCapacity: 0,
          MaxCapacity: 2,
        },
      });
    });

    test('Aurora Standardストレージが使用され、マスターパスワードがSecrets Manager経由で管理される', () => {
      template.hasResourceProperties('AWS::RDS::DBCluster', {
        StorageType: 'aurora',
        MasterUsername: 'postgres',
        MasterUserPassword: Match.objectLike({
          'Fn::Join': Match.anyValue(),
        }),
      });
    });

    test('WriterとReaderの2つのDBインスタンスが作成される', () => {
      template.resourceCountIs('AWS::RDS::DBInstance', 2);
    });

    test('DBインスタンスがdb.serverless instanceクラスを使用する', () => {
      template.hasResourceProperties('AWS::RDS::DBInstance', {
        DBInstanceClass: 'db.serverless',
      });
    });
  });

  // --- Requirement 5: ECS Cluster & Task Definition ---
  describe('ECS Cluster & Task Definition (Requirement 5)', () => {
    test('ECSクラスターが作成される', () => {
      template.resourceCountIs('AWS::ECS::Cluster', 1);
    });

    test('Fargateタスク定義がCPU 1024、メモリ 2048で作成される', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        Cpu: '1024',
        Memory: '2048',
        RequiresCompatibilities: ['FARGATE'],
      });
    });

    test('コンテナポート8080が設定される', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            PortMappings: Match.arrayWith([
              Match.objectLike({
                ContainerPort: 8080,
              }),
            ]),
          }),
        ]),
      });
    });

    test('コンテナヘルスチェックが設定される', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            HealthCheck: Match.objectLike({
              Command: ['CMD-SHELL', 'curl -f http://localhost:8080/geoserver/web || exit 1'],
              Interval: 30,
              Timeout: 10,
              StartPeriod: 10,
              Retries: 3,
            }),
          }),
        ]),
      });
    });

    test('EFSボリュームがタスク定義に含まれる（IAM認証・転送暗号化有効）', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        Volumes: Match.arrayWith([
          Match.objectLike({
            Name: 'geoserver-data',
            EFSVolumeConfiguration: Match.objectLike({
              FilesystemId: Match.anyValue(),
              TransitEncryption: 'ENABLED',
              AuthorizationConfig: Match.objectLike({
                IAM: 'ENABLED',
              }),
            }),
          }),
        ]),
      });
    });

    test('コンテナにEFSマウントポイント /opt/geoserver_data/ が設定される', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            MountPoints: Match.arrayWith([
              Match.objectLike({
                ContainerPath: '/opt/geoserver_data/',
                SourceVolume: 'geoserver-data',
                ReadOnly: false,
              }),
            ]),
          }),
        ]),
      });
    });
  });

  // --- Requirement 5.6 & 9.1: CloudWatch Logs ---
  describe('CloudWatch Logs (Requirement 5.6, 9.1)', () => {
    test('ロググループ /ecs/geoserver が作成される', () => {
      template.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: '/ecs/geoserver',
      });
    });

    test('コンテナのログドライバーがawslogsに設定される', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            LogConfiguration: Match.objectLike({
              LogDriver: 'awslogs',
              Options: Match.objectLike({
                'awslogs-stream-prefix': 'geoserver',
              }),
            }),
          }),
        ]),
      });
    });
  });

  // --- Requirement 6: ALB ---
  describe('ALB (Requirement 6)', () => {
    test('ALBがインターネット向けで作成される', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
        Scheme: 'internet-facing',
        Type: 'application',
      });
    });

    test('HTTP 80リスナーが作成される', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
        Port: 80,
        Protocol: 'HTTP',
      });
    });

    test('ターゲットグループがHTTP 8080で作成される', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        Port: 8080,
        Protocol: 'HTTP',
        TargetType: 'ip',
      });
    });

    test('ターゲットグループのヘルスチェックが /geoserver/web に設定される', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        HealthCheckPath: '/geoserver/web',
        Matcher: { HttpCode: '200,302' },
      });
    });

    test('スティッキーセッションが有効である', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        TargetGroupAttributes: Match.arrayWith([
          Match.objectLike({
            Key: 'stickiness.enabled',
            Value: 'true',
          }),
        ]),
      });
    });
  });

  // --- Requirement 7: ECS Service & Auto Scaling ---
  describe('ECS Service & Auto Scaling (Requirement 7)', () => {
    test('ECSサービスが希望タスク数2で作成される', () => {
      template.hasResourceProperties('AWS::ECS::Service', {
        DesiredCount: 2,
        LaunchType: 'FARGATE',
      });
    });

    test('ECSサービスがパブリックIPを割り当てる', () => {
      template.hasResourceProperties('AWS::ECS::Service', {
        NetworkConfiguration: Match.objectLike({
          AwsvpcConfiguration: Match.objectLike({
            AssignPublicIp: 'ENABLED',
          }),
        }),
      });
    });

    test('ヘルスチェック猶予期間が300秒に設定される', () => {
      template.hasResourceProperties('AWS::ECS::Service', {
        HealthCheckGracePeriodSeconds: 300,
      });
    });

    test('オートスケーリングターゲットが最小2、最大9で設定される', () => {
      template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
        MinCapacity: 2,
        MaxCapacity: 9,
      });
    });

    test('CPU使用率70%のターゲット追跡スケーリングポリシーが設定される', () => {
      template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalingPolicy', {
        TargetTrackingScalingPolicyConfiguration: Match.objectLike({
          TargetValue: 70,
          PredefinedMetricSpecification: Match.objectLike({
            PredefinedMetricType: 'ECSServiceAverageCPUUtilization',
          }),
          ScaleInCooldown: 300,
          ScaleOutCooldown: 300,
        }),
      });
    });
  });

  // --- Requirement 8.5: CloudFormation Outputs ---
  describe('CloudFormation Outputs (Requirement 8.5)', () => {
    test('ALB DNS名がOutputsに含まれる', () => {
      template.hasOutput('AlbDnsName', {
        Description: 'ALB DNS Name for GeoServer access',
      });
    });

    test('Auroraクラスターエンドポイントが出力される', () => {
      template.hasOutput('AuroraClusterEndpoint', {
        Description: 'Aurora cluster endpoint',
      });
    });

    test('AuroraシークレットARNが出力される', () => {
      template.hasOutput('AuroraSecretArn', {
        Description: 'Aurora master credentials secret ARN',
      });
    });
  });

  // --- Snapshot Test (Task 10.2) ---
  describe('Snapshot Test', () => {
    test('合成されたテンプレートがスナップショットと一致する', () => {
      const app = new cdk.App({
        context: {
          databaseName: 'geoserverdb',
          geoserverImage: 'docker.osgeo.org/geoserver:2.26.0',
          auroraMaxCapacity: 2,
          auroraMinCapacity: 0,
          ecsTaskCpu: 1024,
          ecsTaskMemory: 2048,
          desiredTaskCount: 2,
          maxTaskCount: 9,
          minTaskCount: 2,
          cpuTargetUtilization: 70,
        },
      });
      const stack = new GeoServerStack(app, 'SnapshotTestStack');
      const snapshotTemplate = Template.fromStack(stack);
      expect(snapshotTemplate.toJSON()).toMatchSnapshot();
    });
  });
});
