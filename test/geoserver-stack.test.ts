import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { GeoServerStack } from '../lib/geoserver-stack';

describe('GeoServerStack', () => {
  test('空スタックが正常に合成される', () => {
    const app = new cdk.App();
    const stack = new GeoServerStack(app, 'TestStack');
    const template = Template.fromStack(stack);

    // 空スタックが合成可能であることを確認
    expect(template.toJSON()).toBeDefined();
  });
});
