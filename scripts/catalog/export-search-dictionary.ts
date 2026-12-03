// Offline build tool. Catalog text and inventory never leave the database.
import {entryBrands} from '../../apps/admin/src/modules/vehicles/vehicle-entry-brands.js';
import {modelsByBrand} from '../../apps/admin/src/modules/vehicles/vehicle-entry-models.js';
const names = [
  ...entryBrands.flatMap(brand => [brand.id,brand.name,brand.latin,...brand.aliases]),
  ...Object.values(modelsByBrand).flat(2),
];
// Unscoped English/Russian search requires three consecutive letters/digits.
// Omit spellings indistinguishable from an EXT UUID fragment to bound postings.
// Other terms (including short structured searches) retain exact normal search.
const words = [...new Set(names.flatMap(name => {
  const word = name?.trim().toLowerCase();
  return word && /[\p{L}\p{N}]{3}/u.test(word) && /[^0-9abcdefxt-]/u.test(word) &&
    !/^hx\d+$/u.test(word) && !/\p{Cc}/u.test(word) && word.length<=100 ? [word] : [];
}))].sort();
if (words.length===0 || words.length>4096) throw new Error('Dictionary outside the verified size range.');
console.log(JSON.stringify(words));
