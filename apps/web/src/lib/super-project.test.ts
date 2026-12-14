import { test, expect } from 'bun:test';
import { suggestProject } from './super-agent.ts';
test('only unique explicit project labels suggest a binding', () => {
  const projects = ['Atlas', 'Sun'].map(label => ({ label, projectId: crypto.randomUUID(), revision: 2 }));
  expect(suggestProject(projects, '修改 ATLAS 的测试')).toEqual(projects[0]);
  expect(suggestProject(projects, 'Atlas-new')).toBeUndefined();
  expect(suggestProject(projects, 'Atlas Sun')).toBeUndefined();
  expect(suggestProject([...projects, ...projects], 'Atlas')).toBeUndefined();
});
