-- 2026-06-26 — Chiến dịch gửi hàng loạt từ Tệp khách hàng (bản Community).
-- Trước đây 2 nút "Tạo campain từ tệp này" / "Tạo Mục tiêu từ tệp này" trỏ vào
-- engine Mục tiêu của bản Extension → bản Community bấm không có phản ứng.
-- 2 bảng dưới đây là nơi lưu chiến dịch + tiến độ từng khách cho runner core.
-- Additive, không sửa bảng có sẵn → an toàn áp prod đang chạy.
CREATE TABLE IF NOT EXISTS "outreach_campaigns" (
    "id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "customer_list_id" TEXT NOT NULL,
    "zalo_account_id" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "message" TEXT NOT NULL,
    "delay_seconds" INTEGER NOT NULL DEFAULT 30,
    "status" VARCHAR(20) NOT NULL DEFAULT 'running',
    "total_targets" INTEGER NOT NULL DEFAULT 0,
    "sent_count" INTEGER NOT NULL DEFAULT 0,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "finished_at" TIMESTAMP(3),
    CONSTRAINT "outreach_campaigns_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "outreach_campaigns_org_id_customer_list_id_created_at_idx"
    ON "outreach_campaigns" ("org_id", "customer_list_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "outreach_campaigns_org_id_status_idx"
    ON "outreach_campaigns" ("org_id", "status");

CREATE TABLE IF NOT EXISTS "outreach_campaign_targets" (
    "id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "contact_id" TEXT,
    "phone" TEXT,
    "name" TEXT,
    "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
    "error_code" TEXT,
    "error_detail" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "processed_at" TIMESTAMP(3),
    CONSTRAINT "outreach_campaign_targets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "outreach_campaign_targets_campaign_id_entry_id_key"
    ON "outreach_campaign_targets" ("campaign_id", "entry_id");
CREATE INDEX IF NOT EXISTS "outreach_campaign_targets_campaign_id_status_idx"
    ON "outreach_campaign_targets" ("campaign_id", "status");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'outreach_campaign_targets_campaign_id_fkey'
  ) THEN
    ALTER TABLE "outreach_campaign_targets"
      ADD CONSTRAINT "outreach_campaign_targets_campaign_id_fkey"
      FOREIGN KEY ("campaign_id") REFERENCES "outreach_campaigns"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
