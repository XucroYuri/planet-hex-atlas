// Level-of-detail tiers for city tiles. Rpx is the hex radius in CSS pixels.

const LOD = Object.freeze({ FAR: "far", MID: "mid", NEAR: "near", CLOSE: "close" });

/** The LOD tier for a hex radius in css px. */
export function lodFor(Rpx) {
  return Rpx < 10 ? LOD.FAR : Rpx < 22 ? LOD.MID : Rpx < 44 ? LOD.NEAR : LOD.CLOSE;
}
