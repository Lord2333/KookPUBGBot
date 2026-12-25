export interface MapLabel {
  zh: string;
  en: string;
}

export type DamageCauserCategory =
  | 'throwable'
  | 'vehicle'
  | 'melee'
  | 'crossbow'
  | 'bluezone'
  | 'fall'
  | 'redzone'
  | 'gun'
  | 'other';

const MAP_LABELS: Record<string, MapLabel> = {
  Baltic_Main: { zh: '艾伦格', en: 'Erangel' },
  Erangel_Main: { zh: '艾伦格', en: 'Erangel' },
  Desert_Main: { zh: '米拉玛', en: 'Miramar' },
  Savage_Main: { zh: '萨诺', en: 'Sanhok' },
  DihorOtok_Main: { zh: '维寒迪', en: 'Vikendi' },
  Summerland_Main: { zh: '卡拉金', en: 'Karakin' },
  Chimera_Main: { zh: '帕拉莫', en: 'Paramo' },
  Heaven_Main: { zh: '褐湾', en: 'Haven' },
  Tiger_Main: { zh: '泰戈', en: 'Taego' },
  Kiki_Main: { zh: '帝斯顿', en: 'Deston' },
  Neon_Main: { zh: '荣都', en: 'Rondo' },
  Range_Main: { zh: '训练场', en: 'Camp Jackal' },
  Boardwalk_Main: { zh: '木板路', en: 'Boardwalk' },
  Italy_Main: { zh: '意大利', en: 'Italy' },
};

const MAP_LABELS_LOWER = new Map<string, MapLabel>(
  Object.entries(MAP_LABELS).map(([k, v]) => [k.toLowerCase(), v]),
);

const GAME_MODE_LABELS: Record<string, string> = {
  'squad-fpp': '四排 FPP',
  squad: '四排 TPP',
  'duo-fpp': '双排 FPP',
  duo: '双排 TPP',
  'solo-fpp': '单排 FPP',
  solo: '单排 TPP',
  'normal-squad-fpp': '自定义四排 FPP',
  'normal-squad': '自定义四排 TPP',
  'normal-duo-fpp': '自定义双排 FPP',
  'normal-duo': '自定义双排 TPP',
  'normal-solo-fpp': '自定义单排 FPP',
  'normal-solo': '自定义单排 TPP',
  'esports-squad-fpp': '电竞四排 FPP',
  'esports-squad': '电竞四排 TPP',
  'esports-duo-fpp': '电竞双排 FPP',
  'esports-duo': '电竞双排 TPP',
  'esports-solo-fpp': '电竞单排 FPP',
  'esports-solo': '电竞单排 TPP',
  tdm: '团队淘汰赛 (TDM)',
  ibr: '激战模式 · TPP',
  'ibr-fpp': '激战模式 · FPP',
  intense: '激战模式 · TPP',
  'intense-fpp': '激战模式 · FPP',
  training: '训练场',
  arcade: '街机模式',
  war: '对抗模式',
  warmode: '对抗模式',
  'war-fpp': '对抗模式 FPP',
  zombie: '僵尸模式',
  'zombie-fpp': '僵尸模式 FPP',
};

const MATCH_TYPE_PREFIXES: Record<string, string> = {
  competitive: '竞技',
  airoyale: '休闲',
  custom: '自定义',
  event: '活动',
  seasonal: '赛季',
};

const ARCADE_BASE_MODES = new Set([
  'tdm',
  'ibr',
  'ibr-fpp',
  'intense',
  'intense-fpp',
  'arcade',
  'war',
  'warmode',
  'war-fpp',
  'zombie',
  'zombie-fpp',
  'training',
]);

