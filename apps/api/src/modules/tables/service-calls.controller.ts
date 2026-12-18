import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Permission } from '@dineflow/contracts';
import {
  CurrentUser,
  Require,
  type CustomerJwtPayload,
  type GuestSessionJwtPayload,
  type StaffJwtPayload,
} from '../../common/decorators/auth.decorators.js';
import { toCustomerAccessScope } from '../../common/utils/ownership.utils.js';
import {
  CreateServiceCallDto,
  CustomerServiceCallsQueryDto,
  ServiceCallsQueryDto,
} from './service-calls.dto.js';
import { ServiceCallsService } from './service-calls.service.js';

@Controller('customer/session')
export class CustomerServiceCallsController {
  constructor(
    @Inject(ServiceCallsService) private readonly serviceCallsService: ServiceCallsService,
  ) {}

  @Post('service-call')
  @Require(Permission.GUEST_SESSION)
  @HttpCode(HttpStatus.CREATED)
  createServiceCall(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Body() dto: CreateServiceCallDto,
  ) {
    return this.serviceCallsService.createServiceCall(
      user.org,
      dto,
      user.sub,
      toCustomerAccessScope(user),
    );
  }
}

@Controller('customer/tables/service-calls')
export class CustomerTableServiceCallsController {
  constructor(
    @Inject(ServiceCallsService) private readonly serviceCallsService: ServiceCallsService,
  ) {}

  @Get()
  @Require(Permission.GUEST_SESSION)
  listCustomerServiceCalls(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Query() query: CustomerServiceCallsQueryDto,
  ) {
    return this.serviceCallsService.listCustomerServiceCalls(
      user.org,
      toCustomerAccessScope(user),
      query,
    );
  }

  @Post(':callId/cancel')
  @Require(Permission.GUEST_SESSION)
  @HttpCode(HttpStatus.OK)
  cancelServiceCall(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Param('callId', ParseUUIDPipe) callId: string,
  ) {
    return this.serviceCallsService.cancelServiceCall(
      user.org,
      callId,
      toCustomerAccessScope(user),
    );
  }

  @Post(':callId/recall')
  @Require(Permission.GUEST_SESSION)
  @HttpCode(HttpStatus.OK)
  recallServiceCall(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Param('callId', ParseUUIDPipe) callId: string,
  ) {
    return this.serviceCallsService.recallServiceCall(
      user.org,
      callId,
      toCustomerAccessScope(user),
    );
  }
}

@Controller('console/service-calls')
export class ConsoleServiceCallsController {
  constructor(
    @Inject(ServiceCallsService) private readonly serviceCallsService: ServiceCallsService,
  ) {}

  @Get()
  @Require(Permission.TABLE_READ)
  listServiceCalls(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: ServiceCallsQueryDto,
  ) {
    return this.serviceCallsService.listServiceCalls(user.org, user.outletId, query);
  }

  @Post(':id/acknowledge')
  @Require(Permission.TABLE_FLOOR_OPS)
  acknowledgeServiceCall(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
  ) {
    return this.serviceCallsService.acknowledgeServiceCall(user.org, id, user.sub, user.outletId);
  }

  @Patch(':id/acknowledge')
  @Require(Permission.TABLE_FLOOR_OPS)
  patchAcknowledgeServiceCall(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
  ) {
    return this.serviceCallsService.acknowledgeServiceCall(user.org, id, user.sub, user.outletId);
  }

  @Post(':id/unclaim')
  @Require(Permission.TABLE_FLOOR_OPS)
  @HttpCode(HttpStatus.OK)
  unclaimServiceCall(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
  ) {
    return this.serviceCallsService.unclaimServiceCall(
      user.org,
      id,
      user.sub,
      user.outletId,
      user.role,
    );
  }

  @Post(':id/resolve')
  @Require(Permission.TABLE_FLOOR_OPS)
  resolveServiceCall(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
  ) {
    return this.serviceCallsService.resolveServiceCall(user.org, id, user.sub, user.outletId);
  }
}

@Controller('console/tables/service-calls')
export class ConsoleTableServiceCallsController {
  constructor(
    @Inject(ServiceCallsService) private readonly serviceCallsService: ServiceCallsService,
  ) {}

  @Post(':callId/acknowledge')
  @Require(Permission.TABLE_FLOOR_OPS)
  @HttpCode(HttpStatus.OK)
  acknowledgeServiceCall(
    @CurrentUser() user: StaffJwtPayload,
    @Param('callId', ParseUUIDPipe) callId: string,
  ) {
    return this.serviceCallsService.acknowledgeServiceCall(
      user.org,
      callId,
      user.sub,
      user.outletId,
    );
  }

  @Patch(':callId/acknowledge')
  @Require(Permission.TABLE_FLOOR_OPS)
  patchAcknowledgeServiceCall(
    @CurrentUser() user: StaffJwtPayload,
    @Param('callId', ParseUUIDPipe) callId: string,
  ) {
    return this.serviceCallsService.acknowledgeServiceCall(
      user.org,
      callId,
      user.sub,
      user.outletId,
    );
  }

  @Post(':callId/unclaim')
  @Require(Permission.TABLE_FLOOR_OPS)
  @HttpCode(HttpStatus.OK)
  unclaimServiceCall(
    @CurrentUser() user: StaffJwtPayload,
    @Param('callId', ParseUUIDPipe) callId: string,
  ) {
    return this.serviceCallsService.unclaimServiceCall(
      user.org,
      callId,
      user.sub,
      user.outletId,
      user.role,
    );
  }

  @Post(':callId/resolve')
  @Require(Permission.TABLE_FLOOR_OPS)
  @HttpCode(HttpStatus.OK)
  resolveServiceCall(
    @CurrentUser() user: StaffJwtPayload,
    @Param('callId', ParseUUIDPipe) callId: string,
  ) {
    return this.serviceCallsService.resolveServiceCall(user.org, callId, user.sub, user.outletId);
  }
}
