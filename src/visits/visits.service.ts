import {
  Injectable,
  Optional,
  BadRequestException,
  NotFoundException,
  Logger,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ProceduresService } from '../procedures/procedures.service';
import { SmsService } from '../sms/sms.service';
import {
  AppointmentActor,
  AppointmentStatus,
  PackageTier,
  Prisma,
  VisitStatus,
  ClaimStatus,
  ClaimType,
  CareEventType,
} from '@prisma/client';
import { CareEventsService } from '../care-intelligence/care-events.service';
import { AppointmentsService } from '../appointments/appointments.service';
import { CheckInDto } from './dto/check-in.dto';

// Updated claim limits per tier (KES amounts claimable, not number of claims)
const CLAIM_LIMITS: Record<PackageTier, number> = {
  BRONZE: 6000, // KES 6,000
  SILVER: 10000, // KES 10,000
  GOLD: 15000, // KES 15,000
};

export interface SearchMemberResult {
  found: boolean;
  active?: boolean;
  member?: {
    id: string;
    phoneNumber: string | null;
    fullName: string | null;
    tier?: PackageTier;
  };
  subscription?: {
    tier: PackageTier;
    isActive: boolean;
  };
  claimLimit?: {
    allocated: number;
    used: number;
    remaining: number;
  };
  message?: string;
}

// Interface for Visit with member and subscription included
interface VisitWithMember {
  id: string;
  memberId: string;
  status: VisitStatus;
  checkedInAt: Date;
  totalCost: number;
  member: {
    id: string;
    fullName: string | null;
    phoneNumber: string | null;
    subscription: {
      tier: PackageTier;
      isActive: boolean;
    } | null;
  };
}

@Injectable()
export class VisitsService {
  private readonly logger = new Logger(VisitsService.name);

  constructor(
    private prisma: PrismaService,
    private proceduresService: ProceduresService,
    private smsService: SmsService,
    @Optional() private careEvents?: CareEventsService,
    @Optional() private appointments?: AppointmentsService,
  ) {}

  /**
   * Search member by phone number and return status
   */
  async searchMember(phoneNumber: string): Promise<SearchMemberResult> {
    try {
      const rawInput = phoneNumber.trim();
      this.logger.log(`Searching for member: ${rawInput}`);

      // Normalize phone number to standard format (+254...)
      const normalized = this.normalizePhoneNumber(rawInput);
      const suffix = rawInput.length >= 9 ? rawInput.slice(-9) : rawInput;

      const orConditions: Record<string, any>[] = [
        { phoneNumber: normalized },
        { phoneNumber: rawInput },
        {
          phoneNumber: normalized.startsWith('+')
            ? normalized.substring(1)
            : '+' + normalized,
        },
      ];

      if (suffix.length >= 7) {
        orConditions.push({ phoneNumber: { endsWith: suffix } });
      }

      // Try to find by multiple conditions
      const member = await this.prisma.member.findFirst({
        where: {
          OR: orConditions,
        },
        include: {
          subscription: true,
          claims: {
            where: {
              status: { in: [ClaimStatus.APPROVED, ClaimStatus.DISBURSED] },
            },
          },
        },
      });

      if (!member) {
        this.logger.warn(
          `Member not found for input: ${rawInput} (Normalized: ${normalized}, Suffix: ${suffix})`,
        );
        return {
          found: false,
          message:
            'Member not found. Please verify the phone number or ask the patient to register.',
        };
      }

      this.logger.log(
        `Member found: ${member.fullName || 'Unnamed'} (${member.phoneNumber})`,
      );

      if (!member.subscription || !member.subscription.isActive) {
        return {
          found: true,
          active: false,
          member: {
            id: member.id,
            phoneNumber: member.phoneNumber,
            fullName: member.fullName,
          },
          message: 'No active subscription',
        };
      }

      // Calculate remaining claim limit
      const tier = member.subscription.tier;
      const allocatedLimit = CLAIM_LIMITS[tier];
      const totalClaimed = member.claims.reduce(
        (sum, claim) => sum + claim.amount,
        0,
      );
      const remainingLimit = Math.max(0, allocatedLimit - totalClaimed);

      return {
        found: true,
        active: true,
        member: {
          id: member.id,
          phoneNumber: member.phoneNumber,
          fullName: member.fullName,
          tier: tier,
        },
        subscription: {
          tier: tier,
          isActive: member.subscription.isActive,
        },
        claimLimit: {
          allocated: allocatedLimit,
          used: totalClaimed,
          remaining: remainingLimit,
        },
      };
    } catch (error) {
      this.logger.error('Error searching for member:', error);
      throw new BadRequestException(
        'Failed to search for member. Please try again.',
      );
    }
  }

