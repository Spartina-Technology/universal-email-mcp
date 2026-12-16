import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));

describe('Vercel production isolation', () => {
  it('links the repository to the standalone Email project', () => {
    const project = JSON.parse(readFileSync(`${root}/.vercel/project.json`, 'utf8'));
    expect(project).toMatchObject({
      projectId: 'prj_CEEs18nyWix8trMipydr4VNDgWmr',
      orgId: 'team_rIeXjdcLQam7O8oBPCoPM27g',
      projectName: 'universal-email-mcp',
    });
    expect(project.projectId).not.toBe('prj_GCNesM0ok2XTVSDMdia25YWbtv7q');
  });

  it('pins the deploy workflow to the Email project and rejects the website ID', () => {
    const text = readFileSync(`${root}/.github/workflows/vercel-deploy-email-engine.yml`, 'utf8');
    expect(text).toContain('PROJECT_ID: prj_CEEs18nyWix8trMipydr4VNDgWmr');
    expect(text).toContain('TEAM_ID: team_rIeXjdcLQam7O8oBPCoPM27g');
    expect(text).toContain('WEBSITE_PROJECT_ID: prj_GCNesM0ok2XTVSDMdia25YWbtv7q');
    expect(text).toContain('禁止部署到企业官网项目');
    expect(text).toContain('Spartina-Technology/universal-email-mcp');
  });

  it('never uses the website project in the scheduler or domain alias workflow', () => {
    const scheduler = readFileSync(`${root}/.github/workflows/email-engine-scheduler.yml`, 'utf8');
    expect(scheduler).not.toContain('prj_GCNesM0ok2XTVSDMdia25YWbtv7q');
    expect(scheduler).toContain('EMAIL_ENGINE_BASE_URL');
  });
});