const WEAPON_LABELS: Record<string, string> = {
  // Assault Rifles
  WeapAK47_C: 'AKM',
  WeapLunchmeatsAK47_C: 'AKM',
  WeapBerylM762_C: 'M762',
  WeapGroza_C: 'Groza',
  WeapHK416_C: 'M416',
  WeapM16A4_C: 'M16A4',
  'WeapSCAR-L_C': 'SCAR-L',
  WeapAUG_C: 'AUG',
  WeapQBZ95_C: 'QBZ',
  WeapG36C_C: 'G36C',
  WeapMk47Mutant_C: 'Mk47 突变者',
  WeapK2_C: 'K2',
  WeapACE32_C: 'ACE32',
  WeapFamasG2_C: 'FAMAS',

  // DMR
  WeapMini14_C: 'Mini14',
  WeapSKS_C: 'SKS',
  WeapMk14_C: 'Mk14',
  WeapVSS_C: 'VSS',
  WeapFNFal_C: 'SLR',
  WeapQBU88_C: 'QBU',
  WeapMk12_C: 'Mk12',
  WeapDragunov_C: '德拉贡诺夫',

  // Sniper Rifles
  WeapKar98k_C: 'Kar98k',
  WeapM24_C: 'M24',
  WeapAWM_C: 'AWM',
  WeapWin94_C: 'Win94',
  WeapMosinNagant_C: '莫辛纳甘',
  WeapL6_C: 'Lynx AMR',

  // SMGs
  WeapUMP_C: 'UMP45',
  WeapUZI_C: 'Micro UZI',
  WeapVector_C: 'Vector',
  WeapThompson_C: '汤姆逊',
  WeapBizonPP19_C: 'PP-19 野牛',
  WeapMP5K_C: 'MP5K',
  WeapP90_C: 'P90',
  WeapMP9_C: 'MP9',
  WeapJS9_C: 'JS9',

  // Shotguns
  WeapSaiga12_C: 'S12K',
  WeapBerreta686_C: 'S686',
  WeapBeretta686_C: 'S686',
  WeapWinchester_C: 'S1897',
  WeapDP12_C: 'DBS',
  WeapOriginS12_C: 'O12',
  WeapSawnoff_C: '短管霰弹枪',

  // LMGs
  WeapM249_C: 'M249',
  WeapDP28_C: 'DP-28',
  WeapMG3_C: 'MG3',
  WeapRPD_C: 'RPD',

  // Pistols & Utility
  WeapM9_C: 'P92',
  WeapM1911_C: 'P1911',
  WeapG18_C: 'P18C',
  WeapNagantM1895_C: 'R1895',
  WeapRhino_C: 'R45',
  Weapvz61Skorpion_C: '蝎式手枪',
  WeapDesertEagle_C: '沙漠之鹰',
  WeapFlareGun_C: '信号枪',
  WeapStunGun_C: '电击枪',
  WeapM79_C: 'M79 烟雾榴弹',

  // Crossbow
  WeapCrossbow_1_C: '十字弩',
  WeapRevo7_C: '连发十字弩',

  // Throwables & Explosives
  ProjGrenade_C: '破片手雷',
  WeapGrenade_C: '破片手雷',
  ProjMolotov_C: '燃烧瓶',
  ProjMolotov_DamageField_Direct_C: '燃烧瓶',
  ProjMolotov_DamageField_InWall_C: '燃烧瓶',
  ProjMolotov_DamageField_Indirect_C: '燃烧瓶',
  BP_FireEffectController_C: '燃烧瓶',
  BP_MolotovFireDebuff_C: '燃烧瓶',
  WeapMolotov_C: '燃烧瓶',
  ProjC4_C: 'C4 炸药',
  WeapC4_C: 'C4 炸药',
  ProjStickyGrenade_C: '粘性炸弹',
  WeapStickyGrenade_C: '粘性炸弹',
  BluezoneGrenade_C: '蓝圈手雷',
  ProjBluezoneGrenade_C: '蓝圈手雷',
  WeapBluezoneGrenade_C: '蓝圈手雷',
  Bluezonebomb_EffectActor_C: '蓝圈手雷',
  ProjFlashBang_C: '震爆弹',
  WeapFlashBang_C: '震爆弹',
  ProjSmokeBomb_C: '烟雾弹',
  WeapSmokeBomb_C: '烟雾弹',
  WeapDecoyGrenade_C: '诱饵手雷',
  WeapPanzerFaust100M1_C: '铁拳火箭筒',
  PanzerFaust100M_Projectile_C: '铁拳火箭筒',
  Mortar_Projectile_C: '迫击炮',
  WeapMortar_C: '迫击炮',
  Jerrycan: '汽油桶',
  Jerrycan_C: '汽油桶',
  JerrycanFire: '汽油桶火焰',
  BP_FireEffectController_JerryCan_C: '汽油桶火焰',
  BP_JerryCan_FuelPuddle_C: '汽油桶火焰',
  BP_JerryCanFireDebuff_C: '汽油桶火焰',
  BP_GasPump_C: '加油泵爆炸',
  GasPump_C: '加油泵爆炸',
  BP_Spiketrap_C: '尖刺陷阱',

  // Melee
  WeapPan_C: '平底锅',
  WeapMachete_C: '砍刀',
  WeapCowbar_C: '撬棍',
  WeapCrowbar_C: '撬棍',
  WeapSickle_C: '镰刀',
  WeapPickaxe_C: '镐',
  WeapPanProjectile_C: '投掷平底锅',
  WeapMacheteProjectile_C: '投掷砍刀',
  WeapCowbarProjectile_C: '投掷撬棍',
  WeapCrowbarProjectile_C: '投掷撬棍',
  WeapSickleProjectile_C: '投掷镰刀',
  WeapPickaxeProjectile_C: '投掷镐',
  BP_MeleeThrow_C: '近战投掷',
  PlayerMale_A_C: '拳头',
  PlayerFemale_A_C: '拳头',
  AIPawn_Base_Male_C: '拳头',
  AIPawn_Base_Female_C: '拳头',
  UltAIPawn_Base_Male_C: '拳头',
  UltAIPawn_Base_Female_C: '拳头',
  Damage_Melee: '近战',
  Damage_MeleeThrow: '近战投掷',
  Damage_Punch: '拳头',

  // Environment & Special Causes
  Damage_BlueZone: '蓝圈',
  Damage_Instant_Fall: '摔落',
  Damage_Fall: '摔落',
  Damage_Explosion_RedZone: '轰炸区',
  RedZoneBomb_C: '轰炸区',
  RedZoneBombingField: '轰炸区',
  RedZoneBombingField_Def_C: '轰炸区',
  Damage_Explosion_BlackZone: '黑圈轰炸',
  BP_BlackZone_C: '黑圈轰炸',
  BlackZoneEnded_V2: '黑圈轰炸',
  Damage_VehicleHit: '载具撞击',
  Damage_VehicleCrashHit: '载具撞击',
  Damage_Explosion_Vehicle: '载具爆炸',
  Damage_Drown: '溺水',
  Damage_Blizzard: '暴风雪',
  BlizzardBuff_BP_C: '暴风雪',
  SandStormBuff_BP_C: '沙尘暴',
  BP_Lava_C: '岩浆',
  Lava: '岩浆',
  BP_BearV2_C: '棕熊',
  BP_CarePackageDrop_Bluechip_C: '召回空投',
};