  /**
   * Check-in a patient (create an open visit)
   */
  async checkIn(dto: CheckInDto, staffId: string) {
    const searchResult = await this.searchMember(dto.phoneNumber);

    if (!searchResult.found) {
      throw new NotFoundException('Member not found');
    }

    const memberData = searchResult.member;
    const selfPayAppointmentId = !searchResult.active ? dto.appointmentId : undefined;
    if (!memberData || (!searchResult.active && !selfPayAppointmentId)) {
      throw new BadRequestException(
        'Member does not have an active subscription or missing member data',
      );
    }

    if (!dto.hasConsent) {
      throw new BadRequestException(
        'Member must provide consent for treatment and data processing',
      );
    }

    // Check if there's already an open visit for this member
    const openVisit = await this.prisma.visit.findFirst({
      where: {
        memberId: memberData.id,
        status: VisitStatus.OPEN,
      },
    });

    if (openVisit) {
      throw new BadRequestException('Member already has an open visit');
    }

    const visitData: Prisma.VisitUncheckedCreateInput = {
      memberId: memberData.id,
      staffId: staffId,
      status: VisitStatus.OPEN,
      totalCost: 0,
      chiefComplaint: dto.chiefComplaint,
      medicalHistory: dto.medicalHistory,
      vitals: dto.vitals,
      clinicalNotes: dto.clinicalNotes,
      hasConsent: dto.hasConsent,
      // Create questionnaire data if provided
      ...(dto.questionnaire && {
        questionnaire: {
          create: {
            ...dto.questionnaire,
            // Calculate DMFT score if all components provided
            ...(dto.questionnaire.decayedTeeth !== undefined &&
              dto.questionnaire.missingTeeth !== undefined &&
              dto.questionnaire.filledTeeth !== undefined && {
                dmftScore:
                  (dto.questionnaire.decayedTeeth || 0) +
                  (dto.questionnaire.missingTeeth || 0) +
                  (dto.questionnaire.filledTeeth || 0),
              }),
          },
        },
      }),
      isSelfPay: Boolean(selfPayAppointmentId),
    };
    const include = {
      member: { include: { subscription: true } },
      questionnaire: true,
    } as const;
    const visit = selfPayAppointmentId
      ? await this.prisma.$transaction(async (tx) => {
          const staff = await tx.staffUser.findUnique({
            where: { id: staffId },
            select: { clinicId: true },
          });
          if (!staff?.clinicId) {
            throw new BadRequestException('You must be assigned to the appointment clinic.');
          }
          const created = await tx.visit.create({ data: visitData, include });
          const linked = await tx.appointment.updateMany({
            where: {
              id: selfPayAppointmentId,
              memberId: memberData.id,
              clinicId: staff.clinicId,
              visitId: null,
              status: { in: [AppointmentStatus.BOOKED, AppointmentStatus.RESCHEDULED] },
            },
            data: { visitId: created.id, status: AppointmentStatus.ATTENDED },
          });
          if (linked.count !== 1) {
            throw new BadRequestException('Self-pay check-in requires an open appointment for this patient at your clinic.');
          }
          await tx.appointmentEvent.create({
            data: {
              appointmentId: selfPayAppointmentId,
              type: 'ATTENDED',
              actor: AppointmentActor.STAFF,
              actorId: staffId,
            },
          });
          return created;
        })
      : await this.prisma.visit.create({ data: visitData, include });

    const v = visit as unknown as VisitWithMember;
    const vm = v.member;
    const tier = vm.subscription?.tier || PackageTier.BRONZE;

    this.logger.log(
      `Check-in successful for member ${vm.phoneNumber} by staff ${staffId}`,
    );

    void this.careEvents?.track({
      type: CareEventType.APPOINTMENT_ATTENDED,
      memberId: vm.id,
      metadata: { visitId: visit.id, staffId },
    });

    if (!selfPayAppointmentId) {
      let appointmentId = dto.appointmentId;
      const staff = await this.prisma.staffUser.findUnique({
        where: { id: staffId },
        select: { clinicId: true },
      });
      if (!appointmentId && this.appointments) {
        const booked = await this.appointments.findOpenForMemberAtClinic(
          vm.id,
          staff?.clinicId || undefined,
        );
        appointmentId = booked?.id;
      }
      if (appointmentId) {
        await this.appointments?.attachVisit(appointmentId, visit.id, staffId, {
          memberId: vm.id,
          clinicId: staff?.clinicId || undefined,
        });
      }
    }

    return {
      visit: {
        id: v.id,
        memberId: v.memberId,
        status: v.status,
        checkedInAt: v.checkedInAt,
        totalCost: v.totalCost,
        isSelfPay: visit.isSelfPay,
      },
      member: {
        id: vm.id,
        fullName: vm.fullName,
        phoneNumber: vm.phoneNumber,
        tier: selfPayAppointmentId ? null : tier,
      },
      claimLimit: selfPayAppointmentId ? null : await this.getRemainingClaimLimit(v.memberId),
    };
  }

