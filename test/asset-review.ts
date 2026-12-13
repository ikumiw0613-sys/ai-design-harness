import type { AssetReview } from "../src/pipeline/schema.js";

export function ownAsset(id: string, sha256: string): AssetReview {
  return { id, sha256, origin: "own", thirdParty: "none", termsStatus: "not-applicable", license: "unknown",
    purpose: "local-gallery-implementation", localUse: "allowed", externalAI: "allowed", decision: "use" };
}
