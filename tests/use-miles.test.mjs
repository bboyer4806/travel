import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as budget from "../src/lib/budget.ts";
import * as destinationLabel from "../src/lib/destination-label.ts";
import { pageHelp } from "../src/lib/help.ts";
import * as money from "../src/lib/money.ts";
import * as transportation from "../src/lib/transportation-methods.ts";
import * as tripBestTime from "../src/lib/trip-best-time.ts";
import * as tripDates from "../src/lib/trip-dates.ts";
import * as tripSort from "../src/lib/trip-sort.ts";
import * as tripTags from "../src/lib/trip-tags.ts";
import { addDestination, setup } from "./budget-fixtures.mjs";
import { contrast, cssRules } from "./css-rules.mjs";

const { calculateBudget } = budget;

// TRA-187: Use miles, a switch in Between the places while any of the trip's flights has miles, shows the trip estimate
// as if each flight with miles were paid with them, leaving those flights' prices out. Like Sort by on All trips
// (TRA-177), it is the page's own state: off each time the trip's page opens, and turning it on or off saves nothing.
// Everywhere else, prices count. The trip's page is rendered by the planner with a small hook harness, as in
// entry-visa-fees.test.mjs, with the connections' flight details, and its saves made by the store. No browser or server
// is involved.

/** A connection's save as its editor sends it, every field included, by default a flight without a price. */
const legSave = (id, overrides = {}) => ({ type: "leg.save", id, method: "Flight", price: "", miscAmount: "", departure: "", arrival: "", url: "", notes: "", ...overrides });

/**
 * A trip for two from Boston to London and Paris, with each stay's nights, hotel and miscellaneous amounts: a flight
 * there for $1,250 with 85,000 miles and $45.25 spent on the way, a train between for $120, and a flight home with
 * 60,000 miles and $30 spent on the way, without a price. Its connections' IDs, in route order, come with it.
 */
function milesTrip(t) {
  const { store, tripId } = setup(t);
  const amounts = { nights: 2, hotelNightlyAmount: "100", miscDailyAmount: "10" };
  addDestination(store, tripId, { city: "London", ...amounts });
  addDestination(store, tripId, { city: "Paris", ...amounts });
  const [there, between, home] = store.getTripSnapshot(tripId).data.legs.map((leg) => leg.id);
  store.applyMutation(legSave(there, { price: "1250", miscAmount: "45.25", milesRequired: 85000 }));
  store.applyMutation(legSave(between, { method: "Train", price: "120" }));
  store.applyMutation(legSave(home, { miscAmount: "30", milesRequired: 60000 }));
  return { store, tripId, there, between, home };
}

// The trip's page, as `/trips/<trip ID>` renders it for its owner.
const compile = (file) => ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
function load(file, require, globals = {}) {
  const exports = {};
  runInNewContext(compile(file), { exports, require, ...globals });
  return exports;
}
const element = (type, props) => ({ type, props });
/** A submitted form's fields, as the planner reads them from the form's elements. */
class FormData {
  constructor(form) { this.fields = form.fields; }
  get(name) { return name in this.fields ? this.fields[name] : null; }
  has(name) { return name in this.fields; }
  getAll(name) { return name in this.fields ? [this.fields[name]] : []; }
}
class HTMLElement {}
/** A rendered host element and the host elements in it, in order. */
const within = (node) => typeof node === "string" ? [] : [node, ...node.props.children.flatMap(within)];
/** A rendered host element's text, with what only screen readers read. */
const text = (node) => typeof node === "string" ? node : node.props.children.map(text).join("");
/** A rendered host element's text as the page shows it, without what only screen readers read. */
const shown = (node) => typeof node === "string" ? node : String(node.props.className ?? "").split(" ").includes("sr-only") ? "" : node.props.children.map(shown).join("");
/** Each link to an amount's editor in a rendered element, in order. */
const links = (node) => within(node).filter((child) => child.type === "button" && String(child.props.className).split(" ").includes("unset-amount"));