const VEHICLE_FAMILY_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /^uaz/i, label: 'UAZ 吉普车' },
  { pattern: /^dacia/i, label: '达西亚轿车' },
  { pattern: /^buggy/i, label: '蹦蹦车' },
  { pattern: /mirado/i, label: '米拉多跑车' },
  { pattern: /pickuptruck/i, label: '皮卡车' },
  { pattern: /motorbike.*sidecar/i, label: '三轮摩托' },
  { pattern: /motorbike/i, label: '摩托车' },
  { pattern: /dirtbike/i, label: '越野摩托' },
  { pattern: /scooter/i, label: '踏板摩托' },
  { pattern: /tuktuk/i, label: '三轮嘟嘟车' },
  { pattern: /(^|_)rony(_|$)/i, label: '罗尼皮卡' },
  { pattern: /(^|_)niva(_|$)/i, label: '雪地越野车' },
  { pattern: /snowmobile/i, label: '雪地摩托' },
  { pattern: /snowbike/i, label: '雪地轻型摩托' },
  { pattern: /brdm/i, label: 'BRDM 装甲车' },
  { pattern: /motorglider/i, label: '动力滑翔机' },
  { pattern: /couperb/i, label: '双门跑车' },
  { pattern: /ponycoupe/i, label: '波尼跑车' },
  { pattern: /(^|_)porter(_|$)/i, label: '波特货车' },
  { pattern: /bp_quad/i, label: '四轮越野车' },
  { pattern: /bp_blanc/i, label: '布兰克 SUV' },
  { pattern: /picobus/i, label: '电动巴士' },
  { pattern: /pillar_car/i, label: '警车' },
  { pattern: /food_truck/i, label: '餐车' },
  { pattern: /bp_van_/i, label: '小巴车' },
  { pattern: /airboat/i, label: '汽艇' },
  { pattern: /aquarail/i, label: '水上摩托' },
  { pattern: /(pg117|boat_)/i, label: '快艇' },
  { pattern: /bp_train/i, label: '火车' },
  { pattern: /bicycle/i, label: '山地自行车' },
  { pattern: /loottruck/i, label: '物资运输车' },
];

