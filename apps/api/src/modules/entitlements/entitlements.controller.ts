import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ErrorCode, Permission } from '@dineflow/contracts';
import { CurrentUser, Public, Require } from '../../common/decorators/auth.decorators.js';
import { domainError } from '../../common/errors/domain-error.js';
import type { StaffJwtPayload } from '../auth/token.service.js';
import {
  CreatePlanDto,
  PublicOutletConfigQueryDto,
  UpdateOrgEntitlementsDto,
  UpdatePlanDto,
} from './entitlements.dto.js';
import { EntitlementsService } from './entitlements.service.js';

@Controller('console/entitlements')
export class ConsoleEntitlementsController {
  constructor(private readonly entitlementsService: EntitlementsService) {}

  @Get()
  @Require(Permission.ENTITLEMENTS_READ)
  getMyEntitlements(@CurrentUser() user: StaffJwtPayload) {
    return this.entitlementsService.resolveOrgEntitlements(user.org);
  }
}

@Controller('public/outlet-config')
export class PublicOutletConfigController {
  constructor(private readonly entitlementsService: EntitlementsService) {}

  @Get()
  @Public()
  getOutletConfig(@Query() query: PublicOutletConfigQueryDto) {
    const outletId = query.outlet_id ?? query.outletId;
    if (!outletId) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'outlet_id is required', 400);
    }
    return this.entitlementsService.getPublicOutletConfig(outletId);
  }
}

@Controller('platform')
export class PlatformEntitlementsController {
  constructor(private readonly entitlementsService: EntitlementsService) {}

  @Get('plans')
  @Require(Permission.PLATFORM_ENTITLEMENTS_MANAGE)
  listPlans() {
    return this.entitlementsService.listPlans();
  }

  @Post('plans')
  @Require(Permission.PLATFORM_ENTITLEMENTS_MANAGE)
  createPlan(@Body() dto: CreatePlanDto) {
    return this.entitlementsService.createPlan(dto);
  }

  @Patch('plans/:id')
  @Require(Permission.PLATFORM_ENTITLEMENTS_MANAGE)
  updatePlan(@Param('id') id: string, @Body() dto: UpdatePlanDto) {
    return this.entitlementsService.updatePlan(id, dto);
  }

  @Get('organizations/entitlements')
  @Require(Permission.PLATFORM_ENTITLEMENTS_MANAGE)
  listOrganizationEntitlements() {
    return this.entitlementsService.listOrganizationEntitlements();
  }

  @Patch('organizations/:orgId/entitlements')
  @Require(Permission.PLATFORM_ENTITLEMENTS_MANAGE)
  updateOrganizationEntitlements(
    @Param('orgId') orgId: string,
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: UpdateOrgEntitlementsDto,
  ) {
    return this.entitlementsService.updateOrganizationEntitlements(orgId, user.sub, dto);
  }
}
