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

    // --- VPC (Requirement 1) ---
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

    // --- Security Groups (Requirement 2) ---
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

    // --- EFS (Requirement 3) ---
    const fileSystem = new efs.FileSystem(this, 'GeoServerEfs', {
      vpc,
      securityGroup: efsSecurityGroup,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
      throughputMode: efs.ThroughputMode.BURSTING,
      encrypted: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // --- Aurora Serverless v2 (Requirement 4) ---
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

    // --- ALB (Requirement 6) ---
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: albSecurityGroup,
    });

    const listener = alb.addListener('HttpListener', {
      port: 80,
    });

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

    listener.addTargetGroups('GeoServerTarget', {
      targetGroups: [targetGroup],
    });

    // --- ECS Cluster & Task Definition (Requirement 5) ---
    const cluster = new ecs.Cluster(this, 'EcsCluster', {
      vpc,
    });

    const logGroup = new logs.LogGroup(this, 'GeoServerLogGroup', {
      logGroupName: '/ecs/geoserver',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      retention: logs.RetentionDays.ONE_MONTH,
    });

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

    // Grant EFS root access to the task role
    fileSystem.grantRootAccess(taskDefinition.taskRole.grantPrincipal);

    // --- ECS Service (Requirement 7) ---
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

    // Allow EFS connections from the service
    fileSystem.connections.allowDefaultPortFrom(service.connections);

    // --- Auto Scaling (Requirement 7.5-7.7) ---
    const scalableTarget = service.autoScaleTaskCount({
      minCapacity: minTaskCount,
      maxCapacity: maxTaskCount,
    });

    scalableTarget.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: cpuTargetUtilization,
      scaleInCooldown: cdk.Duration.seconds(300),
      scaleOutCooldown: cdk.Duration.seconds(300),
    });

    // --- CloudFormation Outputs (Requirement 8.5) ---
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
  }
}
