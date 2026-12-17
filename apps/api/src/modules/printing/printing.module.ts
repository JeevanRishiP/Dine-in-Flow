import { Module } from '@nestjs/common';
import { PaymentsModule } from '../payments/payments.module.js';
import { PrintingController } from './printing.controller.js';
import { PrintingService } from './printing.service.js';

@Module({
  imports: [PaymentsModule],
  controllers: [PrintingController],
  providers: [PrintingService],
  exports: [PrintingService],
})
export class PrintingModule {}
