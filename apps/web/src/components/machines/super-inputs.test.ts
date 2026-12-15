import { test, expect } from 'bun:test';
import { SuperInputsSchema } from '@trine/core/protocol';
import { prepareInputs } from './super-inputs.ts';

test('explicitly selected files must be bounded, valid text or JPEG images', async () => {
  const file = new File(['价格,数量\n10,2'], 'example.csv');
  const drafts = await prepareInputs([], [file], 4);
  expect(drafts[0]?.input).toEqual({ name: file.name, kind: 'text', data: await file.text() });
  await expect(prepareInputs(drafts, [file], 1)).rejects.toThrow();
  for (const content of ['', 'x'.repeat(16385), 'a\0b', '%PDF-1.7', new Uint8Array([255,255])])
    await expect(prepareInputs([], [new File([content], 'x')], 4)).rejects.toThrow();
  const photo = { kind: 'image', name: 'image.jpg', data: '/9j/2Q==' };
  expect(SuperInputsSchema.safeParse([photo]).success).toBe(true);
  for (const item of [{ ...photo, data: 'YWJj' }, { ...photo, name: '../file' }, { ...photo, url: 'example' }])
    expect(SuperInputsSchema.safeParse([item]).success).toBe(false);
  expect(SuperInputsSchema.safeParse(Array(5).fill(photo)).success).toBe(false);
});
