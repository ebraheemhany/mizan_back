-- AlterTable
ALTER TABLE "users" ADD COLUMN     "calendarToken" TEXT;

-- CreateTable
CREATE TABLE "platform_notices" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "platform_notices_key_key" ON "platform_notices"("key");

-- CreateIndex
CREATE UNIQUE INDEX "users_calendarToken_key" ON "users"("calendarToken");