  /**
   * Add a procedure to an open visit
   */
  async addProcedure(visitId: string, procedureId: string, staffId: string) {
    // Get visit
    const visit = await this.prisma.visit.findUnique({
      where: { id: visitId },
      include: {
        member: {
          include: {
            subscription: true,
            claims: {
              where: {
                status: { in: [ClaimStatus.APPROVED, ClaimStatus.DISBURSED] },
              },
            },
          },
        },
        procedures: {
          include: {
            procedure: true,
          },
        },
      },
    });

    if (!visit) {
      throw new NotFoundException('Visit not found');
    }

    if (visit.status !== VisitStatus.OPEN) {
      throw new BadRequestException('Visit is not open');
    }

    const subscription = visit.member.subscription;
    if (!visit.isSelfPay && !subscription?.isActive) {
      throw new BadRequestException('Member subscription is not active');
    }

    // Get procedure
    const procedure =
      await this.proceduresService.getProcedureById(procedureId);
    if (!procedure || !procedure.isActive) {
      throw new NotFoundException('Procedure not found or inactive');
    }

    // Check if procedure is allowed for member's tier
    const allowedTiers = procedure.allowedTiers as string[];
    const memberTier = visit.isSelfPay ? null : subscription?.tier;
    if (memberTier && !allowedTiers.includes(memberTier)) {
      throw new BadRequestException(
        `Procedure "${procedure.name}" is not available for ${memberTier} tier members`,
      );
    }

    // Calculate current total cost including this procedure
    const currentVisitCost = visit.procedures.reduce(
      (sum, vp) => sum + vp.cost,
      0,
    );
    const newTotalCost = currentVisitCost + procedure.cost;

    // Calculate remaining claim limit
    const totalClaimed = visit.member.claims.reduce(
      (sum, claim) => sum + claim.amount,
      0,
    );
    const allocatedLimit = memberTier ? CLAIM_LIMITS[memberTier] : 0;
    const remainingLimit = allocatedLimit - totalClaimed;

    // Check if adding this procedure would exceed the limit
    if (memberTier && newTotalCost > remainingLimit) {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          message: 'Insufficient claim limit',
          error: 'Insufficient Limit',
          details: {
            procedureCost: procedure.cost,
            currentVisitCost: currentVisitCost,
            newTotalCost: newTotalCost,
            remainingLimit: remainingLimit,
            allocatedLimit: allocatedLimit,
            totalClaimed: totalClaimed,
          },
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    // Add procedure to visit
    await this.prisma.visitProcedure.create({
      data: {
        visitId: visit.id,
        procedureId: procedure.id,
        cost: procedure.cost,
        addedBy: staffId,
      },
    });

    if (visit.procedures.length === 0) {
      void this.careEvents?.track({
        type: CareEventType.TREATMENT_STARTED,
        memberId: visit.memberId,
        metadata: { visitId: visit.id, procedureId: procedure.id },
      });
    }

    // Update visit total cost
    const updatedVisit = await this.prisma.visit.update({
      where: { id: visitId },
      data: {
        totalCost: newTotalCost,
      },
      include: {
        procedures: {
          include: {
            procedure: true,
          },
        },
      },
    });

    return {
      visit: updatedVisit,
      remainingLimit: memberTier ? remainingLimit - newTotalCost : 0,
    };
  }

  /**
   * Discharge a visit (close visit, create claims, send SMS)
   */
  async dischargeVisit(visitId: string) {
    const visit = await this.prisma.visit.findUnique({
      where: { id: visitId },
      include: {
        member: {
          include: {
            subscription: true,
            claims: {
              where: {
                status: { in: [ClaimStatus.APPROVED, ClaimStatus.DISBURSED] },
              },
            },
          },
        },
        procedures: {
          include: {
            procedure: true,
          },
        },
      },
    });

    if (!visit) {
      throw new NotFoundException('Visit not found');
    }

    if (visit.status !== VisitStatus.OPEN) {
      throw new BadRequestException('Visit is not open');
    }

    if (visit.procedures.length === 0) {
      throw new BadRequestException(
        'Cannot discharge visit with no procedures',
      );
    }

    const subscription = visit.member.subscription;
    if (!visit.isSelfPay && !subscription) {
      throw new BadRequestException('Member subscription is not available.');
    }

    // Final validation: ensure total cost doesn't exceed limit
    const totalClaimed = visit.member.claims.reduce(
      (sum, claim) => sum + claim.amount,
      0,
    );
    const allocatedLimit = !visit.isSelfPay && subscription ? CLAIM_LIMITS[subscription.tier] : 0;
    const remainingLimit = allocatedLimit - totalClaimed;

    if (!visit.isSelfPay && visit.totalCost > remainingLimit) {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          message: 'Insufficient claim limit',
          error: 'Insufficient Limit',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    // Use transaction to ensure visit closure and claim creation are atomic
    const { dischargedVisit, claims } = await this.prisma.$transaction(
      async (tx) => {
        const createdClaims: any[] = [];
        // Create claims
        for (const vp of visit.isSelfPay ? [] : visit.procedures) {
          const claim = await tx.claim.create({
            data: {
              memberId: visit.memberId,
              claimType: this.mapProcedureToClaimType(vp.procedure.code),
              description: `${vp.procedure.name} - ${vp.procedure.description || ''}`,
              amount: vp.cost,
              status: ClaimStatus.APPROVED,
              visitId: visit.id,
            },
          });
          createdClaims.push(claim);
        }

        // Close visit
        const updatedVisit = await tx.visit.update({
          where: { id: visitId, status: VisitStatus.OPEN },
          data: {
            status: VisitStatus.DISCHARGED,
            dischargedAt: new Date(),
          },
        });

        return { dischargedVisit: updatedVisit, claims: createdClaims };
      },
    );

    // Calculate new balance
    const newTotalClaimed = totalClaimed + visit.totalCost;
    const newRemainingLimit = visit.isSelfPay ? 0 : allocatedLimit - newTotalClaimed;

    // Send SMS in the background so a slow SMS provider cannot
    // stall the response and cause browser "Failed to fetch" / timeouts.
    const memberName = visit.member.fullName || 'Member';
    const smsMessage = visit.isSelfPay
      ? `Dear ${memberName}, thank you for visiting the clinic today. Please contact the clinic with any questions about your visit.`
      : `Dear ${memberName}, MenoDAO covered KES ${visit.totalCost} for your visit today. Your new limit is KES ${newRemainingLimit}. Get well soon!`;
    const phoneNumber = visit.member.phoneNumber;

    void this.smsService
      .sendSms(phoneNumber, smsMessage)
      .then((result) => {
        if (result.success) {
          this.logger.log(`Discharge SMS sent to ${phoneNumber}`);
        } else {
          this.logger.error(
            `Failed to send discharge SMS: ${result.error || 'Unknown error'}`,
          );
        }
      })
      .catch((error: unknown) => {
        const message =
          error instanceof Error ? error.message : 'Unknown error';
        this.logger.error(`Failed to send discharge SMS: ${message}`);
      });

    void this.careEvents?.track({
      type: CareEventType.TREATMENT_COMPLETED,
      memberId: visit.memberId,
      metadata: {
        visitId: visit.id,
        proceduresCount: visit.procedures.length,
        totalCost: visit.totalCost,
      },
    });

    return {
      visit: dischargedVisit,
      claims: claims,
      summary: {
        totalCost: visit.totalCost,
        proceduresCount: visit.procedures.length,
        newRemainingLimit: newRemainingLimit,
        allocatedLimit: allocatedLimit,
      },
    };
  }

  /**
   * Get open visit for a member
   */
  async getOpenVisit(memberId: string) {
    const visit = await this.prisma.visit.findFirst({
      where: {
        memberId,
        status: VisitStatus.OPEN,
      },
      include: {
        procedures: {
          include: {
            procedure: true,
          },
        },
        member: {
          include: {
            subscription: true,
            claims: {
              where: {
                status: { in: [ClaimStatus.APPROVED, ClaimStatus.DISBURSED] },
              },
            },
          },
        },
      },
    });

    if (!visit) {
      return null;
    }

    const totalClaimed = visit.member.claims.reduce(
      (sum, claim) => sum + claim.amount,
      0,
    );
    const tier = visit.isSelfPay ? null : visit.member.subscription?.tier;
    const allocatedLimit = tier ? CLAIM_LIMITS[tier] : 0;
    const remainingLimit = allocatedLimit - totalClaimed;

    // Extract member to top level to match frontend OpenVisit interface
    const { member, ...visitData } = visit;

    return {
      visit: visitData,
      member: {
        id: member.id,
        phoneNumber: member.phoneNumber,
        fullName: member.fullName,
        subscription: member.subscription
          ? {
              tier: member.subscription.tier,
              isActive: member.subscription.isActive,
            }
          : null,
      },
      remainingLimit: tier ? remainingLimit - visit.totalCost : 0,
      allocatedLimit,
    };
  }

  /**
   * Get remaining claim limit for a member
   */
  private async getRemainingClaimLimit(memberId: string) {
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      include: {
        subscription: true,
        claims: {
          where: {
            status: { in: [ClaimStatus.APPROVED, ClaimStatus.DISBURSED] },
          },
        },
      },
    });

    if (!member || !member.subscription || !member.subscription.isActive) {
      return null;
    }

    const allocatedLimit = CLAIM_LIMITS[member.subscription.tier];
    const totalClaimed = member.claims.reduce(
      (sum, claim) => sum + claim.amount,
      0,
    );
    const remainingLimit = Math.max(0, allocatedLimit - totalClaimed);

    return {
      allocated: allocatedLimit,
      used: totalClaimed,
      remaining: remainingLimit,
    };
  }

