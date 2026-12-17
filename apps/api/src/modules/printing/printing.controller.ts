import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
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
import { PrintingService } from './printing.service.js';
import {
  AckPrintJobDto,
  CreatePrinterProfileDto,
  GenerateKotPrintJobDto,
  GenerateReceiptPrintJobDto,
  GenerateZReportPrintJobDto,
  ListPrintersQueryDto,
  ListPrintJobsQueryDto,
  PendingPrintJobsQueryDto,
  UpdatePrinterProfileDto,
} from './printing.dto.js';

/**
 * Thermal Print Bridge Controller
 * Strictly enforces tenant isolation (RLS), default-deny RBAC, and
 * FeatureKey.THERMAL_PRINT_BRIDGE entitlement. Zero outbound hardware calls.
 */
@Controller('console')
@RequireFeature(FeatureKey.THERMAL_PRINT_BRIDGE)
export class PrintingController {
  constructor(private readonly printingService: PrintingService) {}

  // ─── Printer Profiles ──────────────────────────────────────────────────────

  @Get('printers')
  @Require(Permission.ORDER_READ)
  listPrinters(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: ListPrintersQueryDto,
  ) {
    return this.printingService.listPrinters(
      user.org,
      query,
      user.outletId ?? undefined,
    );
  }

  @Post('printers')
  @Require(Permission.TENANT_MANAGE)
  @HttpCode(HttpStatus.CREATED)
  createPrinter(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: CreatePrinterProfileDto,
  ) {
    return this.printingService.createPrinter(
      user.org,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  @Patch('printers/:id')
  @Require(Permission.TENANT_MANAGE)
  updatePrinter(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePrinterProfileDto,
  ) {
    return this.printingService.updatePrinter(
      user.org,
      id,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  @Delete('printers/:id')
  @Require(Permission.TENANT_MANAGE)
  deletePrinter(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.printingService.deletePrinter(
      user.org,
      id,
      user.sub,
      user.outletId ?? undefined,
    );
  }

  // ─── Print Job Generation & Pull-Bridge Queue (static paths before :id) ───

  @Get('print-jobs')
  @Require(Permission.ORDER_READ)
  listPrintJobs(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: ListPrintJobsQueryDto,
  ) {
    return this.printingService.listPrintJobs(
      user.org,
      query,
      user.outletId ?? undefined,
    );
  }

  @Get('print-jobs/pending')
  @Require(Permission.ORDER_READ)
  claimPendingJobs(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: PendingPrintJobsQueryDto,
  ) {
    return this.printingService.claimPendingJobs(
      user.org,
      query,
      user.outletId ?? undefined,
    );
  }

  @Post('print-jobs/receipt')
  @Require(Permission.PAYMENT_READ)
  @HttpCode(HttpStatus.CREATED)
  generateReceipt(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: GenerateReceiptPrintJobDto,
  ) {
    return this.printingService.generateReceiptPrintJob(
      user.org,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  @Post('print-jobs/kot')
  @Require(Permission.ORDER_READ)
  @HttpCode(HttpStatus.CREATED)
  generateKot(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: GenerateKotPrintJobDto,
  ) {
    return this.printingService.generateKotPrintJob(
      user.org,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  @Post('print-jobs/z-report')
  @Require(Permission.REPORT_READ)
  @HttpCode(HttpStatus.CREATED)
  generateZReport(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: GenerateZReportPrintJobDto,
  ) {
    return this.printingService.generateZReportPrintJob(
      user.org,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  @Post('print-jobs/:id/queue')
  @Require(Permission.ORDER_READ)
  @HttpCode(HttpStatus.OK)
  queueJobForBridge(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.printingService.queueJobForBridge(
      user.org,
      id,
      user.sub,
      user.outletId ?? undefined,
    );
  }

  @Post('print-jobs/:id/ack')
  @Require(Permission.ORDER_READ)
  @HttpCode(HttpStatus.OK)
  ackPrintJob(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AckPrintJobDto,
  ) {
    return this.printingService.ackPrintJob(
      user.org,
      id,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }
}
