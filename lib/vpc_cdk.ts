import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';

export interface VpcCdkStackProps extends cdk.StackProps {
  /** Exact public IPv4 /32 allowed to SSH to the jump host. */
  readonly sshCidr: string;
}

export class VpcCdkStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: VpcCdkStackProps) {
    super(scope, id, props);

    const pageKey = 'index.html';
    const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>CDK VPC Lab</title><style>body{font-family:system-ui;margin:12vh auto;max-width:42rem;padding:0 1rem}h1{color:#235789}</style></head>
<body><h1>Hello from private Nginx!</h1><p>Internet → ALB → private Auto Scaling EC2.</p>
<p>This HTML came from a private S3 bucket when the instance started.</p></body>
</html>`;

    const vpc = new ec2.Vpc(this, 'LabVpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.42.0.0/16'),
      maxAzs: 2,
      natGateways: 1, // One NAT keeps lab cost lower; both private AZs depend on it.
      subnetConfiguration: [
        { name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'App', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
      ],
    });
    // CDK creates the IGW, NAT, subnet route tables and default NACL with the VPC.
    // Private subnets use NAT for dnf; S3 traffic uses this gateway endpoint route.
    const s3Endpoint = vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
    });

    const albSg = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc, allowAllOutbound: false, description: 'Public HTTP in; Nginx HTTP out',
    });
    const appSg = new ec2.SecurityGroup(this, 'AppSecurityGroup', {
      vpc, description: 'HTTP only from ALB; SSH only from jump host',
    });
    const jumpSg = new ec2.SecurityGroup(this, 'JumpSecurityGroup', {
      vpc, allowAllOutbound: false, description: 'SSH from one public IPv4 address',
    });
    albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'Visitors to ALB');
    albSg.addEgressRule(appSg, ec2.Port.tcp(80), 'Forward HTTP to private Nginx');
    appSg.addIngressRule(albSg, ec2.Port.tcp(80), 'Only ALB can reach Nginx');
    jumpSg.addIngressRule(ec2.Peer.ipv4(props.sshCidr), ec2.Port.tcp(22), 'Your IP only');
    jumpSg.addEgressRule(appSg, ec2.Port.tcp(22), 'SSH to private instances');
    appSg.addIngressRule(jumpSg, ec2.Port.tcp(22), 'SSH via jump host');
    // App instances retain default outbound so dnf and the AWS CLI work via NAT/S3 endpoint.
    // Security groups are stateful: response packets need no separate ingress/egress rules.

    // This stack creates the SSH key pair too. CloudFormation stores its private half
    // in SSM Parameter Store at /ec2/keypair/<keyPairId>; it is never a CDK output.
    const keyPair = new ec2.KeyPair(this, 'LabKeyPair', {
      type: ec2.KeyPairType.ED25519,
      format: ec2.KeyPairFormat.PEM,
    });
    const jumpRole = new iam.Role(this, 'JumpRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Jump host has no permissions to read the private page bucket',
    });
    const jump = new ec2.Instance(this, 'JumpHost', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      associatePublicIpAddress: true,
      instanceType: new ec2.InstanceType('t3.micro'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: jumpSg,
      keyPair,
      role: jumpRole,
      requireImdsv2: true,
    });

    const pageBucket = new s3.Bucket(this, 'PageBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Dedicated lab data: destroy removes the bucket AND its page at teardown.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const pageDeployment = new s3deploy.BucketDeployment(this, 'PageDeployment', {
      sources: [s3deploy.Source.data(pageKey, page)],
      destinationBucket: pageBucket,
      contentType: 'text/html; charset=utf-8',
      prune: false,
    });

    const appRole = new iam.Role(this, 'AppInstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Allows Nginx EC2 instances to read only the HTML object',
    });
    appRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [pageBucket.arnForObjects(pageKey)],
    }));

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      'dnf install -y nginx',
      // Instance-profile credentials are supplied automatically by EC2; no keys in user data.
      `aws s3 cp s3://${pageBucket.bucketName}/${pageKey} /usr/share/nginx/html/index.html --region ${cdk.Stack.of(this).region}`,
      'systemctl enable --now nginx',
    );
    const launchTemplate = new ec2.LaunchTemplate(this, 'AppLaunchTemplate', {
      instanceType: new ec2.InstanceType('t3.micro'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: appSg,
      keyPair,
      role: appRole,
      userData,
      associatePublicIpAddress: false,
      requireImdsv2: true,
    });
    const asg = new autoscaling.AutoScalingGroup(this, 'AppAsg', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      launchTemplate,
      minCapacity: 2,
      maxCapacity: 4,
      healthChecks: autoscaling.HealthChecks.withAdditionalChecks({
        additionalTypes: [autoscaling.AdditionalHealthCheckType.ELB],
        gracePeriod: cdk.Duration.minutes(5),
      }),
    });
    // Creation ordering matters: instances must not try to download index.html before upload.
    asg.node.addDependency(pageDeployment);
    asg.node.addDependency(s3Endpoint);
    asg.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: 60,
      estimatedInstanceWarmup: cdk.Duration.minutes(3),
    });

    const alb = new elbv2.ApplicationLoadBalancer(this, 'PublicAlb', {
      vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: albSg,
    });
    const listener = alb.addListener('HttpListener', { port: 80, open: false });
    const targets = listener.addTargets('NginxTargets', {
      port: 80,
      targets: [asg], // CDK wires new ASG instances into the target group.
      healthCheck: { path: '/', healthyHttpCodes: '200' },
    });

    const output = (name: string, value: string, description: string) => {
      new cdk.CfnOutput(this, name, { value, description });
    };
    output('ApplicationUrl', `http://${alb.loadBalancerDnsName}/`, 'Open this URL in your browser');
    output('AlbDnsName', alb.loadBalancerDnsName, 'Internet-facing ALB DNS');
    output('AlbArn', alb.loadBalancerArn, 'Application load balancer ARN');
    output('TargetGroupArn', targets.targetGroupArn, 'ASG target group ARN');
    output('AsgName', asg.autoScalingGroupName, 'Lookup runtime instance IDs and private IPs');
    output('LaunchTemplateId', launchTemplate.launchTemplateId!, 'EC2 launch template created in this stack');
    output('VpcId', vpc.vpcId, 'VPC ID');
    output('DefaultNaclId', vpc.vpcDefaultNetworkAcl, 'Default allow-all NACL on all four subnets');
    output('InternetGatewayId', vpc.internetGatewayId!, 'Public subnet default route');
    const nat = vpc.node.findAll().find(resource => resource instanceof ec2.CfnNatGateway) as ec2.CfnNatGateway;
    output('NatGatewayId', nat.ref, 'Private subnet default route for package downloads');
    output('PublicSubnetIds', cdk.Fn.join(',', vpc.publicSubnets.map(s => s.subnetId)), 'ALB, NAT and jump host');
    output('PrivateSubnetIds', cdk.Fn.join(',', vpc.privateSubnets.map(s => s.subnetId)), 'Private ASG instances');
    output('PublicRouteTableIds', cdk.Fn.join(',', vpc.publicSubnets.map(s => s.routeTable.routeTableId)), 'Public subnet routing');
    output('PrivateRouteTableIds', cdk.Fn.join(',', vpc.privateSubnets.map(s => s.routeTable.routeTableId)), 'Private subnet routing');
    output('S3EndpointId', s3Endpoint.vpcEndpointId, 'S3 route in private subnet route tables');
    output('JumpHostId', jump.instanceId, 'Public SSH jump host');
    output('JumpHostPublicIp', jump.instancePublicIp, 'Public SSH address');
    output('KeyPairName', keyPair.keyPairName, 'EC2 SSH key pair name');
    output('KeyPairSsmParameter', `/ec2/keypair/${keyPair.keyPairId}`, 'Retrieve with SSM and --with-decryption');
    output('PageBucketName', pageBucket.bucketName, 'Private S3 content bucket');
    output('PageObjectKey', pageKey, 'HTML object downloaded at instance launch');
    output('AppRoleArn', appRole.roleArn, 'Least privilege instance role');
    output('JumpRoleArn', jumpRole.roleArn, 'Jump host role without S3 access');
    output('AlbSecurityGroupId', albSg.securityGroupId, 'Inbound HTTP from internet');
    output('AppSecurityGroupId', appSg.securityGroupId, 'Inbound HTTP from ALB and SSH from jump');
    output('JumpSecurityGroupId', jumpSg.securityGroupId, 'Inbound SSH from sshCidr');
    output('SshAllowedCidr', props.sshCidr, 'Your IPv4 /32 allowed to SSH');
  }
}
