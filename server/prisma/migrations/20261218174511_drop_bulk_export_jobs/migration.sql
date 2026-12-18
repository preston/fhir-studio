/*
  Warnings:

  - You are about to drop the `bulk_export_jobs` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "bulk_export_jobs" DROP CONSTRAINT "bulk_export_jobs_sandbox_id_fkey";

-- DropTable
DROP TABLE "bulk_export_jobs";
