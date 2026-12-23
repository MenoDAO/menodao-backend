import { GrantBackup } from './backup';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { ZodError } from 'zod';
import { AdminAuthGuard } from '../guards/admin-auth.guard';
import type { MailAdmin } from '../mail/admin-mail.service';
import { GrantService } from './grant.service';

@Controller('admin/grants')
@UseGuards(AdminAuthGuard)
export class GrantController {
  constructor(
    private readonly grants: GrantService,
    private backup: GrantBackup,
  ) {}
  @Get('access')
  @Header('Cache-Control', 'private, no-store')
  async access(@Req() req: Request & { admin: MailAdmin }) {
    return {
      ...(await this.grants.access(req.admin)),
      backup: this.backup.status(),
    };
  }
  @Post()
  @Header('Cache-Control', 'private, no-store')
  async execute(
    @Req() req: Request & { admin: MailAdmin },
    @Body() input: unknown,
  ) {
    try {
      const result = await this.grants.execute(req.admin, input, req.ip || '');
      if (
        ['act', 'save', 'import', 'create'].includes(
          (input as { op: string }).op,
        )
      )
        this.backup.changed();
      return result;
    } catch (e) {
      if (e instanceof ZodError)
        throw new BadRequestException(
          e.issues.slice(0, 4).map((i) => i.path.join('.') + ' ' + i.message),
        );
      if ((e as { code?: string })?.code === 'P2002')
        throw new BadRequestException(
          'This opportunity or revision is already recorded. Refresh the pipeline.',
        );
      throw e;
    }
  }
}
