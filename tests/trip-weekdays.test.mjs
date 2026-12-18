import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as budget from "../src/lib/budget.ts";
import * as destinationLabel from "../src/lib/destination-label.ts";
import * as money from "../src/lib/money.ts";
import * as tripBestTime from "../src/lib/trip-best-time.ts";
import * as tripCalendar from "../src/lib/trip-calendar.ts";
import * as tripDates from "../src/lib/trip-dates.ts";
import * as tripSort from "../src/lib/trip-sort.ts";
import * as tripTags from "../src/lib/trip-tags.ts";
import { ValidationError } from "../src/lib/store.ts";
import { aiSetup } from "./ai-fixtures.mjs";
import { addDestination, candidateInput, fileDatabase, newItem, setup, stopEdit, tripInput } from "./budget-fixtures.mjs";
import { createOwnedStore } from "./owned-store.mjs";

// TRA-54: a trip's dates and each destination's arrival and departure, all worked out from its start date, its
// destinations' order and nights (TRA-61) and its connections' nights spent traveling (TRA-185), show with their weekdays
// wherever they show, or say they can't be worked out yet. Nothing is scheduled for an idea, and nothing is guessed.

const { addNights, formatCalendarDate } = tripDates;
const { tripVisits } = budget;

/** A trip's connections for `stops` in route order, none with nights spent traveling. */
const connections = (stops) => {
  const route = [null, ...stops.map((stop) => stop.id), null];
  return route.slice(1).map((toId, index) => ({ fromId: route[index], toId, travelNights: 0 }));
};
/** Each stay's arrival and departure, and the trip's end, as they read on the trip's page, worked out and read by `dates`. */
function labels(startDate, stops, dates = tripDates) {
  const sequence = dates.sequenceDates(startDate, stops, connections(stops));
  const read = dates.formatCalendarDate;
  return { stays: sequence.destinations.map((stay) => [stay.id, read(stay.arrivalDate), read(stay.departureDate)]), end: read(sequence.endDate) };
}

