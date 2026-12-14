import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Tenant } from '../../entities/tenant.entity';
import { TenantProvider } from '../../entities/tenant-provider.entity';
import { Wallet, WalletMember } from '../../entities/wallet.entity';
import { WalletSettings, WalletSettingsAudit } from '../../entities/wallet-settings.entity';
import { WalletOwnerIntent } from '../../entities/wallet-owner-intent.entity';
import { WalletOverride, WalletOverrideAudit } from '../../entities/wallet-override.entity';
import { ProxyModule } from '../proxy/proxy.module';
import { WalletConsoleController } from './wallet-console.controller';
import { WalletConsoleService } from './wallet-console.service';
import { WalletOverridesService } from './wallet-overrides.service';
import { DecisionLedgerService } from './decision-ledger.service';
import { QuotaBoardService } from './quota-board.service';
import { BudgetDailyService } from './budget-daily.service';
import { PublicQuotaController } from './public-quota.controller';
import { PublicQuotaService } from './public-quota.service';
import { AdmissionMonitorService } from './admission-monitor.service';

/**
 * Wallet console module (RET-720): owner-only settings + quota board +
 * daily budgets. Nothing here sits on the gateway hot path — the quota board
 * only READS the live quota feed the poller already maintains.
 *
 * Also hosts the PUBLIC always-served quota surface (ret500-nodupe):
 * `GET /quota.json` + the `/quota` page's feed — read-only, no auth, the
 * console's own numbers mirrored for parked wallets too.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Tenant,
      TenantProvider,
      Wallet,
      WalletMember,
      WalletSettings,
      WalletSettingsAudit,
      WalletOwnerIntent,
      WalletOverride,
      WalletOverrideAudit,
    ]),
    ProxyModule,
  ],
  controllers: [WalletConsoleController, PublicQuotaController],
  providers: [
    WalletConsoleService,
    WalletOverridesService,
    DecisionLedgerService,
    QuotaBoardService,
    BudgetDailyService,
    PublicQuotaService,
    AdmissionMonitorService,
  ],
  exports: [WalletConsoleService, WalletOverridesService],
})
export class WalletConsoleModule {}
