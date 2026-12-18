import { expect, test } from 'bun:test';
import { matchProject, selectModel } from './native-routing.ts';
import type { NativeEngine } from './native-engine.ts';

const projects = [
  {id:'a',title:'xiami',aliases:['小米']},
  {id:'b',title:'qingsong',aliases:['青松']},
];

test('looking for a registered project\'s workspace selects that project', () => {
  for (const text of [
    '你能连接到mbp-00上，找到xiami的工作空间么',
    '连接到 mbp-00 上，帮我找到 xiami 的代码仓',
    '找到xiami的工作区',
    '帮我定位小米的仓库',
    '请查看xiami的源码',
    '进入xiami项目目录',
    '打开小米的工作空间吗？',
  ]) expect(matchProject(text,projects),text).toBe('a');
  expect(matchProject('找一下青松的仓库',projects)).toBe('b');
});

test('the workspace rule does not reach beyond a complete request', () => {
  for (const text of [
    '找到小米粥的工作空间',
    '我买了 mi 手机，找到工作空间',
    '打开 /path/to/小米/dir',
    '找到/srv/小米的仓库',
    '找到xiami的工作空间里最大的文件',
    '他说找到xiami的仓库很难',
    'xiami的仓库地址是什么意思',
    '连接到 mbp-00',
    '找到 not-registered 的工作空间',
  ]) expect(matchProject(text,projects),text).toBeUndefined();
  for (const text of ['找到xiami和qingsong的仓库','查看小米与青松的工作区'])
    expect(() => matchProject(text,projects),text).toThrow('多个项目');
});

test('work on another machine or environment is routed as ordinary work, not as a short question', () => {
  const engines = [{engine:'codex',model:'synthetic'},{engine:'claude',model:'synthetic'},
    {engine:'gemini',model:'synthetic'}] as const;
  const engine = {quota:() => 'available'} as unknown as NativeEngine;
  const route = (text:string) => selectModel(text,[...engines],engine).route;
  for (const text of ['ssh 到 mbp-00 看一下','看看远程机器的状态','找到xiami的工作空间','服务器现在正常吗',
    '部署到哪了','看下最近的日志','数据库有多大'])
    expect(route(text),text).toBe('常规工作');
  for (const text of ['你好','今天星期几','sshd 是什么','passh 怎么读'])
    expect(route(text),text).toBe('简短请求');
});