test("each date reads with its own weekday, Sunday to Saturday, and a date that can't be worked out yet says so (TRA-54)", () => {
  assert.deepEqual(["2027-06-06", "2027-06-07", "2027-06-08", "2027-06-09", "2027-06-10", "2027-06-11", "2027-06-12"].map(formatCalendarDate),
    ["Sun, Jun 6, 2027", "Mon, Jun 7, 2027", "Tue, Jun 8, 2027", "Wed, Jun 9, 2027", "Thu, Jun 10, 2027", "Fri, Jun 11, 2027", "Sat, Jun 12, 2027"]);
  for (const unknown of [null, undefined]) assert.equal(formatCalendarDate(unknown), "Not yet calculable");
  // A week of one-night stays from a Saturday arrives on every day of the week once.
  const week = ["one", "two", "three", "four", "five", "six", "seven"].map((id) => ({ id, nights: 1 }));
  assert.deepEqual(labels("2027-06-05", week).stays.map(([, arrival]) => arrival.slice(0, 3)), ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"]);
  assert.equal(labels("2027-06-05", week).end, "Sat, Jun 12, 2027");
});

test("February 29 comes only in leap years, and the dates after it keep their weekdays (TRA-54)", (t) => {
  // 2028 and 2000 are leap years; 2027 isn't, nor is 2100, a century not divisible by 400.
  assert.deepEqual([["2028-02-28", 1], ["2028-02-28", 2], ["2027-02-28", 1], ["2000-02-28", 1], ["2100-02-28", 1]].map(([date, nights]) => formatCalendarDate(addNights(date, nights))),
    ["Tue, Feb 29, 2028", "Wed, Mar 1, 2028", "Mon, Mar 1, 2027", "Tue, Feb 29, 2000", "Mon, Mar 1, 2100"]);
  const stops = [{ id: "Lisbon", nights: 2 }, { id: "Madrid", nights: 3 }];
  assert.deepEqual(labels("2028-02-27", stops), {
    stays: [["Lisbon", "Sun, Feb 27, 2028", "Tue, Feb 29, 2028"], ["Madrid", "Tue, Feb 29, 2028", "Fri, Mar 3, 2028"]], end: "Fri, Mar 3, 2028",
  });
  assert.deepEqual(labels("2027-02-27", stops), {
    stays: [["Lisbon", "Sat, Feb 27, 2027", "Mon, Mar 1, 2027"], ["Madrid", "Mon, Mar 1, 2027", "Thu, Mar 4, 2027"]], end: "Thu, Mar 4, 2027",
  });
  // Only a real day starts a trip.
  const { store, tripId } = setup(t);
  for (const startDate of ["2027-02-29", "2100-02-29"]) assert.throws(() => store.applyMutation(tripInput({ id: tripId, startDate })), ValidationError);
  store.applyMutation(tripInput({ id: tripId, startDate: "2000-02-29" }));
  assert.equal(formatCalendarDate(store.getSnapshot().trips[0].startDate), "Tue, Feb 29, 2000");
});

test("a trip's dates and weekdays are the same in every time zone, whichever clock changes a stay spans (TRA-54)", async (t) => {
  const saved = process.env.TZ;
  t.after(() => { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; });
  // Each stay spans a change of the clocks: spring in the United States, then in Europe, autumn in Australia, then in
  // Europe, and in the United States.
  const stops = [{ id: "Washington", nights: 2 }, { id: "London", nights: 14 }, { id: "Sydney", nights: 7 }, { id: "Paris", nights: 210 }, { id: "New York", nights: 7 }];
  const expected = {
    stays: [
      ["Washington", "Sat, Mar 13, 2027", "Mon, Mar 15, 2027"], ["London", "Mon, Mar 15, 2027", "Mon, Mar 29, 2027"], ["Sydney", "Mon, Mar 29, 2027", "Mon, Apr 5, 2027"],
      ["Paris", "Mon, Apr 5, 2027", "Mon, Nov 1, 2027"], ["New York", "Mon, Nov 1, 2027", "Mon, Nov 8, 2027"],
    ],
    end: "Mon, Nov 8, 2027",
  };
  // Zones whose clocks change then, one by half an hour, and the zones furthest ahead of and behind UTC.
  for (const zone of ["UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Paris", "Australia/Sydney", "Australia/Lord_Howe", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    process.env.TZ = zone;
    // A browser in the zone loads its own copy of the code that works dates out and reads them, with the zone's clock.
    const zoned = await import(`../src/lib/trip-dates.ts?zone=${zone}`);
    assert.deepEqual(labels("2027-03-13", stops, zoned), expected, zone);
    // A server in the zone saves the same dates.
    const { store, tripId } = setup(t, tripInput({ startDate: "2027-03-13" }));
    for (const stop of stops) addDestination(store, tripId, { city: stop.id, nights: stop.nights });
    const snapshot = store.getSnapshot();
    const stays = tripVisits(snapshot, tripId).map(({ stop, visit }) => [visit.city, zoned.formatCalendarDate(stop.arrivalDate), zoned.formatCalendarDate(stop.departureDate)]);
    assert.deepEqual({ stays, end: zoned.formatCalendarDate(snapshot.trips[0].endDate) }, expected, zone);
  }
});

// Planner pages, rendered by the planner from what the store gives `/`, `/trips/<trip ID>` and `/destinations/<ID>`, with a
// small hook harness that keeps state between renders, as React does. No browser is involved.
const element = (type, props) => ({ type, props });
const compiled = new Map();
function load(file, require) {
  if (!compiled.has(file)) {
    compiled.set(file, ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  const exports = {};
  runInNewContext(compiled.get(file), { exports, require });
  return exports;
}
function render(node) {
  if (Array.isArray(node)) return [...node].flatMap(render);
  if (node === null || node === undefined || typeof node === "boolean" || node === "") return [];
  if (typeof node !== "object") return [String(node)];
  if (typeof node.type === "function") return render(node.type(node.props));
  if (node.type === "fragment") return render(node.props.children);
  return [{ type: node.type, props: { ...node.props, children: render(node.props.children) } }];
}
/** A rendered host element and the host elements in it, in order. */
const within = (node) => typeof node === "string" ? [] : [node, ...node.props.children.flatMap(within)];
const text = (node) => typeof node === "string" ? node : node.props.children.map(text).join("");
const classes = (node) => String(node.props.className ?? "").split(" ");

/** A planner page as the owner loads it, from `props`, and the buttons it has. */
function plannerPage(props) {
  const slots = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(current) { const index = cursor++; if (!(index in slots)) slots[index] = { current }; return slots[index]; },
    useId: () => "id-" + cursor++,
    // A transition finishes at once, and effects, which run only in a browser, don't run.
    useTransition: () => [false, (work) => work()],
    useEffect: () => {},
    useEffectEvent: (handler) => handler,
  };
  const modules = {
    react, "react/jsx-runtime": { jsx: element, jsxs: element, Fragment: "fragment" },
    "lucide-react": new Proxy({}, { get: (_, name) => "icon:" + String(name) }),
    "next/link": { default: ({ children, ...props }) => element("a", { ...props, children }) },
    "next/navigation": { useRouter: () => ({ push() {}, refresh() {} }), unstable_isUnrecognizedActionError: () => false },
    "@/lib/budget": budget, "@/lib/destination-label": destinationLabel, "@/lib/money": money, "@/lib/trip-dates": tripDates, "@/lib/trip-sort": tripSort,
    "@/lib/trip-calendar": tripCalendar, "@/lib/trip-best-time": tripBestTime, "@/lib/trip-tags": tripTags,
  };
  // Every other module is one these checks don't need: each of its exports renders, and returns, nothing.
  const unused = new Proxy({}, { get: () => () => null });
  const cssModule = { default: new Proxy({}, { get: (_, name) => String(name) }) };
  const require = (name) => name.endsWith(".module.css") ? cssModule : modules[name] ?? unused;
  modules["@/components/trip-drag"] = load("../src/components/trip-drag.ts", require);
  modules["@/components/destination-budget"] = load("../src/components/destination-budget.tsx", require);
  modules["@/components/trip-calendar"] = load("../src/components/trip-calendar.tsx", require);
  const { default: PlannerApp } = load("../src/components/planner-app.tsx", require);
  let shown;
  const show = () => { for (let pass = 0; pass < 2; pass++) { cursor = 0; shown = render(PlannerApp(props)); } };
  show();
  const all = () => shown.flatMap(within);
  return {
    all,
    click(label) { const button = all().find((node) => node.type === "button" && text(node) === label) ?? assert.fail("No button " + label); button.props.onClick({ currentTarget: button }); show(); },
  };
}
const tripPage = (store, tripId) => { const { data, access, library } = store.getTripSnapshot(tripId); return plannerPage({ initialData: data, access: { [tripId]: access }, library, tripId }); };
const homePage = (store) => { const { data, budgets, access } = store.getHomeOverview(); return plannerPage({ initialData: data, initialBudgets: budgets, access }); };
const destinationPage = (store, id) => { const { data, access } = store.getDestinationSnapshot(id); return plannerPage({ initialData: data, destinationAccess: { [id]: access }, destinationId: id }); };

/** The dates a trip's page shows below its name, or All trips' first card shows. */
const heading = (page) => text(page.all().find((node) => classes(node).includes("trip-meta")).props.children[0]);
/** Each destination card's name, nights and dates on a trip's page, in route order, with its note about them. */
const cards = (page) => page.all().filter((node) => node.type === "article" && classes(node).includes("destination-card")).map((card) => {
  const dates = within(card).find((node) => classes(node).includes("destination-dates"));
  const [nights, list, note] = dates.props.children;
  return [text(within(card).find((node) => node.type === "h3")), text(nights), ...within(list).filter((node) => node.type === "dd").map(text), text(note)];
});
/** The date each stay's first and last calendar lines fall on, as its day's heading shows it: each destination's arrival and departure. */
function calendarDates(page) {
  const days = page.all().filter((node) => node.type === "li" && node.props.className === "day")
    // A day's date follows the comma only screen readers read.
    .map((day) => ({ date: within(day).find((node) => node.props.className === "date").props.children.at(-1), lines: within(day).filter((node) => node.props.className === "event").map(text) }));
  const dayOf = (line) => days.find((day) => day.lines.some((item) => item.startsWith(line)))?.date;
  return (place) => [dayOf("Arrive in " + place) ?? dayOf("Visit " + place), dayOf("Depart " + place) ?? dayOf("Visit " + place)];
}
/** What a destination's page lists for each trip that visits it: the trip and its stay's nights and dates. */
const inYourTrips = (page) => page.all().find((node) => node.type === "ul" && classes(node).includes("destination-trips")).props.children
  .map((item) => [text(item.props.children[0]), text(item.props.children[1])]);

const CALCULATED = "Calculated from the trip start, destination order, nights, and nights spent traveling.";
const INCOMPLETE = "Enter the trip start date and nights for this and every preceding destination to calculate dates.";

/** Lisbon for three nights, a same-day visit to Porto, and Madrid for two, from a Saturday. */
function iberia(t, trip = tripInput({ name: "Iberia", startDate: "2027-06-05" })) {
  const { store, tripId } = setup(t, trip);
  return { store, tripId, lisbon: addDestination(store, tripId, { city: "Lisbon", nights: 3 }), porto: addDestination(store, tripId, { city: "Porto", nights: 0 }), madrid: addDestination(store, tripId, { city: "Madrid", nights: 2 }) };
}

test("a trip's page shows its start and end, and each destination's arrival and departure, with their weekdays, as its Calendar dates the same days (TRA-54)", (t) => {
  const { store, tripId, lisbon } = iberia(t);
  const page = tripPage(store, tripId);
  // The trip ends its start date plus every destination's nights later, when it leaves its last destination.
  assert.equal(heading(page), "Sat, Jun 5, 2027 → Thu, Jun 10, 2027");
  assert.deepEqual(cards(page), [
    ["Lisbon", "3 nights", "Sat, Jun 5, 2027", "Tue, Jun 8, 2027", CALCULATED],
    ["Porto", "0 nights", "Tue, Jun 8, 2027", "Tue, Jun 8, 2027", CALCULATED],
    ["Madrid", "2 nights", "Tue, Jun 8, 2027", "Thu, Jun 10, 2027", CALCULATED],
  ]);
  const calendar = calendarDates(page);
  for (const [place, , arrival, departure] of cards(page)) assert.deepEqual(calendar(place), [arrival, departure], place);
  // All trips and the destination's page show the same dates.
  assert.equal(heading(homePage(store)), "Sat, Jun 5, 2027 → Thu, Jun 10, 2027");
  assert.deepEqual(inYourTrips(destinationPage(store, lisbon)), [["Iberia", "3 nights · Sat, Jun 5, 2027 → Tue, Jun 8, 2027"]]);
});

test("changing the start date, a destination's nights or the order dates and labels every later day again, keeping each destination's ideas and churches (TRA-54)", (t) => {
  const { store, tripId, lisbon, madrid } = iberia(t);
  store.applyMutation(candidateInput(lisbon, "activities", { name: "Tram 28" }));
  store.applyMutation({ type: "church.save", ...newItem(), destinationId: lisbon, name: "Sé de Lisboa", address: "", denomination: "", url: "", massTimes: [] });
  const { candidates, churches } = store.getSnapshot();
  const dates = () => { const page = tripPage(store, tripId); return [heading(page), ...cards(page).map(([place, nights, arrival, departure]) => `${place}, ${nights}: ${arrival} → ${departure}`)]; };

  store.applyMutation(tripInput({ id: tripId, name: "Iberia", startDate: "2028-02-27" }));
  assert.deepEqual(dates(), ["Sun, Feb 27, 2028 → Fri, Mar 3, 2028",
    "Lisbon, 3 nights: Sun, Feb 27, 2028 → Wed, Mar 1, 2028", "Porto, 0 nights: Wed, Mar 1, 2028 → Wed, Mar 1, 2028", "Madrid, 2 nights: Wed, Mar 1, 2028 → Fri, Mar 3, 2028"]);
  store.applyMutation(stopEdit(lisbon, { nights: 1 }));
  assert.deepEqual(dates(), ["Sun, Feb 27, 2028 → Wed, Mar 1, 2028",
    "Lisbon, 1 night: Sun, Feb 27, 2028 → Mon, Feb 28, 2028", "Porto, 0 nights: Mon, Feb 28, 2028 → Mon, Feb 28, 2028", "Madrid, 2 nights: Mon, Feb 28, 2028 → Wed, Mar 1, 2028"]);
  store.applyMutation({ type: "stop.move", id: madrid, direction: "up" });
  assert.deepEqual(dates(), ["Sun, Feb 27, 2028 → Wed, Mar 1, 2028",
    "Lisbon, 1 night: Sun, Feb 27, 2028 → Mon, Feb 28, 2028", "Madrid, 2 nights: Mon, Feb 28, 2028 → Wed, Mar 1, 2028", "Porto, 0 nights: Wed, Mar 1, 2028 → Wed, Mar 1, 2028"]);
  assert.deepEqual([store.getSnapshot().candidates, store.getSnapshot().churches], [candidates, churches], "date changes keep every saved idea and church");
});

test("without a start date or a destination's nights, its dates and every later one say they can't be worked out yet, and none is guessed (TRA-54)", (t) => {
  const { store, tripId, lisbon, porto, madrid } = iberia(t, tripInput({ name: "Iberia", dateLabel: "" }));
  store.applyMutation(stopEdit(porto, { nights: null }));
  const stays = (page) => cards(page).map(([place, nights, arrival, departure, note]) => [place, nights, arrival, departure, note === CALCULATED]);
  const listed = (id) => inYourTrips(destinationPage(store, id))[0][1];

  // No start date: the trip's dates are to be decided, and no destination has dates.
  let page = tripPage(store, tripId);
  assert.equal(heading(page), "Dates to be decided");
  assert.deepEqual(cards(page).map((card) => card.slice(2)), Array(3).fill(["Not yet calculable", "Not yet calculable", INCOMPLETE]));
  assert.deepEqual([listed(lisbon), listed(porto), listed(madrid)], ["3 nights · Dates not yet calculable", "Nights unknown · Dates not yet calculable", "2 nights · Dates not yet calculable"]);
  assert.equal(heading(homePage(store)), "Whenever the time is right");

  // A start date dates the destinations up to the one without nights, which, with every destination after it and the trip's end, waits for them.
  store.applyMutation(tripInput({ id: tripId, name: "Iberia", dateLabel: "", startDate: "2027-06-05" }));
  page = tripPage(store, tripId);
  assert.equal(heading(page), "Sat, Jun 5, 2027 → Not yet calculable");
  assert.deepEqual(stays(page), [
    ["Lisbon", "3 nights", "Sat, Jun 5, 2027", "Tue, Jun 8, 2027", true],
    ["Porto", "Nights unknown", "Not yet calculable", "Not yet calculable", false],
    ["Madrid", "2 nights", "Not yet calculable", "Not yet calculable", false],
  ]);
  assert.deepEqual([listed(lisbon), listed(porto), listed(madrid)], ["3 nights · Sat, Jun 5, 2027 → Tue, Jun 8, 2027", "Nights unknown · Dates not yet calculable", "2 nights · Dates not yet calculable"]);

  // Its nights complete the trip's dates.
  store.applyMutation(stopEdit(porto, { nights: 0 }));
  page = tripPage(store, tripId);
  assert.equal(heading(page), "Sat, Jun 5, 2027 → Thu, Jun 10, 2027");
  assert.ok(stays(page).every((stay) => stay[4]), "every destination's dates are calculated");
});

test("a trip's start date, destinations' order and nights, and the dates and weekdays they give, are the same after Travel opens its database again (TRA-54)", (t) => {
  const path = fileDatabase(t);
  let store = createOwnedStore(path);
  try {
    const tripId = store.applyMutation(tripInput({ name: "Iberia", startDate: "2027-06-05" })).id;
    const madrid = addDestination(store, tripId, { city: "Madrid", nights: 2 });
    addDestination(store, tripId, { city: "Lisbon", nights: 3 });
    store.applyMutation({ type: "stop.move", id: madrid, direction: "down" });
    const read = () => { const page = tripPage(store, tripId); return { heading: heading(page), cards: cards(page), listed: inYourTrips(destinationPage(store, madrid)) }; };
    const saved = [store.getSnapshot(), read()];
    assert.deepEqual(saved[1].cards.map((card) => card.slice(0, 4)), [["Lisbon", "3 nights", "Sat, Jun 5, 2027", "Tue, Jun 8, 2027"], ["Madrid", "2 nights", "Tue, Jun 8, 2027", "Thu, Jun 10, 2027"]]);
    store.close(); store = null;
    store = createOwnedStore(path);
    assert.deepEqual([store.getSnapshot(), read()], saved);
  } finally { store?.close(); }
});

test("the trip's editor takes its start date alone, and shows the trip end it gives, which nothing edits (TRA-54)", (t) => {
  const { store, tripId } = iberia(t);
  const page = tripPage(store, tripId);
  page.click("Edit trip");
  const dialog = page.all().find((node) => node.type === "dialog");
  assert.deepEqual(within(dialog).filter((node) => node.type === "input" && ["date", "time", "datetime-local"].includes(node.props.type)).map((node) => node.props.name), ["startDate"]);
  assert.ok(within(dialog).some((node) => node.type === "p" && text(node) === "Trip end (calculated after saving): Thu, Jun 10, 2027"));
});

test("ChatGPT and Claude's proposals show the dates they move with their weekdays (TRA-54)", (t) => {
  const { store, owner, ownerTrip, propose } = aiSetup(t);
  store.applyMutation(owner, tripInput({ id: ownerTrip, name: "Owner trip", startDate: "2027-06-05" }));
  const lisbon = store.applyMutation(owner, { type: "stop.add", tripId: ownerTrip, city: "Lisbon" }).id;
  store.applyMutation(owner, { type: "destination.save", id: lisbon, stopId: lisbon, nights: 3 });
  const proposal = propose([tripInput({ id: ownerTrip, name: "Owner trip", startDate: "2028-02-27" })]);
  assert.deepEqual(proposal.preview[0].records.flatMap((record) => record.fields), [
    { name: "Start date", before: "Sat, Jun 5, 2027", after: "Sun, Feb 27, 2028" },
    { name: "Arrival", before: "Sat, Jun 5, 2027", after: "Sun, Feb 27, 2028" },
    { name: "Departure", before: "Tue, Jun 8, 2027", after: "Wed, Mar 1, 2028" },
  ]);
});
