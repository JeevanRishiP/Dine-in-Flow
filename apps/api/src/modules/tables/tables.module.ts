import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { TablesService } from './tables.service.js';
import {
  ConsoleTablesController,
  CustomerSessionController,
  PublicSessionsController,
  PublicTablesController,
} from './tables.controller.js';
import { ServiceCallsService } from './service-calls.service.js';
import {
  ConsoleServiceCallsController,
  ConsoleTableServiceCallsController,
  CustomerServiceCallsController,
  CustomerTableServiceCallsController,
} from './service-calls.controller.js';

@Module({
  imports: [AuthModule],
  providers: [TablesService, ServiceCallsService],
  controllers: [
    ConsoleTablesController,
    PublicSessionsController,
    PublicTablesController,
    CustomerSessionController,
    CustomerServiceCallsController,
    CustomerTableServiceCallsController,
    ConsoleServiceCallsController,
    ConsoleTableServiceCallsController,
  ],
  exports: [TablesService, ServiceCallsService],
})
export class TablesModule {}

