import { expect, test } from 'bun:test';
import { projectRequest } from './project-request.ts';

test('project requests preserve follow-up work for a separate send', () => {
  expect(projectRequest('创建一个super agent项目：demo。 然后检查文档')).toEqual({ space: 'demo', rest: '然后检查文档' });
  expect(projectRequest('请帮我新建一个 Super Agent 项目名为「资料库」')).toEqual({ space: '资料库', rest: '' });
  expect(projectRequest('创建项目 demo-2\n检查任务')).toEqual({ space: 'demo-2', rest: '检查任务' });
});

test('prose and invalid project names do not trigger a creation proposal', () => {
  for (const text of ['如何创建项目：demo', '创建项目：../demo', '创建项目：', '创建项目：a/b', '创建项目：' + 'a'.repeat(81)]) {
    expect(projectRequest(text)).toBeUndefined();
  }
});
