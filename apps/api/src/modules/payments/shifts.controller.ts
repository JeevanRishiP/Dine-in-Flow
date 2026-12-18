import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { FeatureKey, Permission } from '@dineflow/contracts';
import {
  CurrentUser,
  Require,
  type StaffJwtPayload,
} from '../../common/decorators/auth.decorators.js';
import { RequireFeature } from '../entitlements/require-feature.decorator.js';
import { ShiftsService } from './shifts.service.js';
import {
  ActiveShiftQueryDto,
  CloseShiftDto,
  ListShiftsQueryDto,
  OpenShiftDto,
  RecordDrawerMovementDto,
} from './shifts.dto.js';

/**
 * Console Shifts & Z-Report Controller
 * Strictly enforces tenant scoping, RBAC default-deny permissions, and SHIFT_Z_REPORTS feature entitlement.
 */
@Controller('console/shifts')
@RequireFeature(FeatureKey.SHIFT_Z_REPORTS)
export class ConsoleShiftsController {
  constructor(private readonly shiftsService: ShiftsService) {}

  @Get('active')
  @Require(Permission.PAYMENT_READ)
  getActiveShift(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: ActiveShiftQueryDto,
  ) {
    return this.shiftsService.getActiveShift(
      user.org,
      query.outletId ?? query.outlet_id,
      user.outletId ?? undefined,
    );
  }

  @Post('open')
  @Require(Permission.PAYMENT_MARK_PAID)
  @HttpCode(HttpStatus.CREATED)
  openShift(@CurrentUser() user: StaffJwtPayload, @Body() dto: OpenShiftDto) {
    return this.shiftsService.openShift(
      user.org,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  @Post(':id/movements')
  @Require(Permission.PAYMENT_MARK_PAID)
  @HttpCode(HttpStatus.CREATED)
  recordDrawerMovement(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
    @Body() dto: RecordDrawerMovementDto,
  ) {
    return this.shiftsService.recordDrawerMovement(
      user.org,
      id,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  @Post(':id/close')
  @Require(Permission.PAYMENT_MARK_PAID)
  @HttpCode(HttpStatus.OK)
  closeShift(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
    @Body() dto: CloseShiftDto,
  ) {
    return this.shiftsService.closeShift(
      user.org,
      id,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  @Get()
  @Require(Permission.REPORT_READ)
  listShifts(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: ListShiftsQueryDto,
  ) {
    return this.shiftsService.listShifts(
      user.org,
      {
        outletId: query.outletId ?? query.outlet_id,
        from: query.from,
        to: query.to,
        limit: query.limit,
      },
      user.outletId ?? undefined,
    );
  }

  @Get(':id/z-report')
  @Require(Permission.REPORT_READ)
  getShiftZReport(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
  ) {
    return this.shiftsService.getShiftZReport(
      user.org,
      id,
      user.outletId ?? undefined,
    );
  }
}