const THROWABLE_CAUSER_PATTERNS: ReadonlyArray<RegExp> = [
  /projgrenade/i,
  /weapgrenade/i,
  /projmolotov/i,
  /weapmolotov/i,
  /molotovfiredebuff/i,
  /bp_fireeffectcontroller/i,
  /projc4/i,
  /weapc4/i,
  /stickygrenade/i,
  /bluezonegrenade/i,
  /bluezonebomb_effectactor/i,
  /panzerfaust/i,
  /mortar/i,
  /flashbang/i,
  /smokebomb/i,
  /decoygrenade/i,
  /weapm79/i,
  /jerrycan/i,
  /gaspump/i,
];

const THROWABLE_DAMAGE_TYPES: ReadonlyArray<RegExp> = [
  /^damage_explosion_grenade$/i,
  /^damage_explosion_c4$/i,
  /^damage_explosion_stickybomb$/i,
  /^damage_explosion_panzerfaust/i,
  /^damage_explosion_mortar$/i,
  /^damage_molotov$/i,
  /^damage_bluezonegrenade$/i,
  /^damage_explosion_jerrycan$/i,
  /^damage_explosion_gaspump$/i,
];

const MELEE_CAUSER_PATTERNS: ReadonlyArray<RegExp> = [
  /^weappan(_|projectile|$)/i,
  /^weapmachete(_|projectile|$)/i,
  /^weapcowbar(_|projectile|$)/i,
  /^weapcrowbar(_|projectile|$)/i,
  /^weapsickle(_|projectile|$)/i,
  /^weappickaxe(_|projectile|$)/i,
  /meleethrow/i,
  /^damage_melee/i,
  /^damage_punch$/i,
];

const MELEE_DAMAGE_TYPES: ReadonlyArray<RegExp> = [
  /^damage_melee$/i,
  /^damage_meleethrow$/i,
  /^damage_punch$/i,
];

const VEHICLE_DAMAGE_TYPES: ReadonlyArray<RegExp> = [
  /^damage_vehicle/i,
  /^damage_explosion_vehicle$/i,
  /^damage_explosion_aircraft$/i,
];

const GUN_DAMAGE_TYPES: ReadonlyArray<RegExp> = [
  /^damage_gun$/i,
  /^damage_shotgun$/i,
  /^damage_gun_penetrable_nocast$/i,
];

const BLUEZONE_MODE_CONTROLLER_RE = /^(BattleRoyaleModeController_|TslGameMode.*BattleRoyale)/i;

const WEAPON_LABELS_LOWER = new Map<string, string>(
  Object.entries(WEAPON_LABELS).map(([k, v]) => [k.toLowerCase(), v]),
);

function ownGet<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function matchAny(value: string, patterns: ReadonlyArray<RegExp>): boolean {
  return patterns.some((re) => re.test(value));
}

function matchVehicleFamily(name: string): string | undefined {
  for (const entry of VEHICLE_FAMILY_PATTERNS) {
    if (entry.pattern.test(name)) {
      return entry.label;
    }
  }
  return undefined;
}

export function getMapLabel(mapName: string): MapLabel {
  const trimmed = mapName.trim();
  if (!trimmed) {
    return { zh: '未知地图', en: 'Unknown' };
  }
  const exact = ownGet(MAP_LABELS, trimmed) ?? MAP_LABELS_LOWER.get(trimmed.toLowerCase());
  if (exact) {
    return { ...exact };
  }
  return { zh: trimmed, en: trimmed };
}

export function getGameModeLabel(gameMode: string, matchType?: string): string {
  const normalizedMode = gameMode.trim().toLowerCase();
  const normalizedType = matchType?.trim().toLowerCase() ?? '';

  if (!normalizedMode) {
    return '未知模式';
  }

  const baseLabel = ownGet(GAME_MODE_LABELS, normalizedMode) ?? gameMode.trim();

  if (normalizedType === 'arcade') {
    if (ARCADE_BASE_MODES.has(normalizedMode) || baseLabel.startsWith('街机')) {
      return baseLabel;
    }
    return `街机${baseLabel}`;
  }

  if (normalizedType === 'event' && ARCADE_BASE_MODES.has(normalizedMode)) {
    return baseLabel;
  }

  const prefix = ownGet(MATCH_TYPE_PREFIXES, normalizedType);
  if (prefix && !baseLabel.startsWith(prefix)) {
    return `${prefix}${baseLabel}`;
  }

  return baseLabel;
}

