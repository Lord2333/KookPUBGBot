import { describe, expect, it } from 'vitest';
import {
  classifyDamageCauser,
  classifyVehicleDamageSubtype,
  isBoostItemId,
  isLv3GearItemId,
  isMedItemId,
  isSmokeItemId,
} from '../../src/pubg/dictionaries.js';

describe('PUBG dictionaries — Phase 3a extensions', () => {
  describe('classifyDamageCauser backward compatibility', () => {
    it('keeps returning "vehicle" for both impact and explosion vehicle damage', () => {
      expect(classifyDamageCauser('Uaz_A_01_C', 'Damage_VehicleHit')).toBe('vehicle');
      expect(classifyDamageCauser('Uaz_A_01_C', 'Damage_Explosion_Vehicle')).toBe('vehicle');
      expect(classifyDamageCauser('Dacia_A_01_v2_C', 'Damage_VehicleCrashHit')).toBe('vehicle');
      expect(classifyDamageCauser('Damage_Explosion_Vehicle')).toBe('vehicle');
    });
  });

  describe('classifyVehicleDamageSubtype', () => {
    it('detects explosion when damageTypeCategory contains explosion even if causer is a vehicle class', () => {
      expect(classifyVehicleDamageSubtype('Uaz_A_01_C', 'Damage_Explosion_Vehicle')).toBe(
        'explosion',
      );
      expect(classifyVehicleDamageSubtype('Dacia_A_01_v2_C', 'Damage_Explosion_Aircraft')).toBe(
        'explosion',
      );
      expect(classifyVehicleDamageSubtype('Buggy_A_01_C', 'damage_explosion_vehicle')).toBe(
        'explosion',
      );
    });

    it('detects explosion when damageCauserName contains explosion', () => {
      expect(classifyVehicleDamageSubtype('Damage_Explosion_Vehicle')).toBe('explosion');
      expect(classifyVehicleDamageSubtype('Vehicle_Explosion_Actor_C', 'Damage_VehicleHit')).toBe(
        'explosion',
      );
    });

    it('classifies road kills, crashes, and unknown vehicle causers as impact', () => {
      expect(classifyVehicleDamageSubtype('Uaz_A_01_C', 'Damage_VehicleHit')).toBe('impact');
      expect(classifyVehicleDamageSubtype('Dacia_A_01_v2_C', 'Damage_VehicleCrashHit')).toBe(
        'impact',
      );
      expect(classifyVehicleDamageSubtype('Buggy_A_01_C')).toBe('impact');
      expect(classifyVehicleDamageSubtype('Damage_VehicleHit', '')).toBe('impact');
    });
  });

  describe('isMedItemId', () => {
    it('matches med kits, first aid kits, bandages, and Item_Heal_* IDs', () => {
      expect(isMedItemId('Item_Heal_FirstAid_C')).toBe(true);
      expect(isMedItemId('Item_Heal_MedKit_C')).toBe(true);
      expect(isMedItemId('Item_Heal_Bandage_C')).toBe(true);
      expect(isMedItemId('item_heal_custom_c')).toBe(true);
      expect(isMedItemId('Custom_FirstAid')).toBe(true);
      expect(isMedItemId('Custom_MedKit')).toBe(true);
      expect(isMedItemId('Custom_Bandage')).toBe(true);
      expect(isMedItemId('Item_Unknown_C', 'Heal')).toBe(true);
    });

    it('rejects boost, throwable, ammo, and empty IDs', () => {
      expect(isMedItemId('Item_Boost_EnergyDrink_C')).toBe(false);
      expect(isMedItemId('Item_Boost_PainKiller_C')).toBe(false);
      expect(isMedItemId('Item_Weapon_SmokeBomb_C')).toBe(false);
      expect(isMedItemId('Item_Ammo_556mm_C')).toBe(false);
      expect(isMedItemId('')).toBe(false);
    });
  });

  describe('isBoostItemId', () => {
    it('matches energy drinks, painkillers, adrenaline syringes, and Item_Boost_* IDs', () => {
      expect(isBoostItemId('Item_Boost_EnergyDrink_C')).toBe(true);
      expect(isBoostItemId('Item_Boost_PainKiller_C')).toBe(true);
      expect(isBoostItemId('Item_Boost_AdrenalineSyringe_C')).toBe(true);
      expect(isBoostItemId('item_boost_custom_c')).toBe(true);
      expect(isBoostItemId('Custom_EnergyDrink')).toBe(true);
      expect(isBoostItemId('Custom_PainKiller')).toBe(true);
      expect(isBoostItemId('Custom_Adrenaline')).toBe(true);
      expect(isBoostItemId('Item_Unknown_C', 'Boost')).toBe(true);
    });

    it('rejects med, gear, throwable, and empty IDs', () => {
      expect(isBoostItemId('Item_Heal_FirstAid_C')).toBe(false);
      expect(isBoostItemId('Item_Head_G_01_Lv3_C')).toBe(false);
      expect(isBoostItemId('Item_Weapon_Grenade_C')).toBe(false);
      expect(isBoostItemId('')).toBe(false);
    });
  });

  describe('isSmokeItemId', () => {
    it('matches SmokeBomb and M79 items', () => {
      expect(isSmokeItemId('Item_Weapon_SmokeBomb_C')).toBe(true);
      expect(isSmokeItemId('Item_Weapon_SmokeBomb_C', 'Throwable')).toBe(true);
      expect(isSmokeItemId('Item_Weapon_M79_C')).toBe(true);
      expect(isSmokeItemId('WeapM79_C')).toBe(true);
      expect(isSmokeItemId('smokebomb')).toBe(true);
    });

    it('rejects other throwables, 40mm ammo, meds, and empty IDs', () => {
      expect(isSmokeItemId('Item_Weapon_Grenade_C', 'Throwable')).toBe(false);
      expect(isSmokeItemId('Item_Weapon_Molotov_C')).toBe(false);
      expect(isSmokeItemId('Item_Ammo_40mm_C')).toBe(false);
      expect(isSmokeItemId('Item_Heal_FirstAid_C')).toBe(false);
      expect(isSmokeItemId('')).toBe(false);
    });
  });

  describe('isLv3GearItemId', () => {
    it('matches Lv3 helmets, vests/armor, and backpacks', () => {
      expect(isLv3GearItemId('Item_Head_G_01_Lv3_C')).toBe(true);
      expect(isLv3GearItemId('Item_Armor_C_01_Lv3_C')).toBe(true);
      expect(isLv3GearItemId('Item_Back_C_01_Lv3_C')).toBe(true);
      expect(isLv3GearItemId('Item_Back_C_02_Lv3_C')).toBe(true);
      expect(isLv3GearItemId('item_head_f_01_lv3_c')).toBe(true);
    });

    it('rejects Lv1/Lv2 gear, non-head/armor/back Lv3 items, and empty IDs', () => {
      expect(isLv3GearItemId('Item_Head_F_01_Lv2_C')).toBe(false);
      expect(isLv3GearItemId('Item_Armor_D_01_Lv2_C')).toBe(false);
      expect(isLv3GearItemId('Item_Back_F_01_Lv1_C')).toBe(false);
      expect(isLv3GearItemId('Item_Jammer_Lv3_C')).toBe(false);
      expect(isLv3GearItemId('Item_Weapon_HK416_C')).toBe(false);
      expect(isLv3GearItemId('')).toBe(false);
    });
  });
});
