import { DoctorWhatsappService } from '../bot/doctor/doctor-whatsapp.service';
import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  UseGuards,
  Request,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { VisitsService } from './visits.service';
import { StaffAuthGuard } from '../staff/guards/staff-auth.guard';
import { StaffJwtCaptchaGuard } from '../captcha/guards/staff-jwt-captcha.guard';
import { CheckInDto } from './dto/check-in.dto';
import { SearchMemberDto } from './dto/search-member.dto';
import { AddProcedureDto } from './dto/add-procedure.dto';

import { Request as ExpressRequest } from 'express';

interface RequestWithStaff extends ExpressRequest {
  staff: {
    id: string;
    username: string;
    role: string;
    branch?: string;
  };
}

@ApiTags('Visits')
@Controller('visits')
@UseGuards(StaffAuthGuard, StaffJwtCaptchaGuard)
@ApiBearerAuth()
export class VisitsController {
  constructor(
    private visitsService: VisitsService,
    private doctorWhatsapp: DoctorWhatsappService,
  ) {}

  @Get('doctor-pairing')
  @ApiOperation({ summary: 'Check whether the staff account is enrolled in doctor WhatsApp beta' })
  getDoctorPairingStatus(@Request() req: RequestWithStaff) {
    return this.doctorWhatsapp.pairingStatus(req.staff.id);
  }

  @Post('doctor-pairing')
  @ApiOperation({ summary: 'Create a one-time WhatsApp pairing command for the enrolled clinician' })
  createDoctorPairing(@Request() req: RequestWithStaff) {
    return this.doctorWhatsapp.createPairingCode(req.staff.id);
  }

  @Post('search')
  @ApiOperation({ summary: 'Search member by phone number' })
  async searchMember(@Body() dto: SearchMemberDto) {
    return this.visitsService.searchMember(dto.phoneNumber);
  }

  @Post('check-in')
  @ApiOperation({ summary: 'Check-in a patient (create open visit)' })
  async checkIn(@Body() dto: CheckInDto, @Request() req: RequestWithStaff) {
    return this.visitsService.checkIn(dto, req.staff.id);
  }

  @Get('open/:memberId')
  @ApiOperation({ summary: 'Get open visit for a member' })
  async getOpenVisit(@Param('memberId') memberId: string) {
    return this.visitsService.getOpenVisit(memberId);
  }

  @Post('add-procedure')
  @ApiOperation({ summary: 'Add a procedure to an open visit' })
  async addProcedure(
    @Body() dto: AddProcedureDto,
    @Request() req: RequestWithStaff,
  ) {
    return this.visitsService.addProcedure(
      dto.visitId,
      dto.procedureId,
      req.staff.id,
    );
  }

  @Post('discharge/:visitId')
  @ApiOperation({
    summary: 'Discharge a visit (close visit, create claims, send SMS)',
  })
  async dischargeVisit(@Param('visitId') visitId: string) {
    return this.visitsService.dischargeVisit(visitId);
  }

  @Get('history/:memberId')
  @ApiOperation({ summary: 'Get patient treatment history' })
  async getPatientHistory(
    @Param('memberId') memberId: string,
    @Request() req: RequestWithStaff,
  ) {
    return this.visitsService.getPatientHistory(memberId, req.staff.id);
  }
}