export function getWeaponLabel(damageCauserName: string): string {
  const trimmed = damageCauserName.trim();
  if (!trimmed) {
    return '未知';
  }

  const exact =
    ownGet(WEAPON_LABELS, trimmed) ?? WEAPON_LABELS_LOWER.get(trimmed.toLowerCase());
  if (exact) {
    return exact;
  }

  if (BLUEZONE_MODE_CONTROLLER_RE.test(trimmed)) {
    return '蓝圈';
  }

  const vehicleLabel = matchVehicleFamily(trimmed);
  if (vehicleLabel) {
    return vehicleLabel;
  }

  return trimmed;
}

export function classifyDamageCauser(
  damageCauserName: string,
  damageTypeCategory?: string,
): DamageCauserCategory {
  const causer = damageCauserName.trim();
  const dmgType = damageTypeCategory?.trim() ?? '';

  // 1. Crossbow (must precede generic gun / Weap matching)
  if (/crossbow|weaprevo7/i.test(causer)) {
    return 'crossbow';
  }

  // 2. Throwables & explosives (must precede bluezone for BluezoneGrenade and gun for Panzerfaust/Mortar)
  if (
    (causer && matchAny(causer, THROWABLE_CAUSER_PATTERNS)) ||
    (dmgType && matchAny(dmgType, THROWABLE_DAMAGE_TYPES))
  ) {
    return 'throwable';
  }

  // 3. Melee (must precede gun for WeapPan_C etc.)
  if (
    (causer && matchAny(causer, MELEE_CAUSER_PATTERNS)) ||
    (dmgType && matchAny(dmgType, MELEE_DAMAGE_TYPES))
  ) {
    return 'melee';
  }

  // 4. Vehicle hits & explosions
  if (
    (dmgType && matchAny(dmgType, VEHICLE_DAMAGE_TYPES)) ||
    (causer && matchAny(causer, VEHICLE_DAMAGE_TYPES)) ||
    (causer && matchVehicleFamily(causer) !== undefined)
  ) {
    return 'vehicle';
  }

  // 5. Redzone / Blackzone
  if (
    /redzone|blackzone/i.test(dmgType) ||
    /redzone|blackzone/i.test(causer)
  ) {
    return 'redzone';
  }

  // 6. Bluezone (BluezoneGrenade already handled in step 2)
  if (
    /bluezone/i.test(dmgType) ||
    /bluezone/i.test(causer) ||
    BLUEZONE_MODE_CONTROLLER_RE.test(causer)
  ) {
    return 'bluezone';
  }

  // 7. Fall damage (must precede any pawn-as-punch heuristic)
  if (
    /^damage_(instant_)?fall$/i.test(dmgType) ||
    /^damage_(instant_)?fall$/i.test(causer)
  ) {
    return 'fall';
  }

  // 8. Firearms
  if (
    (dmgType && matchAny(dmgType, GUN_DAMAGE_TYPES)) ||
    /^weap/i.test(causer)
  ) {
    return 'gun';
  }

  return 'other';
}

export function classifyVehicleDamageSubtype(
  damageCauserName: string,
  damageTypeCategory?: string,
): 'impact' | 'explosion' {
  const causer = damageCauserName.trim();
  const dmgType = damageTypeCategory?.trim() ?? '';
  if (/explosion/i.test(dmgType) || /explosion/i.test(causer)) {
    return 'explosion';
  }
  return 'impact';
}

export function isMedItemId(itemId: string, subCategory?: string): boolean {
  const trimmedSub = subCategory?.trim().toLowerCase() ?? '';
  if (trimmedSub === 'heal') {
    return true;
  }
  const trimmedId = itemId.trim();
  if (!trimmedId) {
    return false;
  }
  return /^item_heal_/i.test(trimmedId) || /(firstaid|medkit|bandage)/i.test(trimmedId);
}

export function isBoostItemId(itemId: string, subCategory?: string): boolean {
  const trimmedSub = subCategory?.trim().toLowerCase() ?? '';
  if (trimmedSub === 'boost') {
    return true;
  }
  const trimmedId = itemId.trim();
  if (!trimmedId) {
    return false;
  }
  return /^item_boost_/i.test(trimmedId) || /(energydrink|painkiller|adrenaline)/i.test(trimmedId);
}

export function isSmokeItemId(itemId: string, _subCategory?: string): boolean {
  const trimmedId = itemId.trim();
  if (!trimmedId) {
    return false;
  }
  return /(smokebomb|m79)/i.test(trimmedId);
}

export function isLv3GearItemId(itemId: string): boolean {
  const trimmedId = itemId.trim();
  if (!trimmedId) {
    return false;
  }
  return /_lv3_/i.test(trimmedId) && /(head|armor|back)/i.test(trimmedId);
}
