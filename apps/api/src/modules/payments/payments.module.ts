/**
 * PaymentsModule
 *
 * Provides:
 *  - PaymentsService (payment creation, webhook processing, refunds, reconciliation)
 *  - ConsolePaymentsController (staff payment endpoints)
 *  - PublicWebhookController (signature-verified gateway webhooks — @Public)
 *  - ReconciliationService (scheduled job polling stale PENDING payments)
 */

import { Module } from '@nestjs/common';
import { PaymentsService } from './payments.service.js';
import { ShiftsService } from './shifts.service.js';
import {
  ConsolePaymentsController,
  PublicWebhookController,
  CustomerPaymentsController,
  PublicPaymentsReturnController,
} from './payments.controller.js';
import { ConsoleReportsController } from './reports.controller.js';
import { ConsoleShiftsController } from './shifts.controller.js';
import { PhonePeSandboxController } from './phonepe-sandbox.controller.js';
import { ReconciliationService } from './reconciliation.service.js';

@Module({
  providers: [PaymentsService, ShiftsService, ReconciliationService],
  controllers: [
    ConsolePaymentsController,
    ConsoleReportsController,
    ConsoleShiftsController,
    PublicWebhookController,
    CustomerPaymentsController,
    PublicPaymentsReturnController,
    PhonePeSandboxController,
  ],
  exports: [PaymentsService, ShiftsService],
})
export class PaymentsModule {}
