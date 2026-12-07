-- Handovers of a delegation address from one provider identity to another (see model ProviderSuccession).
CREATE TABLE "ProviderSuccession" (
    "id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "fromIdentity" TEXT NOT NULL,
    "toIdentity" TEXT NOT NULL,
    "delegationAddress" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL,
    "blockNumber" INTEGER NOT NULL,
    "txHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderSuccession_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ProviderSuccession_network_delegationAddress_idx" ON "ProviderSuccession"("network", "delegationAddress");

CREATE UNIQUE INDEX "ProviderSuccession_network_fromIdentity_toIdentity_delegationAddress_key" ON "ProviderSuccession"("network", "fromIdentity", "toIdentity", "delegationAddress");
