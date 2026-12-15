import { SuperInputsSchema, type SuperInputs } from '@trine/core/protocol';
import { attachmentKind, type DraftAttachment } from '@/lib/attachment-model.ts';

export type InputDraft = DraftAttachment & { input: SuperInputs[number] };

async function photo(file: File) {
  if (file.size > 20 * 1024 * 1024) throw Error('单张原图不能超过 20 MB');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('无法读取图片');
    for (const side of [1600, 1280, 1024, 768, 512]) {
      const ratio = Math.min(1, side / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL('image/jpeg', 0.82).split(',')[1];
      if (data && data.length <= 156000) return data;
    }
    throw Error('压缩后图片仍过大，请裁剪后重试');
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareInputs(previous: InputDraft[], files: File[], limit: number) {
  if (previous.length + files.length > Math.min(limit, 4)) throw Error('每条最多添加 ' + Math.min(limit, 4) + ' 个附件');
  const next = [...previous];
  for (const file of files) {
    const kind = attachmentKind(file.type);
    let data: string;
    if (kind === 'image') {
      data = await photo(file);
    } else {
      if (file.size > 65536) throw Error('文本文件过大，合计最多 16384 个字符');
      try {
        data = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
        if (!data.trim() || /[\x00-\x08\x0b\x0e-\x1f]/.test(data) || /^%PDF-/.test(data)) throw Error();
      } catch {
        throw Error('请选择图片或非空 UTF-8 文本文件，暂不支持 PDF、Office 和二进制文件');
      }
    }
    const input: SuperInputs[number] = { name: file.name, kind: kind === 'file' ? 'text' : 'image', data };
    next.push({ id: crypto.randomUUID(), file, name: file.name, kind, input, size: file.size,
      status: 'done', progress: 1, ...(kind === 'image' && { previewUrl: 'data:image/jpeg;base64,' + data }) });
  }
  if (!SuperInputsSchema.safeParse(next.map(d => d.input)).success)
    throw Error('附件合计过大或文件名无效，请减少图片或将文本缩短至 16384 字符以内');
  return next;
}