  /**
   * Map procedure code to ClaimType enum
   */
  private mapProcedureToClaimType(procedureCode: string): ClaimType {
    const mapping: Record<string, ClaimType> = {
      CONSULT: ClaimType.DENTAL_CHECKUP,
      SCREEN_BASIC: ClaimType.DENTAL_CHECKUP,
      PAIN_RELIEF: ClaimType.OTHER,
      EXTRACT_SIMPLE: ClaimType.DENTAL_EXTRACTION,
      EXTRACT_COMPLEX: ClaimType.DENTAL_EXTRACTION,
      FILLING_L1: ClaimType.DENTAL_FILLING,
      XRAY: ClaimType.OTHER,
      ROOT_CANAL_EMERGENCY: ClaimType.ROOT_CANAL,
    };

    return mapping[procedureCode] || ClaimType.OTHER;
  }

  private normalizePhoneNumber(phone: string): string {
    // Remove spaces and special characters
    let cleaned = phone.replace(/[\s\-()]/g, '');

    // Handle Kenyan numbers logic matching AuthService
    if (cleaned.startsWith('0')) {
      cleaned = '+254' + cleaned.substring(1);
    } else if (cleaned.startsWith('254')) {
      cleaned = '+' + cleaned;
    } else if (!cleaned.startsWith('+')) {
      // Default to adding + if missing
      cleaned = '+' + cleaned;
    }

    return cleaned;
  }

