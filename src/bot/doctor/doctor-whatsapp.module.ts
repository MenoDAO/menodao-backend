import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AssemblyAiModule } from '../assemblyai/assemblyai.module';
import { DoctorWhatsappService } from './doctor-whatsapp.service';

@Module({
  imports: [PrismaModule, AssemblyAiModule],
  providers: [DoctorWhatsappService],
  exports: [DoctorWhatsappService],
})
export class DoctorWhatsappModule {}
