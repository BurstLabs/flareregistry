-- Chain-read role addresses and registered epoch of a confirmed registration (see model ProviderAddress).
ALTER TABLE "ProviderAddress"
  ADD COLUMN "entityIdentity" TEXT,
  ADD COLUMN "entitySubmit" TEXT,
  ADD COLUMN "entitySubmitSignatures" TEXT,
  ADD COLUMN "entitySigningPolicy" TEXT,
  ADD COLUMN "entityDelegation" TEXT,
  ADD COLUMN "entityRegisteredEpoch" INTEGER;
