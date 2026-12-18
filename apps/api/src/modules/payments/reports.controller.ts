import {
  Controller,
  Get,
  Query,
} from '@nestjs/common';
import { PaymentsService } from './payments.service.js';
import { ShiftsService } from './shifts.service.js';
import {
  Require,
  CurrentUser,
  type StaffJwtPayload,
} from '../../common/decorators/auth.decorators.js';
import { FeatureKey, Permission } from '@dineflow/contracts';
import { resolveScopedOutletId } from '../../common/utils/outlet-scope.utils.js';
import { RequireFeature } from '../entitlements/require-feature.decorator.js';
import { DailyZReportQueryDto } from './shifts.dto.js';

/**
 * Console Reports Controller — staff-facing financial reconciliation reports.
 * Accessible to Manager, Owner, and Cashier for shift drawer reconciliation.
 * Reference: ARCH §12, ARCH §17, AGENTS §2
 */
@Controller('console/reports')
export class ConsoleReportsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly shiftsService: ShiftsService,
  ) {}

  /**
   * GET /console/reports/cash-reconciliation?outlet_id=&date=
   * Returns total CASH_APPROVED paise grouped by staff_id for shift drawer cash reconciliation.
   */
  @Get('cash-reconciliation')
  @Require(Permission.REPORT_READ)
  getCashReconciliation(
    @CurrentUser() user: StaffJwtPayload,
    @Query('outlet_id') outletId?: string,
    @Query('date') date?: string,
  ) {
    const targetOutlet = resolveScopedOutletId(user.outletId, outletId);
    return this.paymentsService.getCashReconciliation(user.org, targetOutlet, date);
  }

  /**
   * GET /console/reports/daily-z-report?outlet_id=&date=YYYY-MM-DD
   * Aggregates all shifts & settled sales for an IST Asia/Kolkata calendar date.
   */
  @Get('daily-z-report')
  @Require(Permission.REPORT_READ)
  @RequireFeature(FeatureKey.SHIFT_Z_REPORTS)
  getDailyZReport(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: DailyZReportQueryDto,
  ) {
    return this.shiftsService.getDailyZReport(
      user.org,
      query.outletId ?? query.outlet_id,
      query.date,
      user.outletId ?? undefined,
    );
  }
}
