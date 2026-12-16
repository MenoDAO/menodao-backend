import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { createConnection } from 'node:net';

export const MIB = 1024 * 1024;
export const MAX_MIME_BYTES = 40 * MIB;
export const MAX_ATTACHMENT_BYTES = 25 * MIB;

export function address(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('Enter an email address');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)) {
    throw new BadRequestException('Enter a valid email address');
  }
  return email;
}

export function cleanFilename(value = 'attachment'): string {
  const name = value.normalize('NFKC').replace(/[\x00-\x1f\x7f/\\]/g, '_').trim();
  return name.slice(0, 160) || 'attachment';
}

export function attachmentType(name: string, data: Buffer): string | undefined {
  const ext = name.toLowerCase().split('.').at(-1);
  if (ext === 'pdf' && data.subarray(0, 5).equals(Buffer.from('%PDF-')) &&
      !data.includes(Buffer.from('/Encrypt'))) return 'application/pdf';
  if (ext === 'png' && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if ((ext === 'jpeg' || ext === 'jpg') && data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (ext === 'txt' && !data.includes(0) && !data.toString('utf8').includes('\uFFFD')) return 'text/plain';
}

export async function scanFile(socketPath: string | undefined, data: Buffer): Promise<boolean> {
  if (!socketPath) throw new ServiceUnavailableException('Attachment scanner unavailable');
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let result = '';
    const fail = () => {
      socket.destroy();
      reject(new ServiceUnavailableException('Attachment scan could not be verified'));
    };
    socket.setTimeout(30_000, fail);
    socket.on('error', fail);
    socket.on('close', () => { if (!result.includes('\0')) fail(); });
    socket.on('data', (data: Buffer) => {
      result += data.toString();
      if (result.length > 1024) return fail();
      const end = result.indexOf('\0');
      if (end === -1) return;
      socket.destroy();
      const verdict = result.slice(0, end);
      if (verdict === 'stream: OK') resolve(true);
      else if (verdict.endsWith(' FOUND')) resolve(false);
      else fail();
    });
    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      for (let offset = 0; offset < data.length; offset += 64 * 1024) {
        const chunk = data.subarray(offset, offset + 64 * 1024);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(chunk.length);
        socket.write(length);
        socket.write(chunk);
      }
      socket.write(Buffer.alloc(4));
    });
  });
}
