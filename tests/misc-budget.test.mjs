import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { calculateBudget, calculateDestinationBudget, calculateFoodEstimate, calculateHotelEstimate, calculateMiscellaneous } from "../src/lib/budget.ts";
import { newItem, setup, tripInput, addDestination, candidateInput, destinationEdit, stopEdit, visit } from "./budget-fixtures.mjs";

// The largest amount the store accepts, in cents, and the most nights it can multiply while the subtotal stays exact.
const largestAmountMinor = 10_000_000_000;
const exactNights = Math.floor(Number.MAX_SAFE_INTEGER / largestAmountMinor);

test("daily food and miscellaneous use zero = one full day, otherwise nights, including unknown dates",()=>{
 for(const nights of [0,1,3,null]) for(const amount of [null,0,101,10000]) {
  const days=nights===null?null:Math.max(1,nights);
  const subtotal=days===null||amount===null?null:days*amount;
  assert.deepEqual(calculateMiscellaneous({nights,miscDailyMinor:amount,miscCurrency:"USD"}),{days,dailyMinor:amount,currency:"USD",subtotalMinor:subtotal});
  assert.deepEqual(calculateFoodEstimate({nights,foodDailyMinor:amount,foodCurrency:"USD"}),{days,dailyMinor:amount,currency:"USD",subtotalMinor:subtotal});
 }
});
test("miscellaneous and food subtotals too large to stay exact are unknown, never inexact money",()=>{
 for(const [nights,amount] of [[3,Number.MAX_SAFE_INTEGER],[exactNights+1,largestAmountMinor]]) {
  assert.equal(calculateMiscellaneous({nights,miscDailyMinor:amount,miscCurrency:"USD"}).subtotalMinor,null);
  assert.equal(calculateFoodEstimate({nights,foodDailyMinor:amount,foodCurrency:"USD"}).subtotalMinor,null);
 }
 assert.equal(calculateMiscellaneous({nights:exactNights,miscDailyMinor:largestAmountMinor,miscCurrency:"USD"}).subtotalMinor,exactNights*largestAmountMinor);
 assert.equal(calculateFoodEstimate({nights:exactNights,foodDailyMinor:largestAmountMinor,foodCurrency:"USD"}).subtotalMinor,exactNights*largestAmountMinor);
});
test("all USD categories reconcile exactly once, isolate trips, and retain active-source semantics",t=>{
 const {store,tripId}=setup(t);
 const id=addDestination(store, tripId,{nights:3,hotelNightlyAmount:"100",miscDailyAmount:"10",foodBudgetMode:"daily",foodDailyAmount:"40",activitiesBudgetMode:"general",activitiesGeneralAmount:"50",shoppingAmount:"25"});
 const other=store.applyMutation(tripInput({name:"Other"})).id;
 addDestination(store, other,{city:"Lyon",nights:99,hotelNightlyAmount:"9999"});
 store.applyMutation(candidateInput(id,"restaurants",{price:"9999"}));
 store.applyMutation(candidateInput(id,"activities",{price:""}));
 store.applyMutation(candidateInput(id,"hotels",{price:"9999",included:false}));
 for(const leg of store.getSnapshot().legs.filter(x=>x.tripId===tripId)) store.applyMutation({type:"leg.save",id:leg.id,method:"Train",price:"10.01",departure:"",arrival:"",url:"",notes:""});
 for(const price of ["2.02","","0"]) store.applyMutation({type:"homeItem.save",...newItem(),tripId,name:"Task",price,notes:""});
 const budget=()=>calculateBudget(store.getSnapshot(),tripId);
 assert.deepEqual(calculateDestinationBudget(store.getSnapshot(),visit(store,id)).totalsByCurrency,{USD:52500});
 assert.equal(budget().totalsByCurrency.USD,54704); assert.equal(budget().complete,true);
 assert.equal(budget().travelCents,2002); assert.equal(budget().homeCents,202);
 store.applyMutation(stopEdit(id, {nights:0}));
 assert.equal(budget().totalsByCurrency.USD,14704); // $0 hotel + $40 food + $10 misc + $50 activities + $25 shopping + travel/home
 store.applyMutation(stopEdit(id, {nights:1})); assert.equal(budget().totalsByCurrency.USD,24704);
 store.applyMutation(stopEdit(id, {nights:3})); assert.equal(budget().totalsByCurrency.USD,54704);
 store.applyMutation(tripInput({id:tripId,travelers:999,startDate:"2028-02-28"})); assert.equal(budget().totalsByCurrency.USD,54704);
 store.applyMutation(stopEdit(id, {stay:"Several months"})); assert.equal(budget().totalsByCurrency.USD,54704);
 store.applyMutation(stopEdit(id, {nights:null}));
 assert.equal(budget().totalsByCurrency.USD,9704); assert.equal(budget().missingCount,3);
});
for (const [label, amount, message, subtotal] of [
 ["miscellaneous", "miscDailyAmount", /miscellaneous subtotal is too large/, (item) => calculateMiscellaneous(item).subtotalMinor],
 ["food", "foodDailyAmount", /food subtotal is too large/, (item) => calculateFoodEstimate(item).subtotalMinor],
 ["hotel", "hotelNightlyAmount", /hotel estimate is too large/, (item) => calculateHotelEstimate(item).subtotalMinor],
]) test(`destination saves reject a ${label} subtotal too large to stay exact, keeping saved data`, t => {
 const { store, tripId } = setup(t);
 const tooLarge = { name: "ValidationError", message };
 const id = addDestination(store, tripId, { nights: exactNights + 1 });
 const unpriced = store.getSnapshot();
 assert.throws(() => store.applyMutation(destinationEdit(id, { [amount]: "100000000" })), tooLarge);
 assert.deepEqual(store.getSnapshot(), unpriced, "a rejected amount keeps the saved destination");
 store.applyMutation(stopEdit(id, { nights: exactNights, [amount]: "100000000" }));
 assert.equal(subtotal(visit(store, id)), exactNights * largestAmountMinor, "the largest exact subtotal is accepted");
 const saved = store.getSnapshot();
 assert.throws(() => store.applyMutation(stopEdit(id, { nights: exactNights + 1 })), tooLarge);
 assert.deepEqual(store.getSnapshot(), saved, "a rejected nights edit keeps the saved destination");
});
test("budgets for an unknown trip count one missing estimate and are never complete, and a stop needs its destination", t => {
 const { store, tripId } = setup(t);
 addDestination(store, tripId, { nights: 3, hotelNightlyAmount: "100", miscDailyAmount: "10" });
 const snapshot = store.getSnapshot();
 assert.throws(() => calculateBudget({ ...snapshot, destinations: [] }, tripId), /must come with the destination it visits/);
 const budget = calculateBudget(snapshot, randomUUID());
 assert.equal(budget.missingCount, 1);
 assert.equal(budget.knownCount, 0);
 assert.equal(budget.complete, false);
 assert.deepEqual(budget.totalsByCurrency, {});
});
// 900,001 nights at $99,999,999.99, the largest amount with cents Travel saves: a subtotal of $90,000,099,990,999.99, just
// under Number.MAX_SAFE_INTEGER cents, which shows a cent short when cents are divided by 100 first.
const vastNights = 900_001;
const vastSubtotal = vastNights * (largestAmountMinor - 1);
test("a sum too large to stay exact is null, not estimated, while each amount and smaller sum stays exact (TRA-194)", t => {
 const { store, tripId } = setup(t);
 const amount = "99999999.99";
 const paris = addDestination(store, tripId, { nights: vastNights, hotelNightlyAmount: amount, foodBudgetMode: "daily", foodDailyAmount: amount, miscDailyAmount: "1" });
 const lyon = addDestination(store, tripId, { city: "Lyon", nights: vastNights, hotelNightlyAmount: amount, foodBudgetMode: "daily", foodDailyAmount: "1", miscDailyAmount: "1" });
 // A small hotel after the hotels' sum is too large leaves it too large: it never starts again from zero.
 addDestination(store, tripId, { city: "Nice", nights: 1, hotelNightlyAmount: "100" });
 const budget = calculateBudget(store.getSnapshot(), tripId);
 assert.equal(calculateHotelEstimate(visit(store, paris)).subtotalMinor, vastSubtotal, "each stay's subtotal is exact");
 assert.deepEqual(budget.hotelsByCurrency, { USD: null }, "two stays' hotels together are too large");
 assert.deepEqual(budget.foodByCurrency, { USD: vastSubtotal + vastNights * 100 }, "a sum up to Number.MAX_SAFE_INTEGER cents is exact");
 assert.deepEqual(budget.miscellaneousByCurrency, { USD: 2 * vastNights * 100 });
 assert.deepEqual(budget.totalsByCurrency, { USD: null });
 assert.deepEqual(calculateDestinationBudget(store.getSnapshot(), visit(store, paris)).totalsByCurrency, { USD: null }, "one stay's hotel and food together are too large");
 assert.deepEqual(calculateDestinationBudget(store.getSnapshot(), visit(store, lyon)).totalsByCurrency, { USD: vastSubtotal + 2 * vastNights * 100 });
 // A sum too large to show is no missing estimate: only Nice's miscellaneous and the four connections' prices are.
 assert.deepEqual([budget.knownCount, budget.missingCount, budget.hotelMissingCount], [7, 5, 0]);
});
test("travel, spending in transit, activities, shopping and At home are null too from the first cent past Number.MAX_SAFE_INTEGER (TRA-194)", t => {
 const { store, tripId } = setup(t);
 for (const city of ["Paris", "Lyon"]) addDestination(store, tripId, { city, nights: 1, activitiesBudgetMode: "general", activitiesGeneralAmount: "1", shoppingAmount: "1" });
 for (const price of ["1", "1"]) store.applyMutation({ type: "homeItem.save", ...newItem(), tripId, name: "Task", price, notes: "" });
 const saved = store.getSnapshot();
 // Amounts no save allows, which only sums of nearly a million amounts could reach: in each sum, `first` and 1 cent.
 const sums = (first) => {
  const amount = (index) => index === 0 ? first : index === 1 ? 1 : 0;
  const budget = calculateBudget({ ...saved,
   legs: saved.legs.map((leg, index) => ({ ...leg, priceCents: amount(index), miscCents: amount(index) })),
   destinations: saved.destinations.map((item, index) => ({ ...item, activitiesGeneralMinor: amount(index), shoppingMinor: amount(index) })),
   homeItems: saved.homeItems.map((item, index) => ({ ...item, priceCents: amount(index) })) }, tripId);
  return [budget.travelCents, budget.transitMiscCents, budget.activitiesByCurrency.USD, budget.shoppingByCurrency.USD, budget.homeCents, budget.totalsByCurrency.USD];
 };
 const most = Number.MAX_SAFE_INTEGER;
 assert.deepEqual(sums(most - 1), [most, most, most, most, most, null], "each sum is exact up to Number.MAX_SAFE_INTEGER, and all of them together aren't");
 assert.deepEqual(sums(most), [null, null, null, null, null, null]);
});
