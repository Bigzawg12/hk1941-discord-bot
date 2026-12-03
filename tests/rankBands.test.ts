import { describe, expect, it } from 'vitest';
import { rankBands } from '../src/web/publicSite.js';

describe('rankBands', () => {
  it('groups the army ranks top down, and puts unknown names with the rank above', () => {
    const names = [
      'Basic Military Qualification', 'Private', 'Corporal', 'Master Corporal', 'Sergeant', 'Warrant Officer',
      'Master Warrant Officer', 'Chief Warrant Officer', 'Lieutenant', 'Captain', 'Major', 'Lieutenant Colonel',
      'Colonel', 'Brigadier', 'Odd Custom Rank', 'Lieutenant General', 'General', 'Chief of Army Staff',
      'Chief of the General Staff', 'Governor General',
    ];
    const bands = rankBands(names.map((name, i) => ({ rank: i + 1, name })));
    expect(bands.map((b) => [b.title, b.ranks.map((r) => r.name)])).toEqual([
      ['Command', ['Governor General', 'Chief of the General Staff', 'Chief of Army Staff']],
      ['General officers', ['General', 'Lieutenant General', 'Odd Custom Rank', 'Brigadier']],
      ['Senior officers', ['Colonel', 'Lieutenant Colonel', 'Major']],
      ['Junior officers', ['Captain', 'Lieutenant']],
      ['Warrant officers', ['Chief Warrant Officer', 'Master Warrant Officer', 'Warrant Officer']],
      ['NCOs', ['Sergeant', 'Master Corporal', 'Corporal']],
      ['Enlisted', ['Private', 'Basic Military Qualification']],
    ]);
  });

  it('bands the group ranks as of 2 December 2026', () => {
    const names = [
      'BMQ', 'Private', 'Lance Corporal', 'Corporal', 'Lance Sergeant', 'Sergeant', 'Staff Sergeant', 'Warrant Officer',
      'Chief Warrant Officer', '2nd Lieutenant', 'Lieutenant', 'Captain', 'Major', 'Lieutenant Colonel', 'Colonel',
      'Colonel Commandant', 'Lieutenant General', 'General', 'Chief of the General Staff', 'Governor General',
    ];
    const bands = rankBands(names.map((name, i) => ({ rank: i + 1, name })));
    expect(bands.map((b) => [b.title, b.ranks.map((r) => r.name)])).toEqual([
      ['Command', ['Governor General', 'Chief of the General Staff']],
      ['General officers', ['General', 'Lieutenant General']],
      ['Senior officers', ['Colonel Commandant', 'Colonel', 'Lieutenant Colonel', 'Major']],
      ['Junior officers', ['Captain', 'Lieutenant', '2nd Lieutenant']],
      ['Warrant officers', ['Chief Warrant Officer', 'Warrant Officer']],
      ['NCOs', ['Staff Sergeant', 'Sergeant', 'Lance Sergeant', 'Corporal', 'Lance Corporal']],
      ['Enlisted', ['Private', 'BMQ']],
    ]);
  });
});