/** A planner page for the owner: `pageProps` from the store, its saves, and ways to use it. */
function plannerPage(store, pageProps) {
  const slots = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(current) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current };
      return slots[index];
    },
    // A callback is kept until one of its dependencies changes.
    useCallback(callback, deps) {
      const index = cursor++;
      const saved = slots[index];
      if (!saved || deps.some((dep, at) => !Object.is(dep, saved.deps[at]))) slots[index] = { callback, deps };
      return slots[index].callback;
    },
    useId: () => "id-" + cursor++,
    // A transition finishes at once. Effects run only in a browser.
    useTransition: () => [false, (work) => work()],
    useEffect: () => {},
  };
  const sent = [];
  const document = { activeElement: null };
  const cssModule = { default: new Proxy({}, { get: (_, key) => String(key) }) };
  const modules = {
    react, "react/jsx-runtime": { jsx: element, jsxs: element, Fragment: "fragment" },
    "lucide-react": new Proxy({}, { get: (_, name) => "icon:" + String(name) }),
    "next/link": { default: ({ children, ...props }) => element("a", { ...props, children }) },
    "next/navigation": { useRouter: () => ({ push() {}, refresh() {} }), unstable_isUnrecognizedActionError: () => false },
    // The page's save, made by the store as the signed-in owner. Each change sent is kept as this file's object.
    "@/app/actions": { mutatePlanner: async (mutation) => { sent.push({ ...mutation }); return { ok: true, ...store.applyMutation(mutation) }; } },
    "@/lib/budget": budget, "@/lib/destination-label": destinationLabel, "@/lib/money": money, "@/lib/trip-dates": tripDates, "@/lib/trip-sort": tripSort, "@/lib/trip-tags": tripTags, "@/lib/trip-best-time": tripBestTime,
    // Which connections are flights, and so which have miles, as each card shows them.
    "@/lib/transportation-methods": transportation,
    "@/components/trip-drag": { useTripDrag: () => ({ card: () => ({}), handle: () => ({}), announcement: "" }) },
  };
  // Every other module is one the estimate and the connections here don't need: each of its exports renders, and returns, nothing.
  const unused = new Proxy({}, { get: () => () => null });
  const require = (name) => name.endsWith(".module.css") ? cssModule : modules[name] ?? unused;
  modules["@/components/focus-after"] = load("../src/components/focus-after.ts", require, { document });
  modules["@/components/destination-budget"] = load("../src/components/destination-budget.tsx", require);
  modules["@/components/connection-flight"] = load("../src/components/connection-flight.tsx", require);
  const { default: PlannerApp } = load("../src/components/planner-app.tsx", require, { FormData, document, HTMLElement });
  /** An element as the browser has it: host elements with their children rendered, and text, each component and fragment rendered in its place. */
  function render(node) {
    if (Array.isArray(node)) return [...node].flatMap(render);
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node !== "object") return [String(node)];
    if (typeof node.type === "function") return render(node.type(node.props));
    if (node.type === "fragment") return render(node.props.children);
    return [{ type: node.type, props: { ...node.props, children: render(node.props.children) } }];
  }
  let props;
  let rendered;
  /** The page as it renders now, twice, as React renders again at once when the page loads again. A closed editor's state is dropped. */
  const show = () => { for (let pass = 0; pass < 2; pass++) { cursor = 0; rendered = render(PlannerApp(props)); slots.length = cursor; } };
  /** Loads the page again, as it does after a save. */
  const reload = () => { props = pageProps(); show(); };
  reload();
  const all = () => rendered.flatMap(within);
  const editor = () => all().find((node) => node.type === "dialog" && node.props.className === "editor-dialog");
  const page = {
    sent,
    /** The trip estimate. */
    estimate: () => all().find((node) => node.props.className === "budget-panel"),
    /** Between the places' heading. */
    heading: () => all().find((node) => node.type === "section" && node.props.className === "travel-section").props.children[0],
    /** The Use miles switch, or undefined while the page has none. */
    switch: () => all().find((node) => node.type === "button" && node.props.role === "switch"),
    /** What each connection's card shows of its price, miles and spending on the way, in route order. */
    cards: () => all().filter((node) => node.type === "article" && node.props.className === "travel-card")
      .map((card) => within(card).filter((node) => node.type === "span" && String(node.props.className).split(" ").includes("price")).map(text)),
    button: (label) => all().find((node) => node.type === "button" && text(node) === label),
    click(button) { button.props.onClick({ currentTarget: button }); show(); },
    /** Opens an amount's editor from its link, and closes it with Cancel: its title and the connection it plans. */
    open(link) {
      page.click(link);
      const opened = { title: text(within(editor()).find((node) => node.type === "h2")), route: text(within(editor()).find((node) => node.props.className === "form-route wide")) };
      page.click(page.button("Cancel"));
      return opened;
    },
    /** Submits the open editor with `fields`, waits for its save, and loads the page again. */
    async submit(fields) {
      all().find((node) => node.type === "form").props.onSubmit({ preventDefault() {}, currentTarget: { fields } });
      await new Promise((resolve) => setImmediate(resolve));
      reload();
    },
  };
  return page;
}
const tripPage = (store, tripId) => plannerPage(store, () => { const { data, access, library } = store.getTripSnapshot(tripId); return { initialData: data, access: { [tripId]: access }, library, tripId }; });
/** The trip estimate's rows, as [category, what it shows]. */
const rows = (page) => page.estimate().props.children.find((child) => child.type === "dl").props.children.map((row) => row.props.children.map(shown));
/** The trip estimate's total and its status. */
const total = (page) => page.estimate().props.children.find((child) => child.props.className === "budget-total").props.children.map(text);
/** What the trip estimate says is still needed. */
const note = (page) => text(page.estimate().props.children.find((child) => child.props.className === "budget-note").props.children.find((child) => child.type === "p"));
/** Travel's links in the trip estimate: its count of missing prices and its Not estimated, while it shows them. */
const travelLinks = (page) => links(page.estimate()).filter((link) => text(link).includes("the price of travel"));

