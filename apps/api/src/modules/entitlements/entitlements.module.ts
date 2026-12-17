import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  ConsoleEntitlementsController,
  PlatformEntitlementsController,
  PublicOutletConfigController,
} from './entitlements.controller.js';
import { EntitlementsService } from './entitlements.service.js';
import { FeatureGuard } from './feature.guard.js';

@Global()
@Module({
  controllers: [
    ConsoleEntitlementsController,
    PublicOutletConfigController,
    PlatformEntitlementsController,
  ],
  providers: [
    EntitlementsService,
    {
      provide: APP_GUARD,
      useClass: FeatureGuard,
    },
  ],
  exports: [EntitlementsService],
})
export class EntitlementsModule {}
