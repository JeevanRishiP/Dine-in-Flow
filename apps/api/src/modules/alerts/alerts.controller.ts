import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { FeatureKey, Permission } from '@dineflow/contracts';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { Require } from '../../common/decorators/auth.decorators.js';
import { RequireFeature } from '../entitlements/require-feature.decorator.js';
import type { StaffJwtPayload } from '../auth/token.service.js';
import { AlertsService } from './alerts.service.js';
import {
  AcknowledgeAlertDto,
  RedFlagsQueryDto,
  ThresholdsQueryDto,
  UpdateThresholdsDto,
} from './alerts.dto.js';

/**
 * Owner & Manager Operational Red-Flag Alerts Controller.
 * Strictly default-deny RBAC (OWNER/MANAGER only via ALERTS_READ/ALERTS_MANAGE)
 * and entitlement-gated by FeatureKey.OWNER_RED_FLAG_ALERTS.
 */
@Controller('console/alerts')
export class AlertsController {
  constructor(private readonly alertsService: AlertsService) {}

  @Get('red-flags')
  @Require(Permission.ALERTS_READ)
  @RequireFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)
  getRedFlags(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: RedFlagsQueryDto,
  ) {
    return this.alertsService.getRedFlags(user.org, query, user.outletId);
  }

  @Post('red-flags/acknowledge')
  @Require(Permission.ALERTS_MANAGE)
  @RequireFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)
  @HttpCode(HttpStatus.OK)
  acknowledgeAlert(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: AcknowledgeAlertDto,
  ) {
    return this.alertsService.acknowledgeAlert(user.org, dto, user.sub, user.outletId);
  }

  @Get('thresholds')
  @Require(Permission.ALERTS_MANAGE)
  @RequireFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)
  getThresholds(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: ThresholdsQueryDto,
  ) {
    return this.alertsService.getThresholds(user.org, query.outlet_id, user.outletId);
  }

  @Patch('thresholds')
  @Require(Permission.ALERTS_MANAGE)
  @RequireFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)
  updateThresholds(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: UpdateThresholdsDto,
  ) {
    return this.alertsService.updateThresholds(user.org, dto, user.sub, user.outletId);
  }
}