/** The estimate's rows with every price counted. */
const PRICED = [
  ["Travel1 not estimated", "$1,370"], ["Transit miscellaneous", "$75.25"], ["Entry / visa fees", "Not set"], ["Hotels", "$400"],
  ["Activities", "$0"], ["Food", "$0"], ["Shopping", "Not set"], ["At home", "$0"], ["Miscellaneous", "$40"],
];

test("Between the places shows Use miles while a flight has miles, as a switch in its heading, off each time the trip's page opens (TRA-187)", (t) => {
  const { store, tripId, there, home } = milesTrip(t);
  // Miles saved on a connection that is no longer a flight don't count, as its card doesn't show them.
  store.applyMutation(legSave(there, { price: "1250", miscAmount: "45.25", milesRequired: null }));
  store.applyMutation(legSave(home, { method: "Train", miscAmount: "30" }));
  assert.equal(store.getSnapshot().legs.find((leg) => leg.id === home).milesRequired, 60000, "the train keeps the miles saved while it was a flight");
  const none = tripPage(store, tripId);
  assert.equal(none.switch(), undefined, "without a flight with miles, there is no switch");
  assert.deepEqual(none.heading().props.children.map((child) => child.type), ["div", "icon:Plane"], "and the heading is as before");

  // A flight's miles show it, 0 included, as its card shows them.
  store.applyMutation(legSave(there, { price: "1250", miscAmount: "45.25", milesRequired: 0 }));
  const page = tripPage(store, tripId);
  assert.deepEqual(page.heading().props.children.map((child) => child.type), ["div", "button", "icon:Plane"], "in the heading, after its name and before its plane");
  assert.equal(text(page.heading().props.children[0]), "GETTING THERE & BACKBetween the places");
  const control = page.switch();
  assert.deepEqual([control.props.type, control.props.role, control.props["aria-checked"], control.props.className, shown(control)],
    ["button", "switch", false, "miles-switch", "Use miles"], "a switch named Use miles, off");
  page.click(control);
  assert.equal(page.switch().props["aria-checked"], true, "turned on");
  page.click(page.switch());
  assert.equal(page.switch().props["aria-checked"], false, "and off again");
  page.click(page.switch());
  assert.equal(tripPage(store, tripId).switch().props["aria-checked"], false, "opening the page again starts it off");
  assert.deepEqual(page.sent, [], "turning it on and off saves nothing");
});

test("turning Use miles on leaves each flight with miles out of Travel and the total, keeps their spending on the way, and saves nothing (TRA-187)", (t) => {
  const { store, tripId } = milesTrip(t);
  const before = store.getSnapshot();
  const page = tripPage(store, tripId);
  assert.deepEqual(rows(page), PRICED, "off, every price counts, and the flight home still needs one");
  assert.deepEqual([total(page), note(page)], [["$1,885.25", "Partial estimate"], "1 detail still needs an estimate or a choice."]);
  assert.deepEqual(travelLinks(page).map(text), ["1 not estimated: add the price of travel from Paris to Boston"]);
  const cards = [["$1,250", "85,000 miles required", "Miscellaneous spending: $45.25"], ["$120"], ["Not estimated · Needs estimate", "60,000 miles required", "Miscellaneous spending: $30"]];
  assert.deepEqual(page.cards(), cards);

  page.click(page.switch());
  assert.deepEqual(rows(page), [["Travel", "$120"], ...PRICED.slice(1)], "on, Travel is the train's price alone, and Transit miscellaneous still has the flights' spending");
  assert.deepEqual([total(page), note(page)], [["$635.25", "Estimated total"], "All required estimates are added."], "the flight home is no longer a missing estimate");
  assert.deepEqual(travelLinks(page), [], "so Travel has nothing to enter");
  assert.deepEqual(page.cards(), cards, "each card shows its price and miles as before");
  assert.deepEqual(page.sent, [], "turning it on sends no save");
  assert.deepEqual(store.getSnapshot(), before, "and changes nothing saved");
  const prices = calculateBudget(store.getSnapshot(), tripId);
  assert.deepEqual(store.getHomeOverview().budgets[tripId], prices, "All trips counts every price");
  assert.deepEqual(store.aiTrip(tripId).budget, prices, "as do ChatGPT and Claude");

  page.click(page.switch());
  assert.deepEqual(rows(page), PRICED, "off again, the estimate is as before");
  assert.deepEqual([total(page), note(page)], [["$1,885.25", "Partial estimate"], "1 detail still needs an estimate or a choice."]);
  assert.deepEqual(page.sent, []);
});

