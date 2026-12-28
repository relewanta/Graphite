import { BadRequestException } from '@nestjs/common';
import { imageSize } from 'image-size';
import type { InlineKeyboardMarkup, MessageEntity } from 'grammy/types';

export const videoLimit = 50_000_000;
const photoLimit = 10_000_000;
export type MediaType = 'photo' | 'video';
export interface Upload { buffer: Buffer }
export type BroadcastContent = { text: string; entities: MessageEntity[]; keyboard: InlineKeyboardMarkup };

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Неверные данные.');
  return value as Record<string, unknown>;
}

function httpsUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 2_048) throw new BadRequestException('Укажите HTTPS-ссылку.');
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw new BadRequestException('Укажите HTTPS-ссылку.');
  return url.href;
}

function endOfCharacter(text: string, offset: number) {
  const code = text.charCodeAt(offset);
  return !(code >= 0xDC00 && code <= 0xDFFF);
}

export function messageContent(input: unknown, media: boolean, miniappUrl: string): BroadcastContent {
  const { text, entities, buttons } = object(input);
  const limit = media ? 1_024 : 4_096;
  if (typeof text !== 'string' || (!media && !text.trim()) || [...text].length > limit) {
    throw new BadRequestException(`Допустимо до ${limit} символов.`);
  }
  if (!Array.isArray(entities) || entities.length > 100 || !Array.isArray(buttons) || buttons.length > 3) {
    throw new BadRequestException('Проверьте форматирование и кнопки.');
  }
  const spans: MessageEntity[] = entities.map((value: unknown) => {
    const { type, offset, length, url } = object(value);
    if ((type !== 'bold' && type !== 'italic' && type !== 'text_link') ||
      typeof offset !== 'number' || typeof length !== 'number' || !Number.isInteger(offset) ||
      !Number.isInteger(length) || offset < 0 || length < 1 || offset + length > text.length ||
      !endOfCharacter(text, offset) || !endOfCharacter(text, offset + length)) {
      throw new BadRequestException('Проверьте выделение текста.');
    }
    return type === 'text_link' ? { type, offset, length, url: httpsUrl(url) } : { type, offset, length };
  });
  const ends = spans.map((span) => span.offset + span.length);
  for (const [index, span] of spans.entries()) {
    for (let other = 0; other < index; other++) {
      const previous = spans[other];
      if (span.offset >= ends[other] || previous.offset >= ends[index]) continue;
      const nested = (span.offset >= previous.offset && ends[index] <= ends[other]) ||
        (previous.offset >= span.offset && ends[other] <= ends[index]);
      if (!nested || (span.type === 'text_link' && previous.type === 'text_link')) {
        throw new BadRequestException('Измените пересекающиеся выделения.');
      }
    }
  }
  const keyboard: InlineKeyboardMarkup = {
    inline_keyboard: buttons.map((value: unknown) => {
      const { label, type, url } = object(value);
      if (typeof label !== 'string' || !label.trim() || [...label].length > 64 ||
          (type !== 'miniapp' && type !== 'link')) throw new BadRequestException('Проверьте подписи кнопок.');
      return [type === 'miniapp' ? { text: label.trim(), web_app: { url: miniappUrl } } : { text: label.trim(), url: httpsUrl(url) }];
    }),
  };
  return { text, entities: spans, keyboard };
}

export function uploadType(upload: Upload): MediaType {
  const bytes = upload.buffer;
  if (bytes.length >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const boxSize = bytes.readUInt32BE();
    const majorBrand = bytes.toString('ascii', 8, 12);
    if (bytes.length > videoLimit || boxSize < 16 || boxSize > bytes.length ||
        !/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$/.test(majorBrand)) {
      throw new BadRequestException('Выберите MP4 размером до 50 МБ.');
    }
    return 'video';
  }
  let image: ReturnType<typeof imageSize>;
  try {
    image = imageSize(bytes);
  } catch {
    throw new BadRequestException('Выберите JPEG, PNG или MP4.');
  }
  if (image.type !== 'jpg' && image.type !== 'png') throw new BadRequestException('Выберите JPEG, PNG или MP4.');
  if (bytes.length > photoLimit || image.width < 1 || image.height < 1 || image.width + image.height > 10_000 ||
      Math.max(image.width, image.height) > Math.min(image.width, image.height) * 20) {
    throw new BadRequestException('Файл фото превышает лимит размера или пропорций Telegram.');
  }
  return 'photo';
}
