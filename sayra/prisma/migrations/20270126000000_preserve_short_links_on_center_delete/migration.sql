-- Preserve ShortLink and ShortLinkCampaign records when a GamingCenter is hard-deleted
-- by switching ON DELETE CASCADE to ON DELETE SET NULL on their nullable gamingCenterId foreign keys.

ALTER TABLE "ShortLink"
  DROP CONSTRAINT "ShortLink_gamingCenterId_fkey",
  ADD CONSTRAINT "ShortLink_gamingCenterId_fkey"
    FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ShortLinkCampaign"
  DROP CONSTRAINT "ShortLinkCampaign_gamingCenterId_fkey",
  ADD CONSTRAINT "ShortLinkCampaign_gamingCenterId_fkey"
    FOREIGN KEY ("gamingCenterId") REFERENCES "GamingCenter"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
