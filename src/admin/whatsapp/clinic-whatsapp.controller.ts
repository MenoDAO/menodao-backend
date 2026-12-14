import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request as ExpressRequest } from 'express';
import { StaffAuthGuard } from '../../staff/guards/staff-auth.guard';
import { PairingCodeDto } from './dto/whatsapp.dto';
import { OpenWaSessionService } from './openwa-session.service';

interface StaffRequest extends ExpressRequest {
  staff: { id: string; role: string; clinicId?: string | null };
}

/**
 * A clinic's own WhatsApp number, from the staff dashboard.
 *
 * Every route is scoped to the signed-in staff member's clinic: there is no
 * clinic id in the path, so one clinic can never read or link another's
 * number. Any clinic staff member can see the status; only a clinic ADMIN can
 * start linking or request a QR or pairing code.
 */
@ApiTags('Staff WhatsApp')
@Controller('staff/whatsapp')
@UseGuards(StaffAuthGuard)
@ApiBearerAuth()
export class ClinicWhatsappController {
  private readonly logger = new Logger(ClinicWhatsappController.name);

  constructor(private readonly sessions: OpenWaSessionService) {}

  @Get()
  @ApiOperation({ summary: "This clinic's WhatsApp number and live status" })
  async status(@Request() req: StaffRequest) {
    const session = await this.sessions.forClinic(this.clinicOf(req));
    return { session: session ? forStaff(session) : null };
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Start linking this clinic's WhatsApp number (or restart linking an existing one)",
  })
  async link(@Request() req: StaffRequest) {
    const clinicId = this.adminClinicOf(req);
    const session = await this.sessions.create({ clinicId });
    this.logger.log(
      `Staff ${req.staff.id} started WhatsApp linking for clinic ${clinicId} (${session.id})`,
    );
    return { session: forStaff(session) };
  }

  @Get(':id/qr')
  @ApiOperation({ summary: 'QR code to scan from WhatsApp > Linked devices' })
  async qr(@Param('id') id: string, @Request() req: StaffRequest) {
    await this.sessions.assertClinicOwns(id, this.adminClinicOf(req));
    return this.sessions.qr(id);
  }

  @Post(':id/pairing-code')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Pairing code to type on the clinic phone' })
  async pairingCode(
    @Param('id') id: string,
    @Body() dto: PairingCodeDto,
    @Request() req: StaffRequest,
  ) {
    const clinicId = this.adminClinicOf(req);
    await this.sessions.assertClinicOwns(id, clinicId);
    this.logger.log(
      `Staff ${req.staff.id} requested a pairing code for clinic ${clinicId}`,
    );
    return this.sessions.pairingCode(id, dto.phoneNumber);
  }

  private clinicOf(req: StaffRequest): string {
    const clinicId = req.staff.clinicId;
    if (!clinicId)
      throw new ForbiddenException('Your account is not linked to a clinic.');
    return clinicId;
  }

  private adminClinicOf(req: StaffRequest): string {
    const clinicId = this.clinicOf(req);
    if (req.staff.role !== 'ADMIN')
      throw new ForbiddenException(
        "Only a clinic admin can link the clinic's WhatsApp number.",
      );
    return clinicId;
  }
}

/** What clinic staff see: no gateway address, webhook URL or provider ids. */
function forStaff(session: {
  id: string;
  label: string | null;
  phoneNumber: string | null;
  status: string;
  lastConnectedAt: Date | null;
  live?: { status?: string; lastError?: unknown } | null;
}) {
  return {
    id: session.id,
    label: session.label,
    phoneNumber: session.phoneNumber,
    status: session.status,
    lastConnectedAt: session.lastConnectedAt,
    liveStatus: session.live?.status ?? null,
  };
}
