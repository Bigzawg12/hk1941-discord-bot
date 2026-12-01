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
});
