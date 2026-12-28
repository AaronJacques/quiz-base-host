import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

describe('pinned versions', () => {
  // The image brings the Chromium of exactly one Playwright version; Dependabot only bumps package.json.
  it('the Docker image is the Playwright image of the version in package.json', () => {
    const version = JSON.parse(read('package.json')).dependencies.playwright as string;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(read('deploy/Dockerfile')).toContain(`FROM mcr.microsoft.com/playwright:v${version}-noble\n`);
  });
});
