import { expect, test } from 'bun:test';
import { consumeLaunches, launchPath } from './launch.ts';

const current = new URL('https://app.test/s/a/b?q=1#latest');

test('cold start and repeated launches skip the current address', () => {
  const location = { href: current.href };
  const paths: string[] = [];
  consumeLaunches({ location, launchQueue: { setConsumer(consume) {
    consume({ targetURL: current.href });
    consume({ targetURL: 'https://app.test/s/a/b?q=2#turn' });
    consume({ targetURL: location.href });
    consume({});
  } } }, path => {
    paths.push(path);
    location.href = new URL(path, current).href;
  });
  expect(paths).toEqual(['/s/a/b?q=2#turn']);
  consumeLaunches({ location }, () => { throw new Error('unexpected navigation'); });
});

test('same-origin session links preserve encoded parameters', () => {
  expect(launchPath('https://app.test/s/m/%E5%AD%97?a=b#x', current)).toBe('/s/m/%E5%AD%97?a=b#x');
});

test('reject malformed and external launches', () => {
  for (const target of [
    'http://app.test/', 'https://app.test:9443/', 'https://other.test/', '//other.test',
    'blob:https://app.test/x', 'javascript:void(0)', 'https://app.test//other.test/',
    'https://user@app.test/', 'https://app.test/s/a/%ff', 'invalid', null,
  ]) expect(launchPath(target, current)).toBeUndefined();
});
