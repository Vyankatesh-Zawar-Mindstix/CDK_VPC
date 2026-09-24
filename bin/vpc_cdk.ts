#!/usr/bin/env node
import { isIP } from 'node:net';
import * as cdk from 'aws-cdk-lib';
import { VpcCdkStack } from '../lib/VPC_CDK';

const app = new cdk.App();

// Supply your current public IPv4 address as an exact /32. Never open SSH to 0.0.0.0/0.
const sshCidr = app.node.tryGetContext('sshCidr');
if (typeof sshCidr !== 'string') {
  throw new Error('Pass -c sshCidr=YOUR_PUBLIC_IPV4/32 (for example, -c sshCidr=203.0.113.10/32).');
}
const [address, prefix, extra] = sshCidr.split('/');
if (isIP(address) !== 4 || prefix !== '32' || extra !== undefined) {
  throw new Error('sshCidr must be one IPv4 address with /32, for example 203.0.113.10/32.');
}

new VpcCdkStack(app, 'VpcNginxAlbStack', {
  // CDK CLI supplies these values from your selected AWS credentials and region.
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  sshCidr,
});
