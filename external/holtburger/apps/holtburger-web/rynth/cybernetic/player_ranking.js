// Local route priorities. Each value affects eligible routes only.
export const priorities = Object.freeze({
  peer: 80,
  smaller: 52,
  newShop: 47,
  revisit: 40,
  frontier: 20,
  repeatPenalty: 30,
  distanceCost: 0.25
});
