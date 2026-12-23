import {GrantBackup} from './grants/backup';
import {GrantWatch} from './grants/watch';
import { GrantController } from './grants/grant.controller';
import { GrantService } from './grants/grant.service';
import { BotAiModule } from '../bot/ai/ai.module';
import { Module, Global, forwardRef } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AuditLogService } from './audit-log.service';
import { StatsController } from './stats.controller';
import { StatsService } from './stats.service';
import { UsersController } from './users.controller';
import { PaymentsController } from './payments.controller';
import { AdminAuthGuard } from './guards/admin-auth.guard';
import { AdminBookingController } from './admin-booking.controller';
import { RolesGuard } from './guards/roles.guard';
import { AnalyticsModule } from '../analytics/analytics.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { ReferralModule } from '../referrals/referral.module';
import { BrandContextModule } from '../bot/context/brand-context.module';
import { AdminBrandContextController } from './brand-context.controller';
import { BotInstancesModule } from '../bot/instances/bot-instances.module';
import { BotChatModule } from '../bot/chat/bot-chat.module';
import { WhatsappClientsModule } from '../bot/whatsapp-clients/whatsapp-clients.module';
import { AdminWhatsappController } from './whatsapp/whatsapp-instance.controller';
import { AdminWhatsappService } from './whatsapp/whatsapp-instance.service';
import { AdminOpenWaController } from './whatsapp/openwa-session.controller';
import { OpenWaSessionService } from './whatsapp/openwa-session.service';
import { ClinicWhatsappController } from './whatsapp/clinic-whatsapp.controller';
import { StaffModule } from '../staff/staff.module';
import { AdminBotChatController } from './whatsapp/bot-chat.controller';
import { AdminUsersController } from './admin-users.controller';
import { CapabilityGuard } from './guards/capabilities.guard';
import { CalendarModule } from '../calendar/calendar.module';
import { AdminCalendarController } from '../calendar/calendar.controller';
import { FieldDataModule } from '../bot/field-data/field-data.module';
import { FieldDataController } from './field-data.controller';
import { VoucherModule } from '../voucher/voucher.module';
import { VoucherController } from './voucher.controller';

import { AdminMailController } from './mail/admin-mail.controller';
import { AdminMailService } from './mail/admin-mail.service';
import { AdminMailWorker } from './mail/admin-mail.worker';
import { MailStorage } from './mail/mail-storage';

@Global()
@Module({
  imports: [
    PrismaModule,
    BotAiModule,
    AnalyticsModule,
    forwardRef(() => SubscriptionsModule),
    forwardRef(() => ReferralModule),
    BrandContextModule,
    BotInstancesModule,
    BotChatModule,
    WhatsappClientsModule,
    CalendarModule,
    FieldDataModule,
    VoucherModule,
    StaffModule,
  ],
  controllers: [
    AdminController,
    AdminUsersController,
    AdminMailController,
    GrantController,
    StatsController,
    UsersController,
    PaymentsController,
    AdminBrandContextController,
    AdminWhatsappController,
    AdminOpenWaController,
    ClinicWhatsappController,
    AdminBotChatController,
    AdminBookingController,
    AdminCalendarController,
    FieldDataController,
    VoucherController,
  ],
  providers: [
    AdminService,
    AdminMailService,
    GrantService,
    GrantWatch,
    GrantBackup,
    AdminMailWorker,
    MailStorage,
    AuditLogService,
    StatsService,
    AdminAuthGuard,
    RolesGuard,
    CapabilityGuard,
    AdminWhatsappService,
    OpenWaSessionService,
  ],
  exports: [AdminService, AuditLogService, AdminAuthGuard],
})
export class AdminModule {}
