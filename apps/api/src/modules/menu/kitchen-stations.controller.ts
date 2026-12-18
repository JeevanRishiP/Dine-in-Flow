import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query,
  ParseUUIDPipe, HttpCode, HttpStatus,
} from '@nestjs/common';
import { MenuService } from './menu.service.js';
import { Require } from '../../common/decorators/auth.decorators.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { RequireFeature } from '../entitlements/require-feature.decorator.js';
import { resolveScopedOutletId } from '../../common/utils/outlet-scope.utils.js';
import { Permission, FeatureKey } from '@dineflow/contracts';
import type { StaffJwtPayload } from '../auth/token.service.js';
import {
  CreateKitchenStationDto,
  UpdateKitchenStationDto,
  KitchenStationsQueryDto,
} from './menu.dto.js';

/**
 * Kitchen Stations Controller — multi-station KDS configuration & read API.
 * Strictly tenant-scoped (RLS) and DB-driven; zero hardcoded station names.
 */
@Controller('console/kitchen-stations')
export class KitchenStationsController {
  constructor(private readonly menuService: MenuService) {}

  /**
   * Lists kitchen stations for an outlet. Readable by KITCHEN/CAPTAIN/MANAGER/OWNER.
   * Returns [] if none configured or if MULTI_STATION_KDS feature is disabled.
   */
  @Get()
  @Require(Permission.ORDER_READ)
  listStations(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: KitchenStationsQueryDto,
  ) {
    const scopedOutlet = resolveScopedOutletId(user.outletId, query.outlet_id);
    return this.menuService.listKitchenStations(
      user.org,
      scopedOutlet,
      Boolean(query.include_inactive),
    );
  }

  /** Creates a new DB kitchen station for an outlet (Owner/Manager, MULTI_STATION_KDS gated). */
  @Post()
  @Require(Permission.MENU_WRITE)
  @RequireFeature(FeatureKey.MULTI_STATION_KDS)
  @HttpCode(HttpStatus.CREATED)
  createStation(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: CreateKitchenStationDto,
  ) {
    return this.menuService.createKitchenStation(user.org, dto, user.sub, user.outletId);
  }

  /** Updates kitchen station name, code, color, order, or active status. */
  @Patch(':id')
  @Require(Permission.MENU_WRITE)
  @RequireFeature(FeatureKey.MULTI_STATION_KDS)
  updateStation(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateKitchenStationDto,
  ) {
    return this.menuService.updateKitchenStation(user.org, id, dto, user.sub, user.outletId);
  }

  /** Removes a kitchen station cleanly while unassigning linked menu items. */
  @Delete(':id')
  @Require(Permission.MENU_WRITE)
  @RequireFeature(FeatureKey.MULTI_STATION_KDS)
  deleteStation(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.menuService.deleteKitchenStation(user.org, id, user.sub, user.outletId);
  }
}
