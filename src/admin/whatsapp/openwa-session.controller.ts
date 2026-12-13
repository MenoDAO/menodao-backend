import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request as ExpressRequest } from 'express';
import { AdminAuthGuard } from '../guards/admin-auth.guard';
import { RolesGuard } from '../guards/roles.guard';
import { Roles } from '../guards/roles.decorator';
import { AuditLogService } from '../audit-log.service';
import { CreateClinicNumberDto, PairingCodeDto } from './dto/whatsapp.dto';
import { OpenWaSessionService } from './openwa-session.service';

interface AdminRequest extends ExpressRequest {
  admin: { id: string; username: string; role: string };
}

/**
 * OpenWA clinic numbers: one gateway session per clinic, spread over shards.
 * Reads are open to every admin; linking and restarting are SUPER_ADMIN only.
 */
@ApiTags('Admin WhatsApp (OpenWA)')
@Controller('admin/whatsapp/openwa')
@UseGuards(AdminAuthGuard, RolesGuard)
@ApiBearerAuth()
export class AdminOpenWaController {
  constructor(
    private readonly sessions: OpenWaSessionService,
    private readonly auditLogService: AuditLogService,
  ) {}

  @Get('shards')
  @ApiOperation({
    summary: 'Gateway shards with session counts and live stats',
  })
  async shards() {
    return this.sessions.listShards();
  }

  @Get('sessions')
  @ApiOperation({ summary: 'OpenWA clinic sessions' })
  async list() {
    return this.sessions.list();
  }

  @Post('sessions')
  @HttpCode(HttpStatus.CREATED)
  @Roles('SUPER_ADMIN')
  @ApiOperation({
    summary:
      'Create a clinic session on the least-loaded shard, register its webhook and start it',
  })
  async create(
    @Body() dto: CreateClinicNumberDto,
    @Request() req: AdminRequest,
  ) {
    const session = await this.sessions.create({
      label: dto.label,
      clinicId: dto.clinicId,
    });
    await this.audit(req, 'CREATE_OPENWA_SESSION', session.id, {
      providerId: session.providerId,
      gatewayUrl: session.gatewayUrl,
      label: session.label,
      clinicId: session.clinicId,
    });
    return session;
  }

  @Get('clinics/:clinicId')
  @ApiOperation({
    summary: "A clinic's WhatsApp number with live status (null if none)",
  })
  async forClinic(@Param('clinicId') clinicId: string) {
    return { session: await this.sessions.forClinic(clinicId) };
  }

  @Get('sessions/:id')
  @ApiOperation({ summary: 'Session detail with live gateway status' })
  async detail(@Param('id') id: string) {
    return this.sessions.detail(id);
  }

  @Get('sessions/:id/qr')
  @ApiOperation({
    summary: 'QR code (data URL) to scan from WhatsApp > Linked devices',
  })
  async qr(@Param('id') id: string) {
    return this.sessions.qr(id);
  }

  @Post('sessions/:id/pairing-code')
  @HttpCode(HttpStatus.OK)
  @Roles('SUPER_ADMIN')
  @ApiOperation({ summary: 'Pairing code to type on the clinic phone' })
  async pairingCode(
    @Param('id') id: string,
    @Body() dto: PairingCodeDto,
    @Request() req: AdminRequest,
  ) {
    const result = await this.sessions.pairingCode(id, dto.phoneNumber);
    await this.audit(req, 'OPENWA_PAIRING_CODE', id, {});
    return result;
  }

  @Post('sessions/:id/start')
  @HttpCode(HttpStatus.OK)
  @Roles('SUPER_ADMIN')
  @ApiOperation({
    summary: 'Re-register the webhook if missing and (re)start the session',
  })
  async start(@Param('id') id: string, @Request() req: AdminRequest) {
    const session = await this.sessions.start(id);
    await this.audit(req, 'START_OPENWA_SESSION', id, {});
    return session;
  }

  private async audit(
    req: AdminRequest,
    action: string,
    targetId: string,
    metadata: Record<string, unknown>,
  ) {
    try {
      await this.auditLogService.logAction({
        adminId: req.admin.id,
        action,
        targetType: 'WHATSAPP_INSTANCE',
        targetId,
        reason: 'OpenWA session change',
        metadata,
        ipAddress: req.ip ?? 'unknown',
      });
    } catch {
      // Auditing must never block an operator action.
    }
  }
}
