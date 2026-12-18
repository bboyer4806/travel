import assert from "node:assert/strict";
import test from "node:test";
import { formatCurrency, MAX_AMOUNT_CENTS, MAX_AMOUNT_DOLLARS, parseMinorAmount } from "../src/lib/money.ts";
import { candidateInput, addDestination, newItem, setup, destinationEdit } from "./budget-fixtures.mjs";

const formatMessage = (label) => `${label} must be a positive USD amount or zero, with up to 2 decimal places. Leave it blank if unknown.`;
const limitMessage = (label) => `${label} must be $100,000,000 or less.`;

test("the amount limit is $100,000,000, in dollars for inputs and in cents for saved amounts", () => {
  assert.equal(MAX_AMOUNT_DOLLARS, 100_000_000);
  assert.equal(MAX_AMOUNT_CENTS, 10_000_000_000);
  assert.equal(parseMinorAmount("100000000", "USD", "Estimated price"), MAX_AMOUNT_CENTS);
  assert.equal(parseMinorAmount(" 100000000.00 ", "USD", "Estimated price"), MAX_AMOUNT_CENTS);
  assert.throws(() => parseMinorAmount("100000000.01", "USD", "Estimated price"), { message: limitMessage("Estimated price") });
});

test("destination amounts and estimated prices reject equivalent amounts with one message, named for the field", (t) => {
  const { store, tripId } = setup(t);
  const destinationId = addDestination(store, tripId, { nights: 3 });
  const legId = store.getSnapshot().legs[0].id;
  const fields = [
    ["Estimated price", (price) => candidateInput(destinationId, "activities", { price })],
    ["Estimated price", (price) => ({ type: "leg.save", id: legId, method: "Train", price, departure: "", arrival: "", url: "", notes: "" })],
    ["Miscellaneous spending", (miscAmount) => ({ type: "leg.save", id: legId, method: "Train", price: "", miscAmount, departure: "", arrival: "", url: "", notes: "" })],
    ["Estimated price", (price) => ({ type: "homeItem.save", ...newItem(), tripId, name: "Pet sitter", price, notes: "" })],
    ["Daily miscellaneous amount", (miscDailyAmount) => destinationEdit(destinationId, { miscDailyAmount })],
    ["Nightly hotel amount", (hotelNightlyAmount) => destinationEdit(destinationId, { hotelNightlyAmount })],
    ["General activities amount", (activitiesGeneralAmount) => destinationEdit(destinationId, { activitiesGeneralAmount })],
    ["Daily food amount", (foodDailyAmount) => destinationEdit(destinationId, { foodDailyAmount })],
    ["Shopping amount", (shoppingAmount) => destinationEdit(destinationId, { shoppingAmount })],
  ];
  for (const [label, save] of fields) {
    const before = store.getSnapshot();
    for (const value of ["-1", "1.001", "1e2", "$1", "1,000"]) {
      assert.throws(() => store.applyMutation(save(value)), { name: "ValidationError", message: formatMessage(label) });
    }
    assert.throws(() => store.applyMutation(save("100000000.01")), { name: "ValidationError", message: limitMessage(label) });
    assert.deepEqual(store.getSnapshot(), before, "a rejected amount saves nothing");
    for (const value of ["", "0", "100000000"]) store.applyMutation(save(value));
  }
});

/** An amount in cents as it shows, worked out with BigInt, which is exact at any size: whole dollars without cents. */
function exactly(minor) {
  const cents = BigInt(minor);
  return "$" + (cents / 100n).toLocaleString("en-US") + (cents % 100n === 0n ? "" : "." + String(cents % 100n).padStart(2, "0"));
}

test("every amount shows exactly to the cent, above 2^46 dollars and up to Number.MAX_SAFE_INTEGER cents (TRA-194)", () => {
  // 900,001 nights at $99,999,999.99 a night, which showed a cent short.
  assert.equal(formatCurrency(900_001 * 9_999_999_999, "USD"), "$90,000,099,990,999.99");
  // Just above 2^46 dollars, where dividing cents by 100 first loses a cent.
  const above = 2 ** 46 * 100;
  assert.equal(formatCurrency(above, "USD"), "$70,368,744,177,664");
  assert.equal(formatCurrency(above + 1, "USD"), "$70,368,744,177,664.01");
  assert.equal(formatCurrency(above + 99, "USD"), "$70,368,744,177,664.99");
  // Near Number.MAX_SAFE_INTEGER, the most cents Travel keeps exactly.
  assert.equal(formatCurrency(Number.MAX_SAFE_INTEGER, "USD"), "$90,071,992,547,409.91");
  assert.equal(formatCurrency(Number.MAX_SAFE_INTEGER - 1, "USD"), "$90,071,992,547,409.90");
  assert.equal(formatCurrency(Number.MAX_SAFE_INTEGER - 91, "USD"), "$90,071,992,547,409");
  for (const first of [above, Number.MAX_SAFE_INTEGER - 999]) {
    for (let minor = first; minor < first + 1000; minor += 1) assert.equal(formatCurrency(minor, "USD"), exactly(minor), `${minor} cents`);
  }
  // Everyday amounts show as before: whole dollars alone, and anything else with its two decimal places.
  for (const [minor, shown] of [[0, "$0"], [5, "$0.05"], [50, "$0.50"], [100, "$1"], [12345, "$123.45"], [123400, "$1,234"], [MAX_AMOUNT_CENTS - 1, "$99,999,999.99"], [MAX_AMOUNT_CENTS, "$100,000,000"]]) {
    assert.equal(formatCurrency(minor, "USD"), shown);
  }
});

test("only whole cents up to Number.MAX_SAFE_INTEGER can be shown exactly, so anything else is refused (TRA-194)", () => {
  for (const minor of [Number.MAX_SAFE_INTEGER + 1, 2 ** 53 + 2, 18_000_019_998_199_998, -Number.MAX_SAFE_INTEGER - 1, 0.5, 1234.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => formatCurrency(minor, "USD"), { message: "Only whole cents up to Number.MAX_SAFE_INTEGER can be shown exactly." }, String(minor));
  }
  // The hotel editor previews the nights typed, before a save refuses any below zero, so a preview can be negative.
  for (const [minor, shown] of [[-5, "-$0.05"], [-20000, "-$200"], [-24690, "-$246.90"], [-Number.MAX_SAFE_INTEGER, "-$90,071,992,547,409.91"]]) {
    assert.equal(formatCurrency(minor, "USD"), shown);
  }
});