test("with Use miles on, Travel's links skip each flight with miles, saving keeps it on, and with every connection a flight with miles, Travel is $0 (TRA-187)", async (t) => {
  const { store, tripId, there, between } = milesTrip(t);
  // Neither the flight there nor the train between has a price.
  store.applyMutation(legSave(there, { miscAmount: "45.25", milesRequired: 85000 }));
  store.applyMutation(legSave(between, { method: "Train" }));
  const page = tripPage(store, tripId);
  const plans = (route) => ({ title: "Plan this connection", route });
  assert.deepEqual(rows(page)[0], ["Travel3 not estimated", "Not estimated"]);
  assert.deepEqual(travelLinks(page).map((link) => page.open(link)), [plans("Boston to London"), plans("Boston to London")]);

  page.click(page.switch());
  assert.deepEqual(rows(page)[0], ["Travel1 not estimated", "$0"], "the flights paid with miles are $0, and the train still needs its price");
  assert.equal(note(page), "1 detail still needs an estimate or a choice.");
  assert.deepEqual(travelLinks(page).map((link) => page.open(link)), [plans("London to Paris")], "its count, the one link beside an amount, opens the train's connection");

  // Entering the train's price saves only that, and the page shows the save with Use miles still on, as Sort by stays chosen.
  page.click(travelLinks(page)[0]);
  await page.submit({ method: "Train", price: "120", miscAmount: "", departure: "", arrival: "", travelNights: "", notes: "" });
  assert.deepEqual(page.sent.map(({ type, id, price }) => [type, id, price]), [["leg.save", between, "120"]]);
  assert.equal(page.switch().props["aria-checked"], true);
  assert.deepEqual(rows(page)[0], ["Travel", "$120"]);
  assert.deepEqual(total(page), ["$635.25", "Estimated total"]);

  store.applyMutation(legSave(between, { price: "120", milesRequired: 20000 }));
  const flights = tripPage(store, tripId);
  assert.deepEqual(rows(flights)[0], ["Travel2 not estimated", "$120"], "off, the flights' prices count");
  flights.click(flights.switch());
  assert.deepEqual(rows(flights), [["Travel", "$0"], ...PRICED.slice(1)], "on, with every connection a flight with miles, Travel is $0");
  assert.deepEqual(total(flights), ["$515.25", "Estimated total"]);
});

test("Use miles is 44 pixels tall on touchscreens, with a legible label, and its track and knob show whether it's on at 3:1 contrast (TRA-187)", () => {
  const rules = cssRules("../src/app/globals.css");
  const rule = (selector, atRule = null) => rules.find(([selectors, , at]) => selectors === selector && at === atRule)?.[1] ?? assert.fail(selector);
  const root = rule(":root");
  const color = (value) => value.startsWith("var(") ? root[value.slice(4, -1)] : value;
  const page = root["--paper"];
  assert.equal(rule(".miles-switch", "@media(pointer:coarse)")["min-height"], "44px");
  assert.ok(contrast(color(rule(".miles-switch").color), page) >= 4.5, "its label");
  // Its state is the button's, so the switch shows what screen readers announce.
  const knob = color(rule(".miles-switch-track::after").background);
  for (const selector of [".miles-switch-track", '.miles-switch[aria-checked="true"] .miles-switch-track']) {
    const track = color(rule(selector).background);
    assert.ok(contrast(track, page) >= 3 && contrast(knob, track) >= 3, selector + ": " + track);
  }
  assert.equal(rule('.miles-switch[aria-checked="true"] .miles-switch-track::after').transform, "translateX(16px)", "on, the knob is at the track's end");
});

test("the trip's Help says what Use miles does (TRA-187)", () => {
  assert.ok(pageHelp("/trips/t1").points.some((point) => point.includes("Use miles")));
});
