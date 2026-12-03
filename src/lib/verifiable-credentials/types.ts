/**
 * A string selects an object key, a number
 * selects a list item by index, and `null` selects every list item.
 */
export type ClaimPath = (string | number | null)[];
