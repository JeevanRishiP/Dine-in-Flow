import {
  Controller, Get, Post, Put, Patch, Delete, Body, Param, Query,
  ParseUUIDPipe, HttpCode, HttpStatus,
} from '@nestjs/common';
import { MenuService } from './menu.service.js';
import { Require } from '../../common/decorators/auth.decorators.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { Permission } from '@dineflow/contracts';
import type { StaffJwtPayload } from '../auth/token.service.js';
import {
  CreateCategoryDto,
  UpdateCategoryDto,
  CreateMenuItemDto,
  UpdateMenuItemDto,
  SetComboComponentsDto,
  UploadMenuPhotoDto,
  StockUpdateDto,
  CreateModifierGroupDto,
  UpdateModifierGroupDto,
  CreateModifierDto,
  UpdateModifierDto,
  ModifierGroupQueryDto,
  MenuQueryDto,
} from './menu.dto.js';

/**
 * Console Menu Controller — requires staff authentication.
 * All paths under /v1/console/menu.
 * Reference: ARCH §13
 */
@Controller('console/menu')
export class ConsoleMenuController {
  constructor(private readonly menuService: MenuService) {}

  @Get()
  @Require(Permission.MENU_READ)
  getConsoleMenu(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: MenuQueryDto,
  ) {
    return this.menuService.getConsoleMenu(user.org, query);
  }

  // ─── Categories ─────────────────────────────────────────────────────────────

  @Get('categories')
  @Require(Permission.MENU_READ)
  getCategories(
    @CurrentUser() user: StaffJwtPayload,
    @Query('outlet_id') outletId?: string,
  ) {
    return this.menuService.getCategories(user.org, outletId);
  }

  @Post('categories')
  @Require(Permission.MENU_WRITE)
  @HttpCode(HttpStatus.CREATED)
  createCategory(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: CreateCategoryDto,
  ) {
    return this.menuService.createCategory(user.org, dto, user.sub);
  }

  @Patch('categories/:id')
  @Require(Permission.MENU_WRITE)
  updateCategory(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryDto,
  ) {
    return this.menuService.updateCategory(user.org, id, dto, user.sub);
  }

  @Delete('categories/:id')
  @Require(Permission.MENU_WRITE)
  deleteCategory(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.menuService.deleteCategory(user.org, id, user.sub);
  }

  // ─── Menu Items ──────────────────────────────────────────────────────────────

  @Get('items')
  @Require(Permission.MENU_READ)
  getItems(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: MenuQueryDto,
  ) {
    return this.menuService.getItems(user.org, query);
  }

  @Post('items')
  @Require(Permission.MENU_WRITE)
  @HttpCode(HttpStatus.CREATED)
  createItem(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: CreateMenuItemDto,
  ) {
    return this.menuService.createItem(user.org, dto, user.sub);
  }

  @Patch('items/:id')
  @Require(Permission.MENU_WRITE)
  updateItem(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMenuItemDto,
  ) {
    return this.menuService.updateItem(user.org, id, dto, user.sub);
  }

  @Put('items/:id/combo-components')
  @Require(Permission.MENU_WRITE)
  setComboComponents(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetComboComponentsDto,
  ) {
    return this.menuService.setComboComponents(user.org, id, dto, user.sub);
  }

  /**
   * Stock toggle — available to KITCHEN and WAITER roles (stock:update permission).
   * Reference: ARCH §17
   */
  @Patch('items/:id/stock')
  @Require(Permission.STOCK_UPDATE)
  updateStock(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StockUpdateDto,
  ) {
    return this.menuService.updateStock(user.org, id, dto, user.sub);
  }

  // ─── Modifier Groups ─────────────────────────────────────────────────────────

  @Get('modifier-groups')
  @Require(Permission.MENU_READ)
  listModifierGroups(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: ModifierGroupQueryDto,
  ) {
    return this.menuService.listModifierGroups(user.org, query.outlet_id);
  }

  @Get('modifier-groups/:id')
  @Require(Permission.MENU_READ)
  getModifierGroup(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.menuService.getModifierGroup(user.org, id);
  }

  @Post('modifier-groups')
  @Require(Permission.MENU_WRITE)
  @HttpCode(HttpStatus.CREATED)
  createModifierGroup(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: CreateModifierGroupDto,
  ) {
    return this.menuService.createModifierGroup(user.org, dto, user.sub);
  }

  @Patch('modifier-groups/:id')
  @Require(Permission.MENU_WRITE)
  updateModifierGroup(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateModifierGroupDto,
  ) {
    return this.menuService.updateModifierGroup(user.org, id, dto, user.sub);
  }

  @Delete('modifier-groups/:id')
  @Require(Permission.MENU_WRITE)
  deleteModifierGroup(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.menuService.deleteModifierGroup(user.org, id, user.sub);
  }

  @Post('modifiers')
  @Require(Permission.MENU_WRITE)
  @HttpCode(HttpStatus.CREATED)
  createModifier(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: CreateModifierDto,
  ) {
    return this.menuService.createModifier(user.org, dto, user.sub);
  }

  @Patch('modifiers/:id')
  @Require(Permission.MENU_WRITE)
  updateModifier(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateModifierDto,
  ) {
    return this.menuService.updateModifier(user.org, id, dto, user.sub);
  }

  @Delete('modifiers/:id')
  @Require(Permission.MENU_WRITE)
  deleteModifier(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.menuService.deleteModifier(user.org, id, user.sub);
  }

  @Post('items/:itemId/modifier-groups/:groupId')
  @Require(Permission.MENU_WRITE)
  @HttpCode(HttpStatus.CREATED)
  attachModifierGroup(
    @CurrentUser() user: StaffJwtPayload,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Query('sort_order') sortOrder = '0',
  ) {
    return this.menuService.attachModifierGroup(
      user.org, itemId, groupId, parseInt(sortOrder, 10), user.sub,
    );
  }

  @Delete('items/:itemId/modifier-groups/:groupId')
  @Require(Permission.MENU_WRITE)
  detachModifierGroup(
    @CurrentUser() user: StaffJwtPayload,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
  ) {
    return this.menuService.detachModifierGroup(user.org, itemId, groupId, user.sub);
  }

  // ─── Presigned upload ────────────────────────────────────────────────────────

  @Post('items/:id/media/upload-url')
  @Require(Permission.MENU_WRITE)
  getUploadUrl(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { content_type: string; media_type: 'IMAGE' | 'VIDEO' },
  ) {
    return this.menuService.getPresignedUploadUrl(user.org, id, body.content_type, body.media_type, user.sub);
  }

  /**
   * Direct food photo upload (Owner & Manager) — validates magic bytes & encodes to WebP.
   */
  @Post('items/:id/photo')
  @Require(Permission.MENU_WRITE)
  uploadItemPhoto(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UploadMenuPhotoDto,
  ) {
    return this.menuService.uploadItemPhoto(user.org, id, dto.data_url, user.sub);
  }

  @Delete('items/:id/photo')
  @Require(Permission.MENU_WRITE)
  clearItemPhoto(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.menuService.clearItemPhoto(user.org, id, user.sub);
  }
}
