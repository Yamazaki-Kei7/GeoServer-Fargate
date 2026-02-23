#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { GeoServerStack } from '../lib/geoserver-stack';

const app = new cdk.App();
new GeoServerStack(app, 'GeoServerStack', {});
