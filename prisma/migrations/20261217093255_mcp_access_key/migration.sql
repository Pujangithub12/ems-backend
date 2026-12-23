-- CreateTable
CREATE TABLE "mcp_access_key" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "name" VARCHAR NOT NULL,
    "keyHash" VARCHAR NOT NULL,
    "keyPrefix" VARCHAR NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "mcp_access_key_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_access_key_keyHash_key" ON "mcp_access_key"("keyHash");

-- CreateIndex
CREATE INDEX "mcp_access_key_userId_idx" ON "mcp_access_key"("userId");

-- AddForeignKey
ALTER TABLE "mcp_access_key" ADD CONSTRAINT "mcp_access_key_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
