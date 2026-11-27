-- CreateTable
CREATE TABLE IF NOT EXISTS "MandatoryPatrolConfig" (
    "id" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL DEFAULT 1,
    "requiredTime" TEXT NOT NULL,
    "windowBefore" INTEGER NOT NULL DEFAULT 15,
    "windowAfter" INTEGER NOT NULL DEFAULT 15,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MandatoryPatrolConfig_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "MandatoryPatrolConfig_shiftId_sequence_key" ON "MandatoryPatrolConfig"("shiftId", "sequence");
CREATE INDEX IF NOT EXISTS "MandatoryPatrolConfig_shiftId_idx" ON "MandatoryPatrolConfig"("shiftId");

-- AddForeignKey
ALTER TABLE "MandatoryPatrolConfig" ADD CONSTRAINT "MandatoryPatrolConfig_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "Shift"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable MandatoryPatrolInstance: Add configId
ALTER TABLE "MandatoryPatrolInstance" ADD COLUMN IF NOT EXISTS "configId" TEXT;
CREATE INDEX IF NOT EXISTS "MandatoryPatrolInstance_configId_idx" ON "MandatoryPatrolInstance"("configId");
ALTER TABLE "MandatoryPatrolInstance" ADD CONSTRAINT "MandatoryPatrolInstance_configId_fkey" FOREIGN KEY ("configId") REFERENCES "MandatoryPatrolConfig"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill data from Shift to MandatoryPatrolConfig (backward compatibility)
-- 1. Sequence 1
INSERT INTO "MandatoryPatrolConfig" ("id", "shiftId", "sequence", "requiredTime", "windowBefore", "windowAfter", "createdAt", "updatedAt")
SELECT 
    'mpc_1_' || s.id,
    s.id,
    1,
    s."mandatoryPatrol1Time",
    COALESCE(s."mandatoryPatrol1WindowBefore", 15),
    COALESCE(s."mandatoryPatrol1WindowAfter", 15),
    s."createdAt",
    s."updatedAt"
FROM "Shift" s
WHERE s."mandatoryPatrol1Time" IS NOT NULL AND TRIM(s."mandatoryPatrol1Time") <> ''
ON CONFLICT ("shiftId", "sequence") DO NOTHING;

-- 2. Sequence 2
INSERT INTO "MandatoryPatrolConfig" ("id", "shiftId", "sequence", "requiredTime", "windowBefore", "windowAfter", "createdAt", "updatedAt")
SELECT 
    'mpc_2_' || s.id,
    s.id,
    2,
    s."mandatoryPatrol2Time",
    COALESCE(s."mandatoryPatrol2WindowBefore", 15),
    COALESCE(s."mandatoryPatrol2WindowAfter", 15),
    s."createdAt",
    s."updatedAt"
FROM "Shift" s
WHERE s."mandatoryPatrol2Time" IS NOT NULL AND TRIM(s."mandatoryPatrol2Time") <> ''
ON CONFLICT ("shiftId", "sequence") DO NOTHING;

-- Backfill configId on existing MandatoryPatrolInstance rows
UPDATE "MandatoryPatrolInstance" mpi
SET "configId" = mpc.id
FROM "MandatoryPatrolConfig" mpc
WHERE mpi."shiftId" = mpc."shiftId" 
  AND mpi."sequence" = mpc."sequence"
  AND mpi."configId" IS NULL;
