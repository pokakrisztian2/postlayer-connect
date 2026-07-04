import { NotApprovedYetError } from "../../lib/errors.js";

/**
 * The exact submission each gated platform requires before Designpulse's own
 * app may publish on behalf of customers. Surfaced verbatim in the typed
 * NotApprovedYetError so Chris knows precisely what to file.
 */
export const SUBMISSION_NOTES: Record<string, string> = {
  instagram:
    "Submit for Meta App Review: request advanced access for instagram_content_publish, " +
    "instagram_basic, pages_show_list, pages_read_engagement, business_management, " +
    "instagram_manage_insights + complete Business Verification. Then set INSTAGRAM_APP_APPROVED=true. " +
    "Console: https://developers.facebook.com/apps",
  tiktok:
    "Apply for the TikTok Content Posting API and pass the audit (direct-post scope video.publish), " +
    "plus URL-ownership verification for PULL_FROM_URL. Then set TIKTOK_APP_APPROVED=true. " +
    "Console: https://developers.tiktok.com/apps",
  youtube:
    "Complete Google OAuth verification (YouTube Data API v3 scopes incl. youtube.upload) + a security " +
    "assessment for sensitive scopes, and request a quota increase (a default upload quota allows ~6 " +
    "uploads/day). Then set YOUTUBE_APP_APPROVED=true. Console: https://console.cloud.google.com/apis/credentials",
};

/** Throw NotApprovedYetError unless the platform's approval flag env is "true". */
export function assertApproved(platform: "instagram" | "tiktok" | "youtube", flag: string | undefined): void {
  if (flag === "true") return;
  throw new NotApprovedYetError(platform, SUBMISSION_NOTES[platform]);
}
