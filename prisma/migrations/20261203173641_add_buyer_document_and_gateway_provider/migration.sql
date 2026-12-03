-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "buyer_document" VARCHAR(14),
ADD COLUMN     "gateway_provider" VARCHAR(32);
