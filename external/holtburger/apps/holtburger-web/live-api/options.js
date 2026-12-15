import { invalid } from "./contract.mjs";

// CharacterOption in holtburger-common/src/character.rs, with the word
// and mask from holtburger-world/src/player/types.rs::character_option_mask.
// Ordinals passed to SessionHandle are not the bit indexes in the two words.
const options = {
  AutoRepeatAttacks: [0x00, 1, 0x00000002],
  IgnoreAllegianceRequests: [0x01, 1, 0x00000004],
  IgnoreFellowshipRequests: [0x02, 1, 0x00000008],
  IgnoreAllTradeRequests: [0x03, 1, 0x00020000],
  DisableMostWeatherEffects: [0x04, 1, 0x00010000],
  AlwaysDaylightOutdoors: [0x05, 2, 0x00000001],
  LetOtherPlayersGiveYouItems: [0x06, 1, 0x00000040],
  KeepCombatTargetsInView: [0x07, 1, 0x00000080],
  Display3dTooltips: [0x08, 1, 0x00000100],
  AttemptToDeceiveOtherPlayers: [0x09, 1, 0x00000200],
  RunAsDefaultMovement: [0x0A, 1, 0x00000400],
  StayInChatModeAfterSendingMessage: [0x0B, 1, 0x00000800],
  AdvancedCombatInterface: [0x0C, 1, 0x00001000],
  AutoTarget: [0x0D, 1, 0x00002000],
  VividTargetingIndicator: [0x0E, 1, 0x00008000],
  ShareFellowshipExpAndLuminance: [0x0F, 1, 0x00040000],
  AcceptCorpseLootingPermissions: [0x10, 1, 0x00080000],
  ShareFellowshipLoot: [0x11, 1, 0x00100000],
  AutomaticallyAcceptFellowshipRequests: [0x12, 1, 0x20000000],
  SideBySideVitals: [0x13, 1, 0x00200000],
  ShowCoordinatesByTheRadar: [0x14, 1, 0x00400000],
  DisplaySpellDurations: [0x15, 1, 0x00800000],
  DisableHouseRestrictionEffects: [0x16, 1, 0x02000000],
  DragItemToPlayerOpensTrade: [0x17, 1, 0x04000000],
  ShowAllegianceLogons: [0x18, 1, 0x08000000],
  UseChargeAttack: [0x19, 1, 0x10000000],
  UseCraftingChanceOfSuccessDialog: [0x1A, 1, 0x80000000],
  ListenToAllegianceChat: [0x1B, 1, 0x40000000],
  AllowOthersToSeeYourDateOfBirth: [0x1C, 2, 0x00000002],
  AllowOthersToSeeYourAge: [0x1D, 2, 0x00000020],
  AllowOthersToSeeYourChessRank: [0x1E, 2, 0x00000004],
  AllowOthersToSeeYourFishingSkill: [0x1F, 2, 0x00000008],
  AllowOthersToSeeYourNumberOfDeaths: [0x20, 2, 0x00000010],
  DisplayTimestamps: [0x21, 2, 0x00000040],
  SalvageMultipleMaterialsAtOnce: [0x22, 2, 0x00000080],
  ListenToGeneralChat: [0x23, 2, 0x00000100],
  ListenToTradeChat: [0x24, 2, 0x00000200],
  ListenToLFGChat: [0x25, 2, 0x00000400],
  ListenToRoleplayChat: [0x26, 2, 0x00000800],
  AppearOffline: [0x27, 2, 0x00001000],
  AllowOthersToSeeYourNumberOfTitles: [0x28, 2, 0x00002000],
  UseMainPackAsDefaultForPickingUpItems: [0x29, 2, 0x00004000],
  LeadMissileTargets: [0x2A, 2, 0x00008000],
  UseFastMissiles: [0x2B, 2, 0x00010000],
  FilterLanguage: [0x2C, 2, 0x00020000],
  ConfirmUseOfRareGems: [0x2D, 2, 0x00040000],
  ListenToSocietyChat: [0x2E, 2, 0x00080000],
  ShowYourHelmOrHeadGear: [0x2F, 2, 0x00100000],
  DisableDistanceFog: [0x30, 2, 0x00200000],
  UseMouseTurning: [0x31, 2, 0x00400000],
  ShowYourCloak: [0x32, 2, 0x00800000],
  LockUI: [0x33, 2, 0x01000000],
  ListenToPKDeathMessages: [0x34, 2, 0x02000000],
  CharacterOptions1Default: [0x35, 1, 0],
  CharacterOptions2Default: [0x36, 2, 0],
};

export function characterOptions(h) {
  const values = {};
  const masks = [0, 0, 0];
  for (const [name, [index, word, mask]] of Object.entries(options)) {
    if (index > 0x34) continue;
    values[name] = h.isCharacterOptionEnabled(index);
    if (values[name]) masks[word] |= mask;
  }
  return { options: values, options1Mask: masks[1] >>> 0, options2Mask: masks[2] >>> 0 };
}

export function setOption(h, c) {
  if (!Object.hasOwn(options, c.option) || options[c.option][0] > 0x34) throw invalid("Unknown character option");
  h.setCharacterOption(options[c.option][0], c.value);
}
