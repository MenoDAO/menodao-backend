import {
  BadRequestException, Body, Controller, Get, Header, Param, Patch, Post, Query, Req, Res,
  UploadedFiles, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator';
import type { Request, Response } from 'express';
import { Readable, Writable, pipeline } from 'node:stream';
import { AdminAuthGuard } from '../guards/admin-auth.guard';
import { AdminMailService, MailAdmin, MailUpload, SendMailInput } from './admin-mail.service';
import { MAX_ATTACHMENT_BYTES } from './mail-security';

type AdminRequest = Request & { admin: MailAdmin };

const uploadBytes = new WeakMap<Request, number>();
const boundedStorage = {
  _handleFile(
    req: Request,
    file: { stream: Readable },
    done: (error: Error | null, result?: { buffer: Buffer; size: number }) => void,
  ) {
    const chunks: Buffer[] = [];
    let size = 0;
    const output = new Writable({
      write(chunk: Buffer, _encoding, next) {
        const total = (uploadBytes.get(req) ?? 0) + chunk.length;
        if (total > MAX_ATTACHMENT_BYTES) {
          return next(new BadRequestException('Combined attachments exceed 25 MB'));
        }
        uploadBytes.set(req, total);
        size += chunk.length;
        chunks.push(chunk);
        next();
      },
    });
    pipeline(file.stream, output, (error) => {
      if (error) return done(error);
      done(null, { buffer: Buffer.concat(chunks, size), size });
    });
  },
  _removeFile(_req: Request, file: { buffer?: Buffer }, done: (error: Error | null) => void) {
    delete file.buffer;
    done(null);
  },
};

class MailSendDto implements SendMailInput {
  @IsUUID() operationId!: string;
  @IsOptional() @IsString() @MaxLength(100) aliasId?: string;
  @IsOptional() @IsString() @MaxLength(5200) to?: string;
  @IsOptional() @IsString() @MaxLength(400) subject?: string;
  @IsString() @MaxLength(500_000) text!: string;
  @IsOptional() @IsString() @MaxLength(100) replyToId?: string;
}

class SearchMailDto {
  @IsIn(['INBOX', 'SENT', 'SPAM']) folder!: string;
  @IsOptional() @IsString() @MaxLength(100) cursor?: string;
  @IsString() @MaxLength(150) search!: string;
}

class AliasDto {
  @IsString() @MaxLength(254) address!: string;
  @IsBoolean() active!: boolean;
  @IsBoolean() isDefault!: boolean;
}

class MembershipDto {
  @IsUUID() adminId!: string;
  @IsBoolean() canRead!: boolean;
  @IsBoolean() canSend!: boolean;
}

class DestinationDto {
  @IsString() @MaxLength(254) address!: string;
  @IsBoolean() enabled!: boolean;
  @IsBoolean() verified!: boolean;
}

class ProvisionDto {
  @IsString() @IsNotEmpty() @MaxLength(100) label!: string;
  @IsIn(['FOUNDER', 'STAFF', 'SUPPORT']) type!: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @ValidateNested() @Type(() => AliasDto) alias?: AliasDto;
  @IsOptional() @ValidateNested() @Type(() => MembershipDto) membership?: MembershipDto;
  @IsOptional() @ValidateNested() @Type(() => DestinationDto) destination?: DestinationDto;
}

@Controller('admin/mail')
@UseGuards(AdminAuthGuard)
export class AdminMailController {
  constructor(private readonly mail: AdminMailService) {}

  @Get('mailboxes')
  @Header('Cache-Control', 'private, no-store')
  mailboxes(@Req() req: AdminRequest) {
    return this.mail.listMailboxes(req.admin);
  }

  @Get('manage')
  @Header('Cache-Control', 'private, no-store')
  manage(@Req() req: AdminRequest) {
    return this.mail.management(req.admin);
  }

  @Post('manage')
  create(@Req() req: AdminRequest, @Body() body: ProvisionDto) {
    return this.mail.provision(req.admin, undefined, body, req.ip ?? '');
  }

  @Patch('manage/:mailboxId')
  update(@Req() req: AdminRequest, @Param('mailboxId') mailboxId: string, @Body() body: ProvisionDto) {
    return this.mail.provision(req.admin, mailboxId, body, req.ip ?? '');
  }

  @Get(':mailboxId/messages')
  @Header('Cache-Control', 'private, no-store')
  list(
    @Req() req: AdminRequest, @Param('mailboxId') mailboxId: string,
    @Query('folder') folder?: string, @Query('cursor') cursor?: string,
  ) {
    if ([folder, cursor].some((value) => value !== undefined && typeof value !== 'string')) {
      throw new BadRequestException('Invalid filters');
    }
    return this.mail.list(req.admin, mailboxId, folder, cursor);
  }

  @Post(':mailboxId/search')
  @Header('Cache-Control', 'private, no-store')
  search(@Req() req: AdminRequest, @Param('mailboxId') mailboxId: string, @Body() body: SearchMailDto) {
    return this.mail.list(req.admin, mailboxId, body.folder, body.cursor, body.search);
  }

  @Get(':mailboxId/messages/:messageId')
  @Header('Cache-Control', 'private, no-store')
  detail(@Req() req: AdminRequest, @Param('mailboxId') mailboxId: string, @Param('messageId') messageId: string) {
    return this.mail.detail(req.admin, mailboxId, messageId);
  }

  @Post(':mailboxId/messages/:messageId/read')
  read(@Req() req: AdminRequest, @Param('mailboxId') mailboxId: string, @Param('messageId') messageId: string) {
    return this.mail.markRead(req.admin, mailboxId, messageId);
  }

  @Post(':mailboxId/messages/:messageId/release')
  release(@Req() req: AdminRequest, @Param('mailboxId') mailboxId: string, @Param('messageId') messageId: string) {
    return this.mail.release(req.admin, mailboxId, messageId, req.ip ?? '');
  }

  @Get(':mailboxId/messages/:messageId/attachments/:attachmentId')
  async download(
    @Req() req: AdminRequest, @Res() res: Response, @Param('mailboxId') mailboxId: string,
    @Param('messageId') messageId: string, @Param('attachmentId') id: string,
  ) {
    const file = await this.mail.attachment(req.admin, mailboxId, messageId, id);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.attachment(file.name).type('application/octet-stream').send(file.data);
  }

  @Post(':mailboxId/send')
  @UseInterceptors(FilesInterceptor('files', 10, { storage: boundedStorage, limits: { files: 10, fields: 6, fieldSize: 2_000_000, fileSize: MAX_ATTACHMENT_BYTES } }))
  send(
    @Req() req: AdminRequest, @Param('mailboxId') mailboxId: string, @Body() body: MailSendDto,
    @UploadedFiles() files?: MailUpload[],
  ) {
    return this.mail.send(req.admin, mailboxId, body, files ?? [], req.ip ?? '');
  }
}
