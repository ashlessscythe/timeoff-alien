-- CreateTable
CREATE TABLE "bulk_adjustment_batches" (
    "id" SERIAL NOT NULL,
    "company_id" INTEGER NOT NULL,
    "admin_user_id" INTEGER,
    "reason" TEXT,
    "year" INTEGER NOT NULL,
    "params" JSONB NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'applied',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reverted_at" TIMESTAMPTZ(6),
    "reverted_by_user_id" INTEGER,

    CONSTRAINT "bulk_adjustment_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulk_adjustment_items" (
    "id" SERIAL NOT NULL,
    "batch_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "field" VARCHAR(30) NOT NULL,
    "before" DOUBLE PRECISION NOT NULL,
    "after" DOUBLE PRECISION NOT NULL,
    "row_existed" BOOLEAN NOT NULL DEFAULT true,
    "reverted_at" TIMESTAMPTZ(6),

    CONSTRAINT "bulk_adjustment_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bulk_adjustment_batches_company_created" ON "bulk_adjustment_batches"("company_id", "created_at");

-- CreateIndex
CREATE INDEX "bulk_adjustment_items_batch_id" ON "bulk_adjustment_items"("batch_id");

-- CreateIndex
CREATE INDEX "bulk_adjustment_items_user_id" ON "bulk_adjustment_items"("user_id");

-- AddForeignKey
ALTER TABLE "bulk_adjustment_batches" ADD CONSTRAINT "bulk_adjustment_batches_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_adjustment_batches" ADD CONSTRAINT "bulk_adjustment_batches_admin_user_id_fkey" FOREIGN KEY ("admin_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_adjustment_batches" ADD CONSTRAINT "bulk_adjustment_batches_reverted_by_user_id_fkey" FOREIGN KEY ("reverted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_adjustment_items" ADD CONSTRAINT "bulk_adjustment_items_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "bulk_adjustment_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_adjustment_items" ADD CONSTRAINT "bulk_adjustment_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