  /**
   * Get patient treatment history
   * Staff can see visits from their own clinic + other MenoDAO visits (labeled)
   */
  async getPatientHistory(memberId: string, staffId: string) {
    // Get staff info to filter by clinic
    const staff = await this.prisma.staffUser.findUnique({
      where: { id: staffId },
      select: { clinicId: true },
    });

    // Get all visits for this member, ordered by most recent first
    const visits = await this.prisma.visit.findMany({
      where: { memberId },
      include: {
        procedures: {
          include: {
            procedure: true,
          },
        },
        staff: {
          select: {
            fullName: true,
            clinic: {
              select: {
                name: true,
              },
            },
          },
        },
        questionnaire: true,
        appointment: { select: { clinicId: true } },
        doctorNotes: {
          where: { staffId },
          orderBy: { createdAt: 'asc' },
          select: { body: true, source: true, createdAt: true },
        },
      },
      orderBy: { checkedInAt: 'desc' },
    });

    // Get member info (with privacy controls)
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: {
        id: true,
        phoneNumber: true,
        fullName: true,
      },
    });

    if (!member) {
      throw new NotFoundException('Member not found');
    }

    // Mask phone number for privacy (show last 4 digits only)
    const maskedPhone = member.phoneNumber
      ? '****' + member.phoneNumber.slice(-4)
      : 'not shared';

    // Format visits with privacy controls
    const formattedVisits = visits.map((visit) => {
      const isOwnClinic = visit.staff.clinic?.name
        ? staff?.clinicId === visit.staffId
        : true;

      return {
        id: visit.id,
        date: visit.checkedInAt,
        status: visit.status,
        totalCost: visit.totalCost,
        clinic: visit.staff.clinic?.name || 'Unknown Clinic',
        isOwnClinic,
        treatedBy: visit.staff.fullName,
        procedures: visit.procedures.map((vp) => ({
          name: vp.procedure.name,
          cost: vp.cost,
          addedAt: vp.addedAt,
        })),
        // Only include detailed clinical data for own clinic visits
        clinicalData: isOwnClinic
          ? {
              chiefComplaint: visit.chiefComplaint,
              medicalHistory: visit.medicalHistory,
              vitals: visit.vitals,
              clinicalNotes: visit.clinicalNotes,
            }
          : null,
        doctorNotes: visit.staffId === staffId && staff?.clinicId && visit.appointment?.clinicId === staff.clinicId
          ? visit.doctorNotes
          : [],
        // Only include questionnaire for own clinic visits
        questionnaire: isOwnClinic ? visit.questionnaire : null,
      };
    });

    return {
      member: {
        id: member.id,
        phoneNumber: maskedPhone,
        fullName: member.fullName,
      },
      visits: formattedVisits,
      totalVisits: visits.length,
      ownClinicVisits: formattedVisits.filter((v) => v.isOwnClinic).length,
      otherClinicVisits: formattedVisits.filter((v) => !v.isOwnClinic).length,
    };
  }
}
