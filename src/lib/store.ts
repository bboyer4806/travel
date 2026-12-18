import { createHash, randomBytes, randomUUID } from "node:crypto";
import { calculateBudget } from "./budget.ts";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { containsSunday, isValidDate, nightsToBudgetDays } from "./destination-duration.ts";
import { destinationKey, formatSavedDestinationLabel, hasSuggestionLabelShape } from "./destination-label.ts";
import { backfillDates, sequenceDates } from "./trip-dates.ts";
import { MAX_AMOUNT_CENTS, parseMinorAmount } from "./money.ts";
import { formatMegabytes, LARGE_PHOTO_SIZE, MAX_CANDIDATE_IMAGES, MAX_DESTINATION_IMAGES, MAX_STORED_IMAGE_BYTES, MAX_STORED_LARGE_IMAGE_BYTES, PHOTO_SIZE } from "./image-limits.ts";
import { ENTRY_REQUIREMENT_FIELDS, normalizeEntryRequirements } from "./entry-requirements.ts";
import { GIVE_EMERGENCY_NUMBER, GIVE_MEDICAL_PROVIDERS, GIVE_US_ADVISORY_LEVEL, normalizeHealthSafety } from "./health-safety.ts";
import { climateFromJson, climateJson, NAME_EACH_MONTH, normalizeMonthlyClimate } from "./typical-weather.ts";
import { normalizeCoordinates } from "./coordinates.ts";
import { MAX_LAYOVER_MINUTES, normalizeLayoverPlan } from "./layover-plan.ts";
import { MAX_PACKING_ADD } from "./packing.ts";
import { MAX_PHOTO_ZOOM, UNCROPPED } from "./photo-focus.ts";
import { SESSION_DAYS } from "./session-cookie.ts";
import { alreadyTagged, cleanTagName, MAX_TAG_LENGTH, tagKey } from "./trip-tags.ts";
import { normalizeBestTime } from "./trip-best-time.ts";
import { PLANNER_UPDATED } from "./planner-updated.ts";
import { RESTAURANT_TYPES } from "./types.ts";
import { ACCESS_TOKEN_MS, AUTHORIZATION_CODE_MS, CONNECTION_MS, PROPOSAL_MS, aiPlatform, isPkceChallenge, pkceMatches } from "./ai-auth.ts";
import { DATA_TABLES, PHOTO_TABLES, UNREAD_COLUMNS, effectsBetween, previewChange } from "./ai-preview.ts";
import { EDITABLE_FIELDS } from "./editable-fields.ts";
import { CHANGE_FIELDS } from "./mcp-tools.ts";
import type { AiPlatform } from "./ai-auth.ts";
import type { Coordinates, CoordinatesAccuracy, SavedCoordinates } from "./coordinates.ts";
import type { Effect, PreviewChange, Row, Tables } from "./ai-preview.ts";
import type { EditableField, FieldValues } from "./editable-fields.ts";
import type { EntryRequirements } from "./entry-requirements.ts";
import type { HealthSafety } from "./health-safety.ts";
import type { LayoverActivity, LayoverPlan, SavedLayoverPlan } from "./layover-plan.ts";
import type { Month, MonthlyClimate } from "./typical-weather.ts";
import type { BestTime } from "./trip-best-time.ts";
import type { RouteLeg } from "./trip-dates.ts";
import type { AiConnection, AiPhotoToAdd, AiProposal, DestinationFields, GalleryUpdate, LargePhoto, PhotoCrop, PhotoWidths, PreparedImage, StoredThumbnail, TripImage, TripImageUpdate } from "./types";
import type { AccessEntry, AccessOverview, AuthorizedAccount, DestinationAccess, GoogleIdentity, LibraryDestination, TripAccess, TripMember, TripStop } from "./types";
import type { Candidate, CandidateImage, Category, Church, MassTime, Destination, DestinationImage, HomeItem, PackingItem, StoredImage, ItineraryStop, Mutation, ResearchLink, RestaurantType, Snapshot, TravelLeg, Trip } from "./types";
import type { Like, LikeKind, Likes } from "./types";

type StoredDestination = Omit<Destination, "churchEnabled" | "cityFromSuggestion" | "images" | "entryRequirements" | "healthSafety" | "climate" | "mainImageId" | "imageVersion"> & { churchEnabled: number; cityFromSuggestion: number; ownerId: string; cityKey: string };
/** A hotel's, activity's, restaurant's or church's coordinate columns (TRA-150): latitude, longitude and accuracy all set, or all empty with review 0. */
type StoredCoordinates = { latitude: number | null; longitude: number | null; coordinatesAccuracy: CoordinatesAccuracy | null; coordinatesReview: number };
type StoredChurch = Omit<Church, "massTimes" | "images" | "coordinates"> & StoredCoordinates & { massTimesJson: string };
type StoredLeg = Omit<TravelLeg, "itinerary" | "links" | "layoverPlans"> & { itineraryJson: string; linksJson: string };
/** A layover plan's row (TRA-45): its leg and layover, its plan's fields, and its activities as JSON. */
type StoredLayoverPlan = Omit<SavedLayoverPlan, "activities"> & { legId: string; activitiesJson: string };
type StoredCandidate = Omit<Candidate, "links" | "included" | "mustDo" | "images" | "restaurantTypes" | "coordinates"> & StoredCoordinates & { linksJson: string; included: number; mustDo: number; restaurantTypesJson: string };

const CATEGORIES = ["hotels", "activities", "restaurants"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_MS = SESSION_DAYS * DAY_MS;
/** The trips an account owns or was shared, as SQL binding the account's ID twice. Every read of trip data is limited to these. */
const VISIBLE_TRIPS = "SELECT id FROM trips WHERE ownerId = ? UNION SELECT tripId FROM trip_shares WHERE accountId = ?";
/** The destinations an account owns or that a trip it can open visits, as SQL binding the account's ID three times. */
const VISIBLE_DESTINATIONS = `SELECT id FROM destinations WHERE ownerId = ? UNION SELECT destinationId FROM trip_stops WHERE tripId IN (${VISIBLE_TRIPS})`;
/** Every trip column but the owner's account ID, which stays on the server. */
const TRIP_COLUMNS = "id, name, tagline, focus, dateLabel, homeCity, returnCity, travelers, entryVisaFeesCents, notes, createdAt, startDate, bestTimeMonthsJson, bestTimeReasons, bestTimeAvoid";
/** A trip as TRIP_COLUMNS read it, with its Best time to go in three columns (TRA-178). */
type TripRow = Omit<Trip, "tags" | "image" | "endDate" | "bestTime"> & { bestTimeMonthsJson: string; bestTimeReasons: string; bestTimeAvoid: string };
/** A trip read with TRIP_COLUMNS, its Best time to go from its columns (TRA-178), without the tags, image and end date read apart. */
function tripFromRow({ bestTimeMonthsJson, bestTimeReasons, bestTimeAvoid, ...trip }: TripRow): Omit<Trip, "tags" | "image" | "endDate"> {
  return { ...trip, bestTime: { months: JSON.parse(bestTimeMonthsJson) as Month[], reasons: bestTimeReasons, avoid: bestTimeAvoid } };
}
/** Every destination column but its owner's account ID and its city key, which stay on the server. */
const DESTINATION_COLUMNS = ["id", "city", "cityFromSuggestion", "tagline", "notes", "miscDailyMinor", "miscCurrency", "hotelNightlyMinor", "hotelCurrency", "activitiesBudgetMode", "activitiesGeneralMinor", "activitiesCurrency", "foodBudgetMode", "foodDailyMinor", "foodCurrency", "shoppingMinor", "shoppingCurrency", "weatherHighF", "weatherLowF", "weatherRainfall", "weatherPeriod", "weatherSource", "churchEnabled"]
  .map((column) => "destinations." + column).join(", ");
/** How each saved trip item finds its trip. */
const TRIP_OF = {
  trips: "SELECT id AS tripId FROM trips WHERE id = ?",
  trip_stops: "SELECT tripId FROM trip_stops WHERE id = ?",
  home_items: "SELECT tripId FROM home_items WHERE id = ?",
  packing_items: "SELECT tripId FROM packing_items WHERE id = ?",
  legs: "SELECT tripId FROM legs WHERE id = ?",
} as const;
/** How each saved destination item finds its destination. */
const DESTINATION_OF = {
  destinations: "SELECT id AS destinationId FROM destinations WHERE id = ?",
  candidates: "SELECT destinationId FROM candidates WHERE id = ?",
  churches: "SELECT destinationId FROM churches WHERE id = ?",
} as const;
/**
 * Where each kind of item's likes are saved (TRA-31): its table, one row for each account that likes an item, the column
 * naming the item, which refers to it, so deleting the item deletes its likes, and the table of the items themselves.
 */
const LIKES: Record<LikeKind, { table: string; column: string; items: "trips" | "destinations" | "candidates" | "churches" }> = {
  trip: { table: "trip_likes", column: "tripId", items: "trips" },
  destination: { table: "destination_likes", column: "destinationId", items: "destinations" },
  candidate: { table: "candidate_likes", column: "candidateId", items: "candidates" },
  church: { table: "church_likes", column: "churchId", items: "churches" },
};
/** The changes that save whether an account likes an item (TRA-31), which only people make. */
const LIKE_CHANGES: readonly string[] = Object.keys(LIKES).map((kind) => `${kind}.like`);
/** A snapshot's likes where it reads none: snapshots for checks, budgets and assistants, which never show likes. */
const NO_LIKES: Likes = { trip: {}, destination: {}, candidate: {}, church: {} };
/** A missing trip or destination and one the account can't open look the same, so an ID reveals nothing about other people's. */
const NOT_AVAILABLE = "This item no longer exists or isn't shared with you. Please refresh and try again.";
const OWNER_ONLY: Partial<Record<Mutation["type"], string>> = {
  "trip.delete": "Only the trip's owner can delete it.",
  "trip.share": "Only the trip's owner can share it.",
  "trip.unshare": "Only the trip's owner can remove someone's access.",
  "destination.delete": "Only the destination's owner can delete it.",
};

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}
/**
 * Whether an error is the store's, with a message to show as written. Checked by name, not class: a
 * production build can bundle this module more than once, and the one store on globalThis throws the
 * class of whichever copy created it, so `instanceof` fails in the others.
 */
export function isValidationError(error: unknown): error is ValidationError {
  return error instanceof Error && error.name === "ValidationError";
}

type Input = Record<string, unknown>;
/** Trimmed text. `messages` replace the usual refusals: `invalid` of anything but text, or blank text where it is required. */
function textField(input: Input, key: string, max: number, required = false, messages: { invalid?: string; tooLong?: string } = {}): string {
  const value = input[key];
  if (typeof value !== "string") throw new ValidationError(messages.invalid ?? `${key} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new ValidationError(messages.invalid ?? `Please enter ${key}.`);
  if (trimmed.length > max) throw new ValidationError(messages.tooLong ?? `${key} must be ${max} characters or fewer.`);
  return trimmed;
}
function idField(input: Input, key = "id"): string {
  const value = textField(input, key, 36, true);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new ValidationError("This item has an invalid identifier. Please refresh and try again.");
  }
  return value;
}
function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}
function emailAddress(value: string): string {
  const email = normalizeEmail(value);
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError("Enter a valid email address.");
  return email;
}
/** A tag's name, cleaned before its length is checked, so extra spaces never count against it. */
function tagNameField(input: Input): string {
  if (typeof input.name !== "string") throw new ValidationError("A tag must be text.");
  const name = cleanTagName(input.name);
  if (!name) throw new ValidationError("Please enter a tag.");
  if (name.length > MAX_TAG_LENGTH) throw new ValidationError(`A tag must be ${MAX_TAG_LENGTH} characters or fewer.`);
  return name;
}
/** The ID of the item a save adds or changes. A page opened before saves named their new items (TRA-75) adds one without it, and needs a reload. */
function saveIdField(input: Input): string {
  if (input.id === undefined) throw new ValidationError(PLANNER_UPDATED);
  return idField(input);
}
/** `true` when a save adds the new item its editor named, and left out when it changes a saved one. */
function createField(input: Input): true | undefined {
  if (input.create === undefined) return undefined;
  if (input.create !== true) throw new ValidationError("create must be true or left out.");
  return true;
}
/** `true` when the city a save sends is the label of a city suggestion chosen for it, and left out when it isn't (TRA-76). */
function cityFromSuggestionField(input: Input): true | undefined {
  if (input.cityFromSuggestion === undefined) return undefined;
  if (input.cityFromSuggestion !== true || input.city === undefined) throw new ValidationError("cityFromSuggestion must be true or left out, and only with a city.");
  return true;
}
function booleanField(input: Input, key: string): boolean {
  if (typeof input[key] !== "boolean") throw new ValidationError(`${key} must be true or false.`);
  return input[key];
}
function categoryField(input: Input): Category {
  if (!CATEGORIES.includes(input.category as Category)) throw new ValidationError("Choose hotels, activities, or restaurants.");
  return input.category as Category;
}
function urlField(input: Input, required = false, key = "url"): string {
  const value = textField(input, key, 2048, required);
  if (!value) return "";
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error("Invalid URL");
    return url.toString();
  } catch {
    throw new ValidationError("Enter a website link starting with https:// or http://.");
  }
}
/** An entered amount in cents, or null when blank. Every amount follows money.ts's rules and messages; `label` names the field in them. */
function amountCents(value: string, label: string): number | null {
  try {
    return parseMinorAmount(value, "USD", label);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new ValidationError(error.message);
  }
}
/** An entered price in cents, or null when blank. */
function priceCents(value: string): number | null {
  return amountCents(value, "Estimated price");
}
/**
 * One of a destination's budget amounts as it is saved. An amount in the save is entered in USD, the only
 * currency; one the save leaves out keeps its saved amount and currency.
 */
function destinationAmount(entered: string | undefined, label: string, savedMinor: number | null | undefined, savedCurrency: string | null | undefined): { minor: number | null; currency: string | null } {
  if (entered === undefined) return { minor: savedMinor ?? null, currency: savedCurrency ?? null };
  return { minor: amountCents(entered, label), currency: "USD" };
}
/** A connection's miscellaneous spending on the way in cents, or null when blank (TRA-26). */
function miscCents(value: string): number | null {
  return amountCents(value, "Miscellaneous spending");
}
/** A trip's entry and visa fees in cents after a save, or null when blank (TRA-159). A save that leaves them out keeps `saved`. */
function entryVisaFeesCents(entered: string | undefined, saved: number | null): number | null {
  return entered === undefined ? saved : amountCents(entered, EDITABLE_FIELDS.trips.entryVisaFeesAmount.noun);
}
/**
 * A save's values for its record's editable fields (TRA-174), each checked by its kind's rules, whether a person's editor
 * or an assistant's proposal sent them. A field the save may leave out is undefined when it does, keeping the saved value.
 */
export function readFields<T extends Record<string, EditableField>>(fields: T, input: Input): FieldValues<T> {
  return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.keep && input[name] === undefined ? undefined : fieldValue(input, name, field)])) as FieldValues<T>;
}
/** One editable field's value, checked by its kind's rules and messages. */
function fieldValue(input: Input, name: string, field: EditableField): string | number | boolean | null {
  const value = input[name];
  switch (field.kind) {
    case "text":
      return value === null && field.nullable ? null : textField(input, name, field.maxLength, field.filled, field);
    case "url":
      return urlField(input, false, name);
    case "amount": {
      const amount = textField(input, name, 32);
      amountCents(amount, field.noun);
      return amount;
    }
    case "boolean":
      return booleanField(input, name);
    case "whole":
      if (value === null && field.nullable) return null;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < field.min || (field.max !== undefined && value > field.max)) throw new ValidationError(field.invalid);
      return value;
    case "number":
      if (value === null) return null;
      if (typeof value !== "number" || !Number.isFinite(value)) throw new ValidationError(field.invalid);
      return value;
    case "choice":
      if (typeof value !== "string" || !field.values.includes(value)) throw new ValidationError(field.invalid);
      return value;
    case "date": {
      if (value === null) return null;
      const date = textField(input, name, 10);
      if (!date) return null;
      if (!isValidDate(date)) throw new ValidationError(field.invalid);
      return date;
    }
  }
}
function itineraryField(input: Input): ItineraryStop[] | undefined {
  if (input.itinerary === undefined) return undefined;
  if (!Array.isArray(input.itinerary) || input.itinerary.length > 30) {
    throw new ValidationError("An itinerary can contain up to 30 layovers or stops.");
  }
  const ids = new Set<string>();
  return input.itinerary.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new ValidationError("Each itinerary stop must include its place and details.");
    const stop = item as Input;
    const id = idField(stop);
    if (ids.has(id.toLowerCase())) throw new ValidationError("Each itinerary stop must have a unique identifier.");
    ids.add(id.toLowerCase());
    if (stop.kind !== "layover" && stop.kind !== "stop") throw new ValidationError("Choose a layover or stop for each itinerary entry.");
    return { id, kind: stop.kind, place: textField(stop, "place", 160, true), arrival: textField(stop, "arrival", 120), departure: textField(stop, "departure", 120), notes: textField(stop, "notes", 2000) };
  });
}
function linksField(input: Input): ResearchLink[] | undefined {
  if (input.links === undefined) return undefined;
  if (!Array.isArray(input.links) || input.links.length > 20) throw new ValidationError("You can save up to 20 research links.");
  const ids = new Set<string>();
  return input.links.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new ValidationError("Each research link must include a website address.");
    const link = item as Input;
    const id = idField(link);
    if (ids.has(id.toLowerCase())) throw new ValidationError("Each research link must have a unique identifier.");
    ids.add(id.toLowerCase());
    return { id, url: urlField(link, true), description: link.description === undefined ? "" : textField(link, "description", 160) };
  });
}
/** A restaurant's types as a save sends them, in the order Travel lists them, or undefined to keep the saved ones (TRA-36). */
function restaurantTypesField(input: Input): RestaurantType[] | undefined {
  const value = input.restaurantTypes;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((type) => !RESTAURANT_TYPES.includes(type))) throw new ValidationError("Choose restaurant types from breakfast, lunch, dinner, snack and drinks.");
  if (new Set(value).size !== value.length) throw new ValidationError("Choose each restaurant type once.");
  return RESTAURANT_TYPES.filter((type) => value.includes(type));
}
/** A save's coordinates (TRA-150): new ones, null to remove them, or undefined, left out, to keep the saved ones. */
function coordinatesField(input: Input): Coordinates | null | undefined {
  if (input.coordinates === undefined) return undefined;
  try { return normalizeCoordinates(input.coordinates); }
  catch (error) { throw new ValidationError(error instanceof Error ? error.message : "Enter valid coordinates."); }
}
/** A place's saved coordinates from its columns (TRA-150), or null without them. */
function coordinatesOf({ latitude, longitude, coordinatesAccuracy, coordinatesReview }: StoredCoordinates): SavedCoordinates | null {
  return latitude === null ? null : { latitude, longitude: longitude!, accuracy: coordinatesAccuracy!, review: coordinatesReview === 1 };
}
/** The coordinate columns for the coordinates a change gives, or for none. They are given for the place's address as it is, so none wait for review. */
function coordinateColumns(coordinates: Coordinates | null): StoredCoordinates {
  return coordinates ? { latitude: coordinates.latitude, longitude: coordinates.longitude, coordinatesAccuracy: coordinates.accuracy, coordinatesReview: 0 }
    : { latitude: null, longitude: null, coordinatesAccuracy: null, coordinatesReview: 0 };
}
/**
 * A place's coordinate columns after a save of its details (TRA-150): the coordinates it gives, or without them the saved
 * ones, which wait to be reviewed once the save changes the address, so the map never treats them as right for the new one.
 */
function savedCoordinateColumns(coordinates: Coordinates | null | undefined, before: (StoredCoordinates & { address: string }) | undefined, address: string): StoredCoordinates {
  if (coordinates !== undefined || before === undefined) return coordinateColumns(coordinates ?? null);
  const { latitude, longitude, coordinatesAccuracy, coordinatesReview } = before;
  return { latitude, longitude, coordinatesAccuracy, coordinatesReview: latitude !== null && before.address !== address ? 1 : coordinatesReview };
}
function storedLinks(row: { id: string; url: string; linksJson: string }): ResearchLink[] {
  const links = JSON.parse(row.linksJson) as ResearchLink[];
  // An older container may still write the legacy URL during a rolling deployment.
  if (row.url === (links[0]?.url ?? "")) return links;
  if (!row.url) return links.slice(1);
  if (links.length) return [{ ...links[0], url: row.url }, ...links.slice(1)];
  return [{ id: row.id, url: row.url, description: "" }];
}
function savedLinks(input: { url: string; links?: ResearchLink[] }, before: { id: string; url: string; linksJson: string } | undefined, newId: () => string): ResearchLink[] {
  if (input.links !== undefined) return input.links;
  const links = before ? storedLinks(before) : [];
  if ((links[0]?.url ?? "") === input.url) return links;
  if (!input.url) return links.slice(1);
  if (links.length) return [{ ...links[0], url: input.url }, ...links.slice(1)];
  return [{ id: newId(), url: input.url, description: "" }];
}
/** A destination's single image change: a photo Travel prepared, or null to remove its primary photo. */
function imageField(input: Input, label = "Destination"): PreparedImage | null | undefined {
  const value = input.image;
  if (value === undefined || value === null) return value;
  return preparedImage(value, label);
}
/** A photo Travel prepared: its WebP bytes, its thumbnail's (TRA-89) and its large version, or null (TRA-154). */
function preparedImage(value: unknown, label: string): PreparedImage {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError(`Choose a valid WebP ${label.toLowerCase()} image.`);
  const { data, thumbnail, large } = value as Input;
  return { data: webpBytes(data, label), thumbnail: webpBytes(thumbnail, label), large: largePhoto(large, label) };
}
/**
 * A photo's large version as Travel prepared it (TRA-154), or null for a photo without one: WebP bytes, with its width
 * and the photo's, in pixels, each within its saved size, the large version's the wider.
 */
function largePhoto(value: unknown, label: string): LargePhoto | null {
  if (value === null) return null;
  const invalid = new ValidationError(`Choose a valid WebP ${label.toLowerCase()} image.`);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid;
  const { data, widths } = value as Input;
  if (!widths || typeof widths !== "object" || Array.isArray(widths)) throw invalid;
  const { photo, large } = widths as Input;
  if (!Number.isInteger(photo) || !Number.isInteger(large)) throw invalid;
  const sized: PhotoWidths = { photo: photo as number, large: large as number };
  if (sized.photo < 1 || sized.photo > PHOTO_SIZE.width || sized.large <= sized.photo || sized.large > LARGE_PHOTO_SIZE.width) throw invalid;
  return { data: webpBytes(data, label, MAX_STORED_LARGE_IMAGE_BYTES), widths: sized };
}
/** A photo's large version columns (TRA-154): its bytes, the photo's width and its own, or all null for a photo without one. */
function largeColumns(large: LargePhoto | null): [Uint8Array | null, number | null, number | null] {
  return large ? [large.data, large.widths.photo, large.widths.large] : [null, null, null];
}
/** A photo's and its large version's widths from their columns (TRA-154), or null for a photo without a large version. */
function widthsOf(row: Record<string, unknown>): PhotoWidths | null {
  return row.largeWidth === null ? null : { photo: row.photoWidth as number, large: row.largeWidth as number };
}
/** A saved photo's large version (TRA-154), from its columns, or null for a photo without one. */
function storedLarge(row: Record<string, unknown>): LargePhoto | null {
  const widths = widthsOf(row);
  return widths && { data: new Uint8Array(row.large as Uint8Array), widths };
}
function webpBytes(value: unknown, label: string, maxBytes = MAX_STORED_IMAGE_BYTES): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new ValidationError(`Choose a valid WebP ${label.toLowerCase()} image.`);
  if (value.byteLength > maxBytes) throw new ValidationError(`${label} image must be ${formatMegabytes(maxBytes)} or smaller.`);
  if (value.byteLength < 12 || ![82, 73, 70, 70].every((byte, index) => value[index] === byte) || ![87, 69, 66, 80].every((byte, index) => value[index + 8] === byte)) {
    throw new ValidationError(`Choose a valid WebP ${label.toLowerCase()} image.`);
  }
  return new Uint8Array(value);
}
/**
 * A trip save's change to its headline image (TRA-133): a new image Travel prepared, with its crops; new crops for the
 * saved image of `version`; null to remove the image; or undefined to keep the image and its crops.
 */
function tripImageField(input: Input): TripImageUpdate | undefined {
  const value = input.image;
  if (value === undefined || value === null) return value;
  if (typeof value !== "object" || Array.isArray(value)) throw new ValidationError("These headline image changes are invalid. Refresh and try again.");
  const image = value as Input;
  const crops = { card: cropField(image.card), banner: cropField(image.banner) };
  if (image.data === undefined) return { version: idField(image, "version"), ...crops };
  if (image.version !== undefined) throw new ValidationError("These headline image changes are invalid. Refresh and try again.");
  return { data: webpBytes(image.data, "Headline"), large: largePhoto(image.large, "Headline"), ...crops };
}
/** One of a trip's headline image crops (TRA-133): its focal point within the image, and its zoom from 1 to MAX_PHOTO_ZOOM. */
function cropField(value: unknown): PhotoCrop {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("Choose how the headline image is cropped on the trip's card and banner.");
  const crop = value as Input;
  const number = (key: keyof PhotoCrop, min: number, max: number, message: string) => {
    const entered = crop[key];
    if (typeof entered !== "number" || !Number.isFinite(entered) || entered < min || entered > max) throw new ValidationError(message);
    return entered;
  };
  const within = "A headline image's focal point must be within the image.";
  return { focusX: number("focusX", 0, 100, within), focusY: number("focusY", 0, 100, within), zoom: number("zoom", 1, MAX_PHOTO_ZOOM, `Zoom the headline image from 100% to ${MAX_PHOTO_ZOOM * 100}%.`) };
}
function galleryField(input: Input, label = "Idea"): GalleryUpdate | undefined {
  if (input.gallery === undefined) return undefined;
  if (input.image !== undefined) throw new ValidationError("Use either a photo gallery or a single image change.");
  const value = input.gallery;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("These photo changes are invalid.");
  const gallery = value as Input;
  const maxImages = label === "Destination" ? MAX_DESTINATION_IMAGES : MAX_CANDIDATE_IMAGES;
  const tooMany = `${label === "Church" ? "A church" : label === "Destination" ? "A destination" : "An idea"} can have up to ${maxImages} photos.`;
  if (!Array.isArray(gallery.add) || !Array.isArray(gallery.remove) || gallery.add.length > maxImages || gallery.remove.length > maxImages) throw new ValidationError(tooMany);
  const seen = new Set<string>();
  const add = gallery.add.map((photo) => {
    if (!photo || typeof photo !== "object" || Array.isArray(photo)) throw new ValidationError("Choose a valid photo.");
    const id = idField(photo);
    if (seen.has(id.toLowerCase())) throw new ValidationError("Each photo must have a unique identifier.");
    seen.add(id.toLowerCase());
    return { id, ...preparedImage(photo, label) };
  });
  const remove = gallery.remove.map((value) => {
    const id = idField({ id: value });
    if (seen.has(id.toLowerCase())) throw new ValidationError("Each photo change must have a unique identifier.");
    seen.add(id.toLowerCase());
    return id;
  });
  const mainImageId = gallery.mainImageId === undefined || gallery.mainImageId === null ? gallery.mainImageId : idField({ id: gallery.mainImageId });
  const focus = gallery.focus === undefined ? {} : { focus: focusField(gallery.focus, label, tooMany) };
  if (gallery.order === undefined) return { add, remove, mainImageId, ...focus };
  // A rearranged gallery's order, which any gallery's editor sends (TRA-126).
  if (!Array.isArray(gallery.order) || gallery.order.length > maxImages) throw new ValidationError(tooMany);
  const order = gallery.order.map((id) => idField({ id }));
  if (new Set(order.map((id) => id.toLowerCase())).size !== order.length) throw new ValidationError("Each photo must appear once in the photo order.");
  return { add, remove, mainImageId, order, ...focus };
}
/** Destination photos' new focal points, each photo once, as percentages from 0 to 100 (TRA-53). Idea and church photos have none. */
function focusField(value: unknown, label: string, tooMany: string): NonNullable<GalleryUpdate["focus"]> {
  if (label !== "Destination") throw new ValidationError("Only a destination's photos can be recentered.");
  if (!Array.isArray(value) || value.length > MAX_DESTINATION_IMAGES) throw new ValidationError(tooMany);
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new ValidationError("Choose where each photo is centered.");
    const id = idField(entry);
    if (seen.has(id.toLowerCase())) throw new ValidationError("Each photo can be recentered once in a save.");
    seen.add(id.toLowerCase());
    const percent = (key: "focusX" | "focusY") => {
      const number = (entry as Input)[key];
      if (typeof number !== "number" || !Number.isFinite(number) || number < 0 || number > 100) throw new ValidationError("A photo's focal point must be within the photo.");
      return number;
    };
    return { id, focusX: percent("focusX"), focusY: percent("focusY") };
  });
}
function massTimesField(input: Input): MassTime[] {
  if (!Array.isArray(input.massTimes) || input.massTimes.length > 30) throw new ValidationError("A church can have up to 30 Mass times. Leave the list empty when times are unknown.");
  const ids = new Set<string>();
  return input.massTimes.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new ValidationError("Each Mass time needs a day or date and a time.");
    const entry = item as Input;
    const id = idField(entry);
    if (ids.has(id.toLowerCase())) throw new ValidationError("Each Mass time must have a unique identifier.");
    ids.add(id.toLowerCase());
    return { id, day: textField(entry, "day", 120, true), time: textField(entry, "time", 120, true) };
  });
}
/** Whether monthly averages give a month without its name, as the editor of a page opened before months were named does (TRA-158). */
function unnamedMonths(climate: unknown): boolean {
  const months = climate && typeof climate === "object" ? (climate as Input).months : undefined;
  return Array.isArray(months) && months.some((month) => month && typeof month === "object" && !Array.isArray(month) && !("month" in month));
}
/**
 * Whether a health and safety record leaves out `key`, as the editor of a page opened before it had one does: its U.S.
 * travel advisory level (TRA-171), its medical providers (TRA-172) or its local emergency number (TRA-173). Saving that
 * record would clear what was chosen or added since.
 */
function leavesOut(healthSafety: unknown, key: "usAdvisoryLevel" | "medicalProviders" | "emergencyNumber"): boolean {
  return !!healthSafety && typeof healthSafety === "object" && !Array.isArray(healthSafety) && !(key in healthSafety);
}
/**
 * The items a review of packing recommendations adds (TRA-18): 1 to MAX_PACKING_ADD of them, each with its new ID, given
 * once, and its editable fields, and nothing else.
 */
function packingItemsField(input: Input): Extract<Mutation, { type: "packingList.add" }>["items"] {
  if (!Array.isArray(input.items) || input.items.length === 0) throw new ValidationError("Choose at least one item to add to the packing list.");
  if (input.items.length > MAX_PACKING_ADD) throw new ValidationError(`Add up to ${MAX_PACKING_ADD} items to the packing list at once.`);
  const ids = new Set<string>();
  const fields = ["id", ...Object.keys(EDITABLE_FIELDS.packing_items)];
  return input.items.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("Give each item to add its id, name, category and quantity.");
    const item = value as Input;
    const other = Object.keys(item).find((name) => !fields.includes(name));
    if (other !== undefined) throw new ValidationError(`A packing item to add has no field ${other}.`);
    const id = idField(item);
    if (ids.has(id.toLowerCase())) throw new ValidationError("Each packing item must have a unique identifier.");
    ids.add(id.toLowerCase());
    return { id, ...readFields(EDITABLE_FIELDS.packing_items, item) };
  });
}
function validate(input: unknown): Mutation {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ValidationError("The submitted information is invalid.");
  const value = input as Input;
  switch (value.type) {
    case "trip.save":
      if (value.endDate !== undefined) throw new ValidationError("The trip end date is calculated from the start date, destination nights and nights spent traveling.");
      return { type: value.type, id: saveIdField(value), create: createField(value), ...readFields(EDITABLE_FIELDS.trips, value), image: tripImageField(value) };
    case "trip.delete":
    case "stop.remove":
    case "candidate.delete":
    case "leg.clear":
    case "destination.delete":
      return { type: value.type, id: idField(value) };
    case "trip.share":
    case "trip.unshare":
      return { type: value.type, tripId: idField(value, "tripId"), email: emailAddress(textField(value, "email", 254)) };
    case "trip.tag":
    case "trip.untag":
      return { type: value.type, tripId: idField(value, "tripId"), name: tagNameField(value) };
    case "trip.order": {
      if (!Array.isArray(value.tripIds)) throw new ValidationError("The trip order is invalid. Please refresh and try again.");
      const tripIds = value.tripIds.map((id) => idField({ id }));
      if (new Set(tripIds.map((id) => id.toLowerCase())).size !== tripIds.length) throw new ValidationError("Each trip must appear once in the trip order.");
      return { type: value.type, tripIds };
    }
    case "trip.bestTime": {
      let bestTime: BestTime;
      try { bestTime = normalizeBestTime(value.bestTime); }
      catch (error) { throw new ValidationError(error instanceof Error ? error.message : "Enter a valid best time to go."); }
      return { type: value.type, id: idField(value), bestTime };
    }
    case "homeItem.save":
      return { type: value.type, id: saveIdField(value), create: createField(value), tripId: idField(value, "tripId"), ...readFields(EDITABLE_FIELDS.home_items, value) };
    case "homeItem.delete":
      return { type: value.type, id: idField(value), tripId: idField(value, "tripId") };
    case "packingItem.save":
      return { type: value.type, id: saveIdField(value), create: createField(value), tripId: idField(value, "tripId"), ...readFields(EDITABLE_FIELDS.packing_items, value) };
    case "packingItem.pack":
      return { type: value.type, id: idField(value), tripId: idField(value, "tripId"), packed: booleanField(value, "packed") };
    case "packingItem.delete":
      return { type: value.type, id: idField(value), tripId: idField(value, "tripId") };
    case "packingList.add":
      return { type: value.type, tripId: idField(value, "tripId"), items: packingItemsField(value) };
    case "destination.save": {
      // A trip adds a city with `stop.add` (TRA-107). Only a page opened before that adds a destination with this save.
      if (value.create !== undefined || value.tripId !== undefined) throw new ValidationError(PLANNER_UPDATED);
      if (value.arrivalDate !== undefined || value.departureDate !== undefined) throw new ValidationError("Destination dates are calculated. Edit the trip start date, destination nights or nights spent traveling instead.");
      const id = saveIdField(value);
      const fields = { ...readFields(EDITABLE_FIELDS.destinations, value), cityFromSuggestion: cityFromSuggestionField(value), ...readFields(EDITABLE_FIELDS.trip_stops, value), image: imageField(value), gallery: galleryField(value, "Destination") };
      // A destination is changed by its own ID, and only a trip's stop has stay notes and nights, so a save that
      // changes them names that stop.
      const stopId = value.stopId === undefined ? undefined : idField(value, "stopId");
      if (stopId === undefined && (fields.stay !== undefined || fields.nights !== undefined)) throw new ValidationError("Stay notes and nights belong to a trip. Change them from the trip's page.");
      return { type: value.type, id, stopId, ...fields };
    }
    case "destination.create":
      return { type: value.type, city: textField(value, "city", 120, true), cityFromSuggestion: cityFromSuggestionField(value) };
    case "destination.entryRequirements": {
      let requirements: EntryRequirements | null;
      try { requirements = normalizeEntryRequirements(value.requirements); }
      catch (error) { throw new ValidationError(error instanceof Error ? error.message : "Enter valid entry requirements."); }
      return { type: value.type, id: idField(value), requirements };
    }
    case "destination.healthSafety": {
      if (leavesOut(value.healthSafety, "usAdvisoryLevel") || leavesOut(value.healthSafety, "medicalProviders") || leavesOut(value.healthSafety, "emergencyNumber")) throw new ValidationError(PLANNER_UPDATED);
      let healthSafety: HealthSafety | null;
      try { healthSafety = normalizeHealthSafety(value.healthSafety); }
      catch (error) { throw new ValidationError(error instanceof Error ? error.message : "Enter valid health and safety information."); }
      return { type: value.type, id: idField(value), healthSafety };
    }
    case "destination.climate": {
      if (unnamedMonths(value.climate)) throw new ValidationError(PLANNER_UPDATED);
      let climate: MonthlyClimate | null;
      try { climate = normalizeMonthlyClimate(value.climate); }
      catch (error) { throw new ValidationError(error instanceof Error ? error.message : "Enter valid monthly averages."); }
      return { type: value.type, id: idField(value), climate };
    }
    case "destination.churchVisibility":
      return { type: value.type, id: idField(value), enabled: booleanField(value, "enabled") };
    case "church.save":
      return { type: value.type, id: saveIdField(value), create: createField(value), destinationId: idField(value, "destinationId"), ...readFields(EDITABLE_FIELDS.churches, value), massTimes: massTimesField(value), coordinates: coordinatesField(value), gallery: galleryField(value, "Church") };
    case "church.delete":
      return { type: value.type, id: idField(value), destinationId: idField(value, "destinationId") };
    case "stop.add":
      return { type: value.type, tripId: idField(value, "tripId"), city: textField(value, "city", 120, true), cityFromSuggestion: cityFromSuggestionField(value), before: value.before === undefined ? undefined : idField(value, "before") };
    case "stop.visit":
      return { type: value.type, tripId: idField(value, "tripId"), destinationId: idField(value, "destinationId"), before: value.before === undefined ? undefined : idField(value, "before") };
    case "stop.move":
      if (value.direction !== "up" && value.direction !== "down") throw new ValidationError("Choose a valid direction for this destination.");
      return { type: value.type, id: idField(value), direction: value.direction };
    case "leg.save":
      return { type: value.type, id: idField(value), ...readFields(EDITABLE_FIELDS.legs, value), itinerary: itineraryField(value), links: linksField(value) };
    case "leg.layoverPlan": {
      let plan: LayoverPlan | null;
      try { plan = normalizeLayoverPlan(value.plan); }
      catch (error) { throw new ValidationError(error instanceof Error ? error.message : "Enter a valid layover plan."); }
      return { type: value.type, id: idField(value), layoverId: idField(value, "layoverId"), plan };
    }
    case "candidate.save":
      return { type: value.type, id: saveIdField(value), create: createField(value), destinationId: idField(value, "destinationId"), category: categoryField(value), ...readFields(EDITABLE_FIELDS.candidates, value), restaurantTypes: restaurantTypesField(value), links: linksField(value), coordinates: coordinatesField(value), gallery: galleryField(value) };
    case "candidate.move":
      if (value.direction !== "up" && value.direction !== "down") throw new ValidationError("Choose a valid direction for this idea.");
      return { type: value.type, id: idField(value), direction: value.direction };
    case "candidate.mustDo":
      return { type: value.type, id: idField(value), mustDo: booleanField(value, "mustDo") };
    case "candidate.include":
      return { type: value.type, id: idField(value), included: booleanField(value, "included") };
    case "trip.like":
    case "destination.like":
    case "candidate.like":
    case "church.like":
      return { type: value.type, id: idField(value), liked: booleanField(value, "liked") };
    default:
      throw new ValidationError("This action is not supported. Please refresh and try again.");
  }
}

/*
 * The changes ChatGPT and Claude propose (TRA-115), checked by the planner's rules as an editor's saves are. The store
 * checks a proposal against Travel's data when it is proposed and again when it is approved.
 */

/** Runs `work` for the change at `index`, naming that change, from 1, in any refusal. */
function numbered<T>(index: number, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (isValidationError(error)) throw new ValidationError(`Change ${index + 1}: ${error.message}`);
    throw error;
  }
}
/**
 * The changes that change a destination's, idea's or church's photos and nothing else, and where each one's photos are
 * (TRA-122). Only AI proposals make them, so `validate` refuses them, and AI changes change photos only with them.
 */
const PHOTO_CHANGES = { "destination.photos": "destination_images", "candidate.photos": "candidate_images", "church.photos": "church_images" } as const;
type PhotoChange = Extract<Mutation, { type: keyof typeof PHOTO_CHANGES }>;
function isPhotoChange(type: unknown): type is PhotoChange["type"] {
  return typeof type === "string" && Object.hasOwn(PHOTO_CHANGES, type);
}
/** A photo change as proposed: its item's ID, and its gallery, whose photos to add each name a new photo by its ID. */
function proposedPhotoChange(value: Input & { type: PhotoChange["type"] }): { id: string; gallery: Input & { add: Input[] } } {
  const id = idField(value);
  const gallery = value.gallery;
  if (!gallery || typeof gallery !== "object" || Array.isArray(gallery) || !Array.isArray((gallery as Input).add) || !Array.isArray((gallery as Input).remove)) {
    throw new ValidationError("Give the photo changes as gallery, with the photos to add and to remove.");
  }
  const { add, order } = gallery as Input & { add: unknown[] };
  if (add.some((photo) => !photo || typeof photo !== "object" || Array.isArray(photo))) throw new ValidationError("Give each photo to add as its new id and its url.");
  if (value.type !== "destination.photos" && order !== undefined) {
    throw new ValidationError("Only a destination's photos can be put in order. An idea's or church's photos keep their saved order, with new photos last.");
  }
  // Destination photos' focal points are chosen only in Travel's photo editor, so the owner's preview never hides one (TRA-53).
  if ((gallery as Input).focus !== undefined) throw new ValidationError("A photo's focal point can only be chosen in Travel. Photo changes keep each photo's focal point, and new photos start centered.");
  return { id, gallery: gallery as Input & { add: Input[] } };
}
/** A photo change, with the photos it adds from `photos`, which Travel downloaded and prepared for its proposal. */
function photoChange(value: Input & { type: PhotoChange["type"] }, photos: ReadonlyMap<string, PreparedImage>): PhotoChange {
  const { id, gallery: proposed } = proposedPhotoChange(value);
  const gallery = {
    ...proposed,
    add: proposed.add.map((photo) => {
      const photoId = idField(photo);
      const image = photos.get(photoId);
      if (!image) throw new ValidationError("This proposal's new photos are no longer available. Ask the assistant to propose them again.");
      return { id: photoId, ...image };
    }),
  };
  switch (value.type) {
    case "destination.photos": return { type: value.type, id, gallery: galleryField({ gallery }, "Destination")! };
    case "candidate.photos": return { type: value.type, id, gallery: galleryField({ gallery }, "Idea")! };
    case "church.photos": return { type: value.type, id, gallery: galleryField({ gallery }, "Church")! };
  }
}
/** A trip's headline image as proposed (TRA-174): the trip's ID, and the new image, named by its new ID, or null to remove it. */
function proposedTripImage(value: Input): { id: string; image: Input | null } {
  const id = idField(value);
  if (value.image === null) return { id, image: null };
  if (!value.image || typeof value.image !== "object" || Array.isArray(value.image)) throw new ValidationError("Give the headline image as image, with its new id and url, or null to remove it.");
  return { id, image: value.image as Input };
}
/** A headline image change, with the image it adds from `photos`, which Travel downloaded and prepared for its proposal. */
function tripImageChange(value: Input, photos: ReadonlyMap<string, PreparedImage>): Extract<Mutation, { type: "trip.image" }> {
  const { id, image } = proposedTripImage(value);
  if (image === null) return { type: "trip.image", id, image: null };
  const imageId = idField(image);
  const prepared = photos.get(imageId);
  if (!prepared) throw new ValidationError("This proposal's new photos are no longer available. Ask the assistant to propose them again.");
  return { type: "trip.image", id, image: { id: imageId, ...preparedImage(prepared, "Headline") } };
}
/**
 * Refuses any property of an assistant's change that its schema doesn't offer (TRA-174), so assistants change only the
 * fields Travel offers them, never a column the planner's checks would pass over, such as an owner or a calculated date.
 */
function offeredFields(value: Input, type: string): void {
  const other = Object.keys(value).find((name) => !CHANGE_FIELDS[type].includes(name));
  if (other !== undefined) throw new ValidationError(`${type} has no field ${other}.`);
}
/**
 * An AI change, checked by the planner's rules, with only the fields its schema offers. A photo or headline image change
 * takes the photos it adds from `photos` by their IDs; nothing an assistant sends is ever saved as a photo.
 */
function aiChange(input: unknown, photos: ReadonlyMap<string, PreparedImage>): Mutation {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ValidationError("Each change must be an object.");
  const value = input as Input;
  const change = proposedChange(value, photos);
  offeredFields(value, change.type);
  return change;
}
/** An AI change as the planner's rules check it. */
function proposedChange(value: Input, photos: ReadonlyMap<string, PreparedImage>): Mutation {
  if (isPhotoChange(value.type)) return photoChange(value as Input & { type: PhotoChange["type"] }, photos);
  if (value.type === "trip.image") return tripImageChange(value, photos);
  // Coordinates change only with these, which change nothing else, so a proposal never resends a place's other details (TRA-150).
  if (value.type === "candidate.coordinates" || value.type === "church.coordinates") {
    if (value.coordinates === undefined) throw new ValidationError("Give the coordinates, or null to remove them.");
    return { type: value.type, id: idField(value), coordinates: coordinatesField(value)! };
  }
  if ((value.type === "candidate.save" || value.type === "church.save") && "coordinates" in value) throw new ValidationError("Change coordinates with candidate.coordinates or church.coordinates.");
  // Each person arranges their own trips on All trips (TRA-16), an order assistants can't read.
  if (value.type === "trip.order") throw new ValidationError("Each person puts their own trips in order on All trips, so trip order can't be proposed.");
  // Each person likes items themselves (TRA-31), and an approved change is made as Travel's owner, so none is proposed.
  if (LIKE_CHANGES.includes(value.type as string)) throw new ValidationError("Each person likes trips, destinations, ideas and churches themselves, so likes can't be proposed.");
  // An assistant's headline image is one Travel downloads for trip.image, never one sent with the trip's details (TRA-174).
  if (value.type === "trip.save" && "image" in value) throw new ValidationError("Change a trip's headline image with trip.image.");
  if ("image" in value || "gallery" in value) throw new ValidationError("Change photos with destination.photos, candidate.photos or church.photos.");
  if (value.type === "destination.save" && (value.create !== undefined || value.tripId !== undefined)) throw new ValidationError("Add a destination to a trip with stop.add, or outside any trip with destination.create.");
  // Assistants name each month (TRA-158). Only a person's page opened before months were named leaves their names out.
  if (value.type === "destination.climate" && unnamedMonths(value.climate)) throw new ValidationError(NAME_EACH_MONTH);
  // Assistants give the U.S. travel advisory level, or null (TRA-171), the medical providers, or none (TRA-172), and the
  // local emergency number, or null (TRA-173). Only a person's page opened before each leaves it out.
  if (value.type === "destination.healthSafety" && leavesOut(value.healthSafety, "usAdvisoryLevel")) throw new ValidationError(GIVE_US_ADVISORY_LEVEL);
  if (value.type === "destination.healthSafety" && leavesOut(value.healthSafety, "medicalProviders")) throw new ValidationError(GIVE_MEDICAL_PROVIDERS);
  if (value.type === "destination.healthSafety" && leavesOut(value.healthSafety, "emergencyNumber")) throw new ValidationError(GIVE_EMERGENCY_NUMBER);
  if (["trip.save", "homeItem.save", "packingItem.save", "destination.save", "church.save", "candidate.save"].includes(value.type as string) && value.id === undefined) {
    throw new ValidationError("Give the id of the item to change, or a new UUID with create: true to add a trip, idea, church, At home item or packing item.");
  }
  return validate(value);
}
/** A change as its proposal records it: the photos it adds by their IDs alone, as their bytes are kept beside the proposal. */
function recorded(change: Mutation): unknown {
  switch (change.type) {
    case "destination.photos": case "candidate.photos": case "church.photos":
      return { ...change, gallery: { ...change.gallery, add: change.gallery.add.map(({ id }) => ({ id })) } };
    case "trip.image":
      return { ...change, image: change.image && { id: change.image.id } };
    default:
      return change;
  }
}
/** The photos a change adds, which its proposal keeps beside it until it is decided: a gallery's new photos, or a new headline image. */
function addedPhotos(change: Mutation): ({ id: string } & PreparedImage)[] {
  switch (change.type) {
    case "destination.photos": case "candidate.photos": case "church.photos": return change.gallery.add;
    case "trip.image": return change.image ? [change.image] : [];
    default: return [];
  }
}
/** A proposal's summary, and its changes before each is checked. */
function proposalChanges(input: Input): { summary: string; changes: unknown[] } {
  const summary = textField(input, "summary", 200, true);
  if (!Array.isArray(input.changes) || input.changes.length < 1 || input.changes.length > 50) throw new ValidationError("Propose from 1 to 50 changes.");
  return { summary, changes: input.changes };
}
/**
 * Checks everything about an AI proposal that Travel's data doesn't decide, and returns the photos its changes add, for
 * Travel to download before proposing it (TRA-122): each with a new ID, given once, and the address to download it from,
 * a trip's new headline image among them (TRA-174). Each change is checked again, against Travel's data, when it is proposed.
 */
export function checkAiProposal(input: Input): AiPhotoToAdd[] {
  const ids = new Set<string>();
  const toDownload = (index: number, photos: Input[]) => photos.map((photo) => {
    const id = idField(photo);
    if (ids.has(id.toLowerCase())) throw new ValidationError("Give each new photo its own id.");
    ids.add(id.toLowerCase());
    return { change: index + 1, id, url: textField(photo, "url", 2048, true) };
  });
  return proposalChanges(input).changes.flatMap((change, index) => numbered(index, () => {
    const value = change && typeof change === "object" && !Array.isArray(change) ? change as Input : undefined;
    if (value && isPhotoChange(value.type)) {
      offeredFields(value, value.type);
      return toDownload(index, proposedPhotoChange(value as Input & { type: PhotoChange["type"] }).gallery.add);
    }
    if (value?.type === "trip.image") {
      offeredFields(value, value.type);
      const { image } = proposedTripImage(value);
      return image ? toDownload(index, [image]) : [];
    }
    aiChange(change, new Map());
    return [];
  }));
}

/** The IDs and time a change gives the rows it adds. */
interface Make { id: () => string; now: () => string }
/** A save's: random IDs, and the time it is made. An AI proposal's make the same rows every time it runs (TRA-115). */
const LIVE: Make = { id: () => randomUUID(), now: () => new Date().toISOString() };

/**
 * The schema this build upgrades every database to, as SQLite's user_version. A schema change adds the next
 * upgrade in createStore and raises this to match; earlier upgrades keep their own numbers.
 */
export const SCHEMA_VERSION = 53;

/** A destination as schema 20 saved it, inside one trip, with that trip's owner and name. */
type TripDestinationRow = Omit<StoredDestination, "cityKey"> & Omit<TripStop, "destinationId"> & { tripName: string };
type Weather = Pick<Destination, "weatherHighF" | "weatherLowF" | "weatherRainfall" | "weatherPeriod" | "weatherSource">;
const AMOUNT_COLUMNS = [["miscDailyMinor", "miscCurrency"], ["hotelNightlyMinor", "hotelCurrency"], ["activitiesGeneralMinor", "activitiesCurrency"], ["foodDailyMinor", "foodCurrency"], ["shoppingMinor", "shoppingCurrency"]] as const;

function weatherOf(row: Weather): Weather {
  return { weatherHighF: row.weatherHighF, weatherLowF: row.weatherLowF, weatherRainfall: row.weatherRainfall, weatherPeriod: row.weatherPeriod, weatherSource: row.weatherSource };
}
function weatherText(weather: Weather): string {
  return [weather.weatherHighF === null ? "" : `High: ${weather.weatherHighF} °F`, weather.weatherLowF === null ? "" : `Low: ${weather.weatherLowF} °F`,
    weather.weatherPeriod && `Period: ${weather.weatherPeriod}`, weather.weatherRainfall && `Rainfall: ${weather.weatherRainfall}`, weather.weatherSource && `Source: ${weather.weatherSource}`]
    .filter(Boolean).join("\n");
}
function requirementsText(requirements: EntryRequirements): string {
  return [...ENTRY_REQUIREMENT_FIELDS.map((field) => requirements[field.name] && `${field.label}: ${requirements[field.name]}`),
    ...requirements.sources.map((source) => `Source: ${source.url}${source.description ? ` (${source.description})` : ""}`),
    requirements.lastCheckedDate && `Last checked: ${requirements.lastCheckedDate}`].filter(Boolean).join("\n");
}

/**
 * One owner's destinations for the same city become the first, from the oldest trip. Ideas, photos, churches and
 * notes are all kept. The first weather and entry requirements recorded are kept, and any other weather or entry
 * requirements are added to the notes as text. An amount, budgeting method, Church choice or idea selection is
 * kept when the destinations agree on it or only one of them set it; one they set differently is cleared, so it
 * can be entered again.
 */
function mergeDestinations(db: DatabaseSync, members: TripDestinationRow[]): Omit<StoredDestination, "cityKey"> {
  const [first] = members;
  const shared = { id: first.id, ownerId: first.ownerId, city: first.city, churchEnabled: first.churchEnabled, activitiesBudgetMode: first.activitiesBudgetMode, foodBudgetMode: first.foodBudgetMode };
  const amounts = Object.fromEntries(AMOUNT_COLUMNS.flatMap(([minor, currency]) => [[minor, first[minor]], [currency, first[currency]]]));
  if (members.length === 1) return { ...shared, ...amounts, ...weatherOf(first), notes: first.notes } as Omit<StoredDestination, "cityKey">;
  const ids = JSON.stringify(members.map((member) => member.id));
  for (const category of CATEGORIES) {
    const choosing = members.filter((member) => db.prepare("SELECT 1 FROM candidates WHERE destinationId = ? AND category = ? AND included = 1").get(member.id, category));
    if (choosing.length > 1) db.prepare("UPDATE candidates SET included = 0 WHERE category = ? AND destinationId IN (SELECT value FROM json_each(?))").run(category, ids);
    // Each list continues with the next destination's ideas, in their saved order.
    const ideas = members.flatMap((member) => db.prepare("SELECT id FROM candidates WHERE destinationId = ? AND category = ? ORDER BY position, id").all(member.id, category));
    ideas.forEach((idea, position) => db.prepare("UPDATE candidates SET destinationId = ?, position = ? WHERE id = ?").run(first.id, position, idea.id));
  }
  const photos = members.flatMap((member) => db.prepare("SELECT id, isMain FROM destination_images WHERE destinationId = ? ORDER BY position, id").all(member.id));
  const main = photos.find((photo) => photo.isMain === 1)?.id;
  photos.forEach((photo, position) => db.prepare("UPDATE destination_images SET destinationId = ?, position = ?, isMain = ? WHERE id = ?").run(first.id, position, Number(photo.id === main), photo.id));
  db.prepare("UPDATE churches SET destinationId = ? WHERE destinationId IN (SELECT value FROM json_each(?))").run(first.id, ids);

  const notes = [...new Set(members.map((member) => member.notes).filter(Boolean))];
  const recorded = members.filter((member) => member.weatherHighF !== null || member.weatherLowF !== null || member.weatherRainfall || member.weatherPeriod || member.weatherSource);
  const weather = weatherOf(recorded[0] ?? first);
  const weatherNotes = new Set([weatherText(weather)]);
  for (const member of recorded) {
    const text = weatherText(member);
    if (!weatherNotes.has(text)) notes.push(`Typical weather recorded in “${member.tripName}”:\n${text}`);
    weatherNotes.add(text);
  }
  const requirements = members.flatMap((member) => {
    const row = db.prepare("SELECT requirementsJson FROM destination_entry_requirements WHERE destinationId = ?").get(member.id);
    return row ? [{ member, json: row.requirementsJson as string, text: requirementsText(JSON.parse(row.requirementsJson as string) as EntryRequirements) }] : [];
  });
  const kept = requirements.find((record) => record.text) ?? requirements[0];
  const requirementNotes = new Set(kept ? [kept.text] : []);
  for (const record of requirements) {
    if (record.text && !requirementNotes.has(record.text)) notes.push(`Entry requirements recorded in “${record.member.tripName}”:\n${record.text}`);
    requirementNotes.add(record.text);
  }
  db.prepare("DELETE FROM destination_entry_requirements WHERE destinationId IN (SELECT value FROM json_each(?))").run(ids);
  if (kept) db.prepare("INSERT INTO destination_entry_requirements(destinationId, requirementsJson) VALUES(?, ?)").run(first.id, kept.json);

  const agreed = <T>(values: T[], cleared: T): T => new Set(values).size === 1 ? values[0] : cleared;
  for (const [minor, currency] of AMOUNT_COLUMNS) {
    const set = members.filter((member) => member[minor] !== null);
    if (new Set(set.map((member) => member[minor])).size > 1) Object.assign(amounts, { [minor]: null, [currency]: "USD" });
    else if (set.length) Object.assign(amounts, { [minor]: set[0][minor], [currency]: set[0][currency] });
  }
  return {
    ...shared, ...amounts, ...weather, notes: notes.join("\n\n"),
    activitiesBudgetMode: agreed(members.map((member) => member.activitiesBudgetMode), "itemized"),
    foodBudgetMode: agreed(members.map((member) => member.foodBudgetMode), "itemized"),
    churchEnabled: agreed(members.map((member) => member.churchEnabled), 1),
  } as Omit<StoredDestination, "cityKey">;
}

/**
 * Schema 21 (TRA-105): every destination was one trip's, and now each owner has one shared destination per city
 * that trips visit through stops. Each old destination becomes a stop with the same ID, so its travel connections,
 * order, stay notes, nights and dates stay with its trip, and links to it keep working.
 */
function shareDestinations(db: DatabaseSync) {
  const rows = db.prepare(`SELECT destinations.*, trips.ownerId, trips.name AS tripName FROM destinations JOIN trips ON trips.id = destinations.tripId
    ORDER BY trips.createdAt, trips.id, destinations.position, destinations.id`).all() as unknown as TripDestinationRow[];
  const groups = new Map<string, TripDestinationRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.ownerId, destinationKey(row.city)]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const amountColumns = AMOUNT_COLUMNS.flat();
  db.exec(`
    CREATE TABLE shared_destinations (
      id TEXT PRIMARY KEY, ownerId TEXT NOT NULL REFERENCES accounts(id),
      city TEXT NOT NULL, cityKey TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
      ${amountColumns.map((column) => column.endsWith("Minor") ? `${column} INTEGER CHECK(${column} BETWEEN 0 AND 9007199254740991)` : `${column} TEXT`).join(", ")},
      activitiesBudgetMode TEXT NOT NULL DEFAULT 'itemized' CHECK(activitiesBudgetMode IN ('itemized', 'general')),
      foodBudgetMode TEXT NOT NULL DEFAULT 'itemized' CHECK(foodBudgetMode IN ('itemized', 'daily')),
      weatherHighF REAL, weatherLowF REAL,
      weatherRainfall TEXT NOT NULL DEFAULT '', weatherPeriod TEXT NOT NULL DEFAULT '', weatherSource TEXT NOT NULL DEFAULT '',
      churchEnabled INTEGER NOT NULL DEFAULT 1 CHECK(churchEnabled IN (0,1))
    ) STRICT;
    CREATE TABLE trip_stops (
      id TEXT PRIMARY KEY, tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      destinationId TEXT NOT NULL REFERENCES destinations(id),
      position INTEGER NOT NULL CHECK(position >= 0), stay TEXT NOT NULL DEFAULT '',
      nights INTEGER CHECK(nights BETWEEN 0 AND 3652058),
      arrivalDate TEXT, departureDate TEXT, legacyArrivalDate TEXT, legacyDepartureDate TEXT
    ) STRICT;
  `);
  const columns = ["id", "ownerId", "city", "cityKey", "notes", ...amountColumns, "activitiesBudgetMode", "foodBudgetMode", "weatherHighF", "weatherLowF", "weatherRainfall", "weatherPeriod", "weatherSource", "churchEnabled"] as const;
  const insertDestination = db.prepare(`INSERT INTO shared_destinations(${columns.join(", ")}) VALUES(${columns.map(() => "?").join(", ")})`);
  const insertStop = db.prepare("INSERT INTO trip_stops(id, tripId, destinationId, position, stay, nights, arrivalDate, departureDate, legacyArrivalDate, legacyDepartureDate) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const members of groups.values()) {
    const destination: StoredDestination = { ...mergeDestinations(db, members), cityKey: destinationKey(members[0].city) };
    insertDestination.run(...columns.map((column) => destination[column]));
    for (const stop of members) insertStop.run(stop.id, stop.tripId, destination.id, stop.position, stop.stay, stop.nights, stop.arrivalDate, stop.departureDate, stop.legacyArrivalDate, stop.legacyDepartureDate);
  }
  // Travel connections join a trip's stops now. The other tables keep referring to destinations by name, so the
  // shared table takes the old one's place.
  db.exec(`
    CREATE TABLE shared_legs (
      id TEXT PRIMARY KEY, tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      fromId TEXT REFERENCES trip_stops(id) ON DELETE CASCADE,
      toId TEXT REFERENCES trip_stops(id) ON DELETE CASCADE,
      method TEXT NOT NULL DEFAULT '', priceCents INTEGER CHECK(priceCents BETWEEN 0 AND ${MAX_AMOUNT_CENTS}),
      departure TEXT NOT NULL DEFAULT '', arrival TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
      itineraryJson TEXT NOT NULL DEFAULT '[]', linksJson TEXT NOT NULL DEFAULT '[]',
      CHECK(fromId IS NOT NULL OR toId IS NOT NULL), CHECK(fromId IS NULL OR toId IS NULL OR fromId != toId)
    ) STRICT;
    INSERT INTO shared_legs(id, tripId, fromId, toId, method, priceCents, departure, arrival, url, notes, itineraryJson, linksJson)
      SELECT id, tripId, fromId, toId, method, priceCents, departure, arrival, url, notes, itineraryJson, linksJson FROM legs;
    DROP TABLE legs;
    ALTER TABLE shared_legs RENAME TO legs;
    DROP TABLE destinations;
    ALTER TABLE shared_destinations RENAME TO destinations;
  `);
}

/**
 * Opens Travel's database, upgrading it in one transaction. `ownerEmail` is the designated owner
 * from deployment configuration: authorized at every start, and the owner of every trip from before sharing.
 */
export function createStore(databasePath: string, ownerEmail: string) {
  const owner = emailAddress(ownerEmail);
  if (databasePath !== ":memory:") mkdirSync(dirname(resolve(databasePath)), { recursive: true });
  const db = new DatabaseSync(databasePath, { timeout: 5000 });
  try {
    // An upgrade may rebuild a table others refer to, which SQLite allows only with foreign keys off, and they can
    // only be switched outside a transaction. The upgrade checks every reference itself before it commits.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN IMMEDIATE");
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version > SCHEMA_VERSION) throw new Error("This database was created by a newer version of the travel app.");
    // A new database starts with the schema 1 tables, which the upgrades below bring up to date.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trips'").get()) db.exec(`
    CREATE TABLE IF NOT EXISTS trips (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, dateLabel TEXT NOT NULL DEFAULT '',
      homeCity TEXT NOT NULL DEFAULT '', travelers INTEGER NOT NULL CHECK(travelers BETWEEN 1 AND 999),
      notes TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS destinations (
      id TEXT PRIMARY KEY, tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      city TEXT NOT NULL, stay TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL CHECK(position >= 0)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS destinations_trip ON destinations(tripId, position);
    CREATE TABLE IF NOT EXISTS legs (
      id TEXT PRIMARY KEY, tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      fromId TEXT REFERENCES destinations(id) ON DELETE CASCADE,
      toId TEXT REFERENCES destinations(id) ON DELETE CASCADE,
      method TEXT NOT NULL DEFAULT '', priceCents INTEGER CHECK(priceCents BETWEEN 0 AND ${MAX_AMOUNT_CENTS}),
      departure TEXT NOT NULL DEFAULT '', arrival TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
      CHECK(fromId IS NOT NULL OR toId IS NOT NULL), CHECK(fromId IS NULL OR toId IS NULL OR fromId != toId)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS legs_route ON legs(tripId, ifnull(fromId, ''), ifnull(toId, ''));
    CREATE TABLE IF NOT EXISTS candidates (
      id TEXT PRIMARY KEY, destinationId TEXT NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
      category TEXT NOT NULL CHECK(category IN ('hotels', 'activities', 'restaurants')),
      name TEXT NOT NULL, priceCents INTEGER CHECK(priceCents BETWEEN 0 AND ${MAX_AMOUNT_CENTS}),
      address TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
      included INTEGER NOT NULL DEFAULT 0 CHECK(included IN (0,1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS candidates_destination ON candidates(destinationId);
    CREATE UNIQUE INDEX IF NOT EXISTS selected_hotel ON candidates(destinationId) WHERE category = 'hotels' AND included = 1;
    `);
    // Version 1 reset user_version at startup. Check columns as well so a rollback
    // followed by redeployment cannot repeat ALTER TABLE or replace saved links.
    const hasColumn = (table: "trips" | "destinations" | "legs" | "candidates" | "churches" | "candidate_images" | "destination_images" | "church_images" | "trip_images" | "ai_proposal_photos", column: string) =>
      db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
    // Before schema 21 each destination belonged to one trip. The upgrades from then add trip columns only to such a
    // table, so replaying them on a later database leaves its shared destinations as they are.
    const tripDestinations = hasColumn("destinations", "tripId");
    // Schema 26 records which cities were chosen from suggestions. A replay keeps those records as they are.
    const recordsSuggestions = hasColumn("destinations", "cityFromSuggestion");
    if (version < 2) {
      if (!hasColumn("trips", "returnCity")) db.exec("ALTER TABLE trips ADD COLUMN returnCity TEXT;");
      if (!hasColumn("legs", "itineraryJson")) db.exec("ALTER TABLE legs ADD COLUMN itineraryJson TEXT NOT NULL DEFAULT '[]';");
      db.exec("PRAGMA user_version = 2;");
    }
    if (version < 3) {
      for (const table of ["legs", "candidates"] as const) {
        if (hasColumn(table, "linksJson")) continue;
        db.exec(`ALTER TABLE ${table} ADD COLUMN linksJson TEXT NOT NULL DEFAULT '[]';`);
        const update = db.prepare(`UPDATE ${table} SET linksJson = ? WHERE id = ?`);
        for (const row of db.prepare(`SELECT id, url FROM ${table} WHERE url != ''`).all()) {
          update.run(JSON.stringify([{ id: randomUUID(), url: row.url, description: "" }]), row.id);
        }
      }
      db.exec("PRAGMA user_version = 3;");
    }
    if (version < 4) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS destination_images (
          destinationId TEXT PRIMARY KEY REFERENCES destinations(id) ON DELETE CASCADE,
          version TEXT NOT NULL, data BLOB NOT NULL
        ) STRICT;
        PRAGMA user_version = 4;
      `);
    }
    if (version < 5) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS candidate_images (
          candidateId TEXT PRIMARY KEY REFERENCES candidates(id) ON DELETE CASCADE,
          version TEXT NOT NULL, data BLOB NOT NULL
        ) STRICT;
        PRAGMA user_version = 5;
      `);
    }
    if (version < 6) {
      if (!hasColumn("candidate_images", "id")) {
        db.exec(`
          ALTER TABLE candidate_images RENAME TO candidate_images_single;
          CREATE TABLE candidate_images (
            id TEXT PRIMARY KEY, candidateId TEXT NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
            version TEXT NOT NULL, data BLOB NOT NULL,
            position INTEGER NOT NULL CHECK(position >= 0), isMain INTEGER NOT NULL CHECK(isMain IN (0,1))
          ) STRICT;
          INSERT INTO candidate_images(id, candidateId, version, data, position, isMain)
            SELECT candidateId, candidateId, version, data, 0, 1 FROM candidate_images_single;
          DROP TABLE candidate_images_single;
        `);
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS candidate_main_image ON candidate_images(candidateId) WHERE isMain = 1;
        CREATE INDEX IF NOT EXISTS candidate_image_order ON candidate_images(candidateId, position);
        PRAGMA user_version = 6;
      `);
    }
    if (version < 7) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS home_items (
          id TEXT PRIMARY KEY, tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
          name TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
          priceCents INTEGER CHECK(priceCents BETWEEN 0 AND ${MAX_AMOUNT_CENTS}),
          completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)), createdAt TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS home_items_trip ON home_items(tripId, createdAt, id);
        PRAGMA user_version = 7;
      `);
    }
    if (version < 8) {
      if (tripDestinations && !hasColumn("destinations", "arrivalDate")) db.exec("ALTER TABLE destinations ADD COLUMN arrivalDate TEXT;");
      if (tripDestinations && !hasColumn("destinations", "departureDate")) db.exec("ALTER TABLE destinations ADD COLUMN departureDate TEXT;");
      if (!hasColumn("destinations", "miscDailyMinor")) db.exec("ALTER TABLE destinations ADD COLUMN miscDailyMinor INTEGER CHECK(miscDailyMinor BETWEEN 0 AND 9007199254740991);");
      if (!hasColumn("destinations", "miscCurrency")) db.exec("ALTER TABLE destinations ADD COLUMN miscCurrency TEXT;");
      db.exec("PRAGMA user_version = 8;");
    }
    if (version < 9) {
      if (!hasColumn("destinations", "hotelNightlyMinor")) db.exec("ALTER TABLE destinations ADD COLUMN hotelNightlyMinor INTEGER CHECK(hotelNightlyMinor BETWEEN 0 AND 9007199254740991);");
      if (!hasColumn("destinations", "hotelCurrency")) db.exec("ALTER TABLE destinations ADD COLUMN hotelCurrency TEXT;");
      db.exec("PRAGMA user_version = 9;");
    }
    if (version < 10) {
      if (!hasColumn("destinations", "activitiesBudgetMode")) db.exec("ALTER TABLE destinations ADD COLUMN activitiesBudgetMode TEXT NOT NULL DEFAULT 'itemized' CHECK(activitiesBudgetMode IN ('itemized', 'general'));");
      if (!hasColumn("destinations", "activitiesGeneralMinor")) db.exec("ALTER TABLE destinations ADD COLUMN activitiesGeneralMinor INTEGER CHECK(activitiesGeneralMinor BETWEEN 0 AND 9007199254740991);");
      if (!hasColumn("destinations", "activitiesCurrency")) db.exec("ALTER TABLE destinations ADD COLUMN activitiesCurrency TEXT;");
      db.exec("PRAGMA user_version = 10;");
    }
    if (version < 11) {
      if (!hasColumn("destinations", "foodBudgetMode")) db.exec("ALTER TABLE destinations ADD COLUMN foodBudgetMode TEXT NOT NULL DEFAULT 'itemized' CHECK(foodBudgetMode IN ('itemized', 'daily'));");
      if (!hasColumn("destinations", "foodDailyMinor")) db.exec("ALTER TABLE destinations ADD COLUMN foodDailyMinor INTEGER CHECK(foodDailyMinor BETWEEN 0 AND 9007199254740991);");
      if (!hasColumn("destinations", "foodCurrency")) db.exec("ALTER TABLE destinations ADD COLUMN foodCurrency TEXT;");
      db.exec("PRAGMA user_version = 11;");
    }
    if (version < 12) {
      if (!hasColumn("destinations", "shoppingMinor")) db.exec("ALTER TABLE destinations ADD COLUMN shoppingMinor INTEGER CHECK(shoppingMinor BETWEEN 0 AND 9007199254740991);");
      if (!hasColumn("destinations", "shoppingCurrency")) db.exec("ALTER TABLE destinations ADD COLUMN shoppingCurrency TEXT;");
      db.exec("PRAGMA user_version = 12;");
    }
    if (version < 13) {
      if (!hasColumn("destinations", "weatherHighF")) db.exec("ALTER TABLE destinations ADD COLUMN weatherHighF REAL;");
      if (!hasColumn("destinations", "weatherLowF")) db.exec("ALTER TABLE destinations ADD COLUMN weatherLowF REAL;");
      for (const column of ["weatherRainfall", "weatherPeriod", "weatherSource"]) {
        if (!hasColumn("destinations", column)) db.exec("ALTER TABLE destinations ADD COLUMN " + column + " TEXT NOT NULL DEFAULT '';");
      }
      db.exec("PRAGMA user_version = 13;");
    }
    if (version < 14) {
      if (!hasColumn("destinations", "churchEnabled")) {
        db.exec("ALTER TABLE destinations ADD COLUMN churchEnabled INTEGER NOT NULL DEFAULT 0 CHECK(churchEnabled IN (0,1));");
        if (tripDestinations) for (const row of db.prepare("SELECT id, arrivalDate, departureDate FROM destinations").all()) {
          if (containsSunday(row.arrivalDate as string | null, row.departureDate as string | null)) {
            db.prepare("UPDATE destinations SET churchEnabled = 1 WHERE id = ?").run(row.id);
          }
        }
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS churches (
          id TEXT PRIMARY KEY, destinationId TEXT NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
          name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', denomination TEXT NOT NULL DEFAULT '',
          url TEXT NOT NULL DEFAULT '', massTimesJson TEXT NOT NULL DEFAULT '[]'
        ) STRICT;
        CREATE INDEX IF NOT EXISTS churches_destination ON churches(destinationId);
        CREATE TABLE IF NOT EXISTS church_images (
          id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
          version TEXT NOT NULL, data BLOB NOT NULL,
          position INTEGER NOT NULL CHECK(position >= 0), isMain INTEGER NOT NULL CHECK(isMain IN (0,1))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS church_main_image ON church_images(churchId) WHERE isMain = 1;
        CREATE INDEX IF NOT EXISTS church_image_order ON church_images(churchId, position);
        PRAGMA user_version = 14;
      `);
    }
    // Refuse contrary data without changing its numbers or currency labels.
    for (const column of ["miscCurrency", "hotelCurrency", "activitiesCurrency", "foodCurrency", "shoppingCurrency"]) {
      if (db.prepare("SELECT 1 FROM destinations WHERE " + column + " IS NOT NULL AND " + column + " != 'USD' LIMIT 1").get()) {
        throw new Error("Unexpected non-USD data in " + column + ". Travel 1.2 requires USD. No amounts were converted; review the source database before upgrading.");
      }
    }
    if (version < 15) {
      if (!hasColumn("trips", "startDate")) db.exec("ALTER TABLE trips ADD COLUMN startDate TEXT;");
      if (tripDestinations) {
        const initializeDates = !hasColumn("destinations", "nights");
        if (!hasColumn("destinations", "nights")) db.exec("ALTER TABLE destinations ADD COLUMN nights INTEGER CHECK(nights BETWEEN 0 AND 3652058);");
        if (!hasColumn("destinations", "legacyArrivalDate")) {
          db.exec("ALTER TABLE destinations ADD COLUMN legacyArrivalDate TEXT; UPDATE destinations SET legacyArrivalDate = arrivalDate;");
        }
        if (!hasColumn("destinations", "legacyDepartureDate")) {
          db.exec("ALTER TABLE destinations ADD COLUMN legacyDepartureDate TEXT; UPDATE destinations SET legacyDepartureDate = departureDate;");
        }
        if (initializeDates) {
          for (const trip of db.prepare("SELECT id FROM trips").all()) {
            const stops = db.prepare("SELECT * FROM destinations WHERE tripId = ? ORDER BY position, id").all(trip.id) as unknown as TripStop[];
            const backfill = backfillDates(stops);
            db.prepare("UPDATE trips SET startDate = ? WHERE id = ?").run(backfill.startDate, trip.id);
            for (const stop of backfill.destinations) db.prepare("UPDATE destinations SET nights = ? WHERE id = ?").run(stop.nights, stop.id);
            const scheduled = db.prepare("SELECT id, nights FROM destinations WHERE tripId = ? ORDER BY position, id").all(trip.id) as unknown as TripStop[];
            // Until schema 52, no travel connection had nights spent traveling (TRA-185).
            const route = [null, ...scheduled.map((stop) => stop.id), null];
            const schedule = sequenceDates(backfill.startDate, scheduled, route.slice(1).map((toId, index) => ({ fromId: route[index], toId, travelNights: 0 })));
            for (const stop of schedule.destinations) db.prepare("UPDATE destinations SET arrivalDate = ?, departureDate = ? WHERE id = ?").run(stop.arrivalDate, stop.departureDate, stop.id);
          }
        }
      }
      db.exec("PRAGMA user_version = 15;");
    }
    if (version < 16) {
      // Initialize once in the previously displayed alphabetical order. Replays
      // must retain users' subsequent ordering and priority choices.
      if (!hasColumn("candidates", "position")) {
        db.exec(`
          ALTER TABLE candidates ADD COLUMN position INTEGER NOT NULL DEFAULT 0 CHECK(position >= 0);
          WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY destinationId, category ORDER BY name COLLATE NOCASE, id) - 1 AS position
            FROM candidates
          )
          UPDATE candidates SET position = (SELECT position FROM ordered WHERE ordered.id = candidates.id);
        `);
      }
      if (!hasColumn("candidates", "mustDo")) {
        db.exec("ALTER TABLE candidates ADD COLUMN mustDo INTEGER NOT NULL DEFAULT 0 CHECK(mustDo IN (0,1) AND (category != 'hotels' OR mustDo = 0));");
      }
      db.exec("CREATE INDEX IF NOT EXISTS candidate_order ON candidates(destinationId, category, position, id); PRAGMA user_version = 16;");
    }
    if (version < 17) {
      if (!hasColumn("destination_images", "id")) {
        db.exec(`
          ALTER TABLE destination_images RENAME TO destination_images_single;
          CREATE TABLE destination_images (
            id TEXT PRIMARY KEY, destinationId TEXT NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
            version TEXT NOT NULL, data BLOB NOT NULL,
            position INTEGER NOT NULL CHECK(position >= 0), isMain INTEGER NOT NULL CHECK(isMain IN (0,1))
          ) STRICT;
          INSERT INTO destination_images(id, destinationId, version, data, position, isMain)
            SELECT destinationId, destinationId, version, data, 0, 1 FROM destination_images_single;
          DROP TABLE destination_images_single;
        `);
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS destination_main_image ON destination_images(destinationId) WHERE isMain = 1;
        CREATE INDEX IF NOT EXISTS destination_image_order ON destination_images(destinationId, position);
        PRAGMA user_version = 17;
      `);
    }
    if (version < 18) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS destination_entry_requirements (
          destinationId TEXT PRIMARY KEY REFERENCES destinations(id) ON DELETE CASCADE,
          requirementsJson TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version = 18;
      `);
    }
    if (version < 19) {
      // An email is authorized first; its stable Google subject is bound at the first sign-in.
      // Sessions keep only a hash of each browser's token, so a copy of the database signs nobody in.
      db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE CHECK(email != '' AND email = lower(trim(email))),
          googleSubject TEXT UNIQUE CHECK(googleSubject IS NULL OR googleSubject != ''),
          name TEXT,
          authorizedAt TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS sessions (
          tokenHash TEXT PRIMARY KEY,
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          expiresAt INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS sessions_account ON sessions(accountId);
        PRAGMA user_version = 19;
      `);
    }
    // The designated owner comes from deployment configuration, never from whoever signs in first.
    const ownerId = authorizeAccount(owner).id;
    if (version < 20) {
      // Every trip has one owner, who may share it with other accounts. Trips from before sharing all
      // go to the designated owner; a replay finds none without an owner and changes nothing.
      // SQLite can't add a NOT NULL column that references another table, so triggers keep every trip owned.
      if (!hasColumn("trips", "ownerId")) db.exec("ALTER TABLE trips ADD COLUMN ownerId TEXT REFERENCES accounts(id);");
      db.prepare("UPDATE trips SET ownerId = ? WHERE ownerId IS NULL").run(ownerId);
      db.exec(`
        CREATE INDEX IF NOT EXISTS trips_owner ON trips(ownerId);
        CREATE TRIGGER IF NOT EXISTS trips_insert_owner BEFORE INSERT ON trips WHEN NEW.ownerId IS NULL
          BEGIN SELECT RAISE(ABORT, 'Every trip needs an owner.'); END;
        CREATE TRIGGER IF NOT EXISTS trips_update_owner BEFORE UPDATE OF ownerId ON trips WHEN NEW.ownerId IS NULL
          BEGIN SELECT RAISE(ABORT, 'Every trip needs an owner.'); END;
        CREATE TABLE IF NOT EXISTS trip_shares (
          tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          sharedAt TEXT NOT NULL,
          PRIMARY KEY (tripId, accountId)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS trip_shares_account ON trip_shares(accountId);
        PRAGMA user_version = 20;
      `);
    }
    if (version < 21) {
      // Each owner has one shared destination per city, and trips visit destinations through stops (TRA-105).
      // A replay finds destinations already shared and changes nothing.
      if (tripDestinations) shareDestinations(db);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS destinations_city ON destinations(ownerId, cityKey);
        CREATE INDEX IF NOT EXISTS trip_stops_trip ON trip_stops(tripId, position);
        CREATE INDEX IF NOT EXISTS trip_stops_destination ON trip_stops(destinationId);
        CREATE UNIQUE INDEX IF NOT EXISTS legs_route ON legs(tripId, ifnull(fromId, ''), ifnull(toId, ''));
        CREATE TRIGGER IF NOT EXISTS trip_stops_insert_owner BEFORE INSERT ON trip_stops
          WHEN (SELECT ownerId FROM destinations WHERE id = NEW.destinationId) IS NOT (SELECT ownerId FROM trips WHERE id = NEW.tripId)
          BEGIN SELECT RAISE(ABORT, 'A trip can only visit its owner''s destinations.'); END;
        CREATE TRIGGER IF NOT EXISTS trip_stops_update_owner BEFORE UPDATE OF tripId, destinationId ON trip_stops
          WHEN (SELECT ownerId FROM destinations WHERE id = NEW.destinationId) IS NOT (SELECT ownerId FROM trips WHERE id = NEW.tripId)
          BEGIN SELECT RAISE(ABORT, 'A trip can only visit its owner''s destinations.'); END;
        PRAGMA user_version = 21;
      `);
    }
    if (version < 22) {
      // Each destination's manually maintained health and safety research (TRA-14). A replay keeps saved records.
      db.exec(`
        CREATE TABLE IF NOT EXISTS destination_health_safety (
          destinationId TEXT PRIMARY KEY REFERENCES destinations(id) ON DELETE CASCADE,
          healthSafetyJson TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version = 22;
      `);
    }
    if (version < 23) {
      // Each trip's tags (TRA-17), one row per trip and tag. `tagKey` is the tag's name ignoring letter case, spacing and
      // Unicode form, so a trip has each tag once. A tag exists while a trip has it, and goes with each trip's deletion.
      // A replay keeps saved tags.
      db.exec(`
        CREATE TABLE IF NOT EXISTS trip_tags (
          tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
          tagKey TEXT NOT NULL CHECK(tagKey != ''),
          name TEXT NOT NULL CHECK(name != ''),
          PRIMARY KEY (tripId, tagKey)
        ) STRICT;
        PRAGMA user_version = 23;
      `);
    }
    if (version < 24) {
      // ChatGPT and Claude connections, and the changes they propose for the designated owner to approve (TRA-115).
      // Codes and tokens are kept only as hashes, as sessions are. A proposal can't be changed once it is made, and is
      // decided once. A replay keeps every row.
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_clients (
          id TEXT PRIMARY KEY, redirectUrisJson TEXT NOT NULL, registeredAt INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS ai_authorization_codes (
          codeHash TEXT PRIMARY KEY,
          clientId TEXT NOT NULL REFERENCES ai_clients(id) ON DELETE CASCADE,
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          redirectUri TEXT NOT NULL, codeChallenge TEXT NOT NULL, expiresAt INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS ai_connections (
          id TEXT PRIMARY KEY,
          clientId TEXT NOT NULL REFERENCES ai_clients(id) ON DELETE CASCADE,
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          platform TEXT NOT NULL CHECK(platform IN ('Claude', 'ChatGPT')),
          connectedAt INTEGER NOT NULL, lastUsedAt INTEGER NOT NULL,
          accessTokenHash TEXT NOT NULL UNIQUE, accessExpiresAt INTEGER NOT NULL,
          refreshTokenHash TEXT NOT NULL UNIQUE, refreshExpiresAt INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS ai_proposals (
          id TEXT PRIMARY KEY,
          connectionId TEXT NOT NULL REFERENCES ai_connections(id) ON DELETE CASCADE,
          summary TEXT NOT NULL, changesJson TEXT NOT NULL, previewJson TEXT NOT NULL, effectsJson TEXT NOT NULL,
          createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'applied', 'rejected', 'failed')),
          decidedAt INTEGER, error TEXT,
          CHECK((status = 'pending') = (decidedAt IS NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ai_proposals_connection ON ai_proposals(connectionId);
        CREATE TRIGGER IF NOT EXISTS ai_proposals_unchanged
          BEFORE UPDATE OF id, connectionId, summary, changesJson, previewJson, effectsJson, createdAt, expiresAt ON ai_proposals
          BEGIN SELECT RAISE(ABORT, 'A proposal can''t be changed once it is made.'); END;
        CREATE TRIGGER IF NOT EXISTS ai_proposals_decided_once
          BEFORE UPDATE OF status, decidedAt, error ON ai_proposals WHEN OLD.status != 'pending'
          BEGIN SELECT RAISE(ABORT, 'A proposal is decided once.'); END;
        PRAGMA user_version = 24;
      `);
    }
    if (version < 25) {
      // The photos ChatGPT and Claude propose (TRA-122), downloaded and prepared as uploads are, kept beside their
      // proposal, by the IDs its changes give them, until it is decided or expires. They can't be changed once
      // proposed. A replay keeps every row.
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_proposal_photos (
          proposalId TEXT NOT NULL REFERENCES ai_proposals(id) ON DELETE CASCADE,
          id TEXT NOT NULL, data BLOB NOT NULL,
          PRIMARY KEY (proposalId, id)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS ai_proposal_photos_unchanged BEFORE UPDATE ON ai_proposal_photos
          BEGIN SELECT RAISE(ABORT, 'A proposal''s photos can''t be changed once it is made.'); END;
        PRAGMA user_version = 25;
      `);
    }
    if (version < 26) {
      // Whether each destination's city is the label of a city suggestion chosen for it, the only city shown shorter
      // (TRA-76). No saved city is known to be one, so each shows exactly as saved. A replay keeps the saved records.
      if (!hasColumn("destinations", "cityFromSuggestion")) db.exec("ALTER TABLE destinations ADD COLUMN cityFromSuggestion INTEGER NOT NULL DEFAULT 0 CHECK(cityFromSuggestion IN (0,1));");
      db.exec("PRAGMA user_version = 26;");
    }
    if (version < 27) {
      // Schema 26 started every saved city unrecorded, so one chosen from a suggestion before then showed in full. Record
      // once each unrecorded city in a suggestion's shape, typed or not: in a database at schema 26, or one schema 26
      // starts recording in this upgrade. A replay, from the version a build before schema 3 leaves, keeps every record
      // (TRA-129).
      if (version === 26 || !recordsSuggestions) {
        const record = db.prepare("UPDATE destinations SET cityFromSuggestion = 1 WHERE id = ?");
        for (const row of db.prepare("SELECT id, city FROM destinations WHERE cityFromSuggestion = 0").all()) {
          if (hasSuggestionLabelShape(row.city as string)) record.run(row.id as string);
        }
      }
      db.exec("PRAGMA user_version = 27;");
    }
    if (version < 28) {
      // The meals and visits each restaurant suits (TRA-36), as a list that only restaurants fill. Every saved idea starts
      // with none. A replay keeps saved types.
      if (!hasColumn("candidates", "restaurantTypesJson")) db.exec("ALTER TABLE candidates ADD COLUMN restaurantTypesJson TEXT NOT NULL DEFAULT '[]' CHECK(category = 'restaurants' OR restaurantTypesJson = '[]');");
      db.exec("PRAGMA user_version = 28;");
    }
    if (version < 29) {
      // Each travel connection's miscellaneous spending on the way, such as airport meals and layover purchases, for the
      // whole party (TRA-26). Every saved connection starts without an estimate. A replay keeps saved amounts.
      if (!hasColumn("legs", "miscCents")) db.exec(`ALTER TABLE legs ADD COLUMN miscCents INTEGER CHECK(miscCents BETWEEN 0 AND ${MAX_AMOUNT_CENTS});`);
      db.exec("PRAGMA user_version = 29;");
    }
    if (version < 30) {
      // Each destination photo's focal point (TRA-53): the point of the photo, as percentages of its width and height from
      // its top left corner, that stays in view where it is cropped to fit. Every saved photo starts centered, as galleries
      // have always shown it. A replay keeps saved focal points.
      for (const column of ["focusX", "focusY"]) {
        if (!hasColumn("destination_images", column)) db.exec(`ALTER TABLE destination_images ADD COLUMN ${column} REAL NOT NULL DEFAULT 50 CHECK(${column} BETWEEN 0 AND 100);`);
      }
      db.exec("PRAGMA user_version = 30;");
    }
    if (version < 31) {
      // Each destination's tagline (TRA-125): the line its page shows above its name, saved as typed. Every saved
      // destination starts without one, so its page keeps the default heading. A replay keeps saved taglines.
      if (!hasColumn("destinations", "tagline")) db.exec("ALTER TABLE destinations ADD COLUMN tagline TEXT NOT NULL DEFAULT '';");
      db.exec("PRAGMA user_version = 31;");
    }
    if (version < 32) {
      // Each photo's thumbnail (TRA-89), which gallery thumbnails and editor previews show instead of the photo: WebP, of
      // the whole photo scaled down to cover 480 × 320. Photos are saved with theirs from now on. A photo saved before has
      // none, since an upgrade can't decode images, so its thumbnail route makes one from the photo whenever asked. A
      // photo ChatGPT or Claude proposed before has none either, so its proposal can't be approved. A replay keeps saved
      // thumbnails.
      for (const table of ["destination_images", "candidate_images", "church_images", "ai_proposal_photos"] as const) {
        if (!hasColumn(table, "thumbnail")) db.exec(`ALTER TABLE ${table} ADD COLUMN thumbnail BLOB;`);
      }
      db.exec("PRAGMA user_version = 32;");
    }
    if (version < 33) {
      // Each account's own order of the trips it can open on All trips (TRA-16), by position from 0. A trip created or
      // shared with the account since this upgrade or since it last arranged its trips has no position, and comes after
      // those that do. The upgrade records the order All trips has shown until now, newest trip first, for each account,
      // so no list changes. A replay keeps saved orders.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trip_order'").get()) db.exec(`
        CREATE TABLE trip_order (
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
          position INTEGER NOT NULL CHECK(position >= 0),
          PRIMARY KEY (accountId, tripId)
        ) STRICT;
        INSERT INTO trip_order(accountId, tripId, position)
          SELECT accountId, tripId, ROW_NUMBER() OVER (PARTITION BY accountId ORDER BY createdAt DESC, tripId) - 1
          FROM (SELECT ownerId AS accountId, id AS tripId, createdAt FROM trips
            UNION SELECT trip_shares.accountId, trips.id, trips.createdAt FROM trip_shares JOIN trips ON trips.id = trip_shares.tripId);
      `);
      db.exec("PRAGMA user_version = 33;");
    }
    if (version < 34) {
      // Each trip's optional headline image (TRA-133), prepared as uploads are, with its crops: a focal point and zoom
      // for the top of the trip's card on All trips, and its own for the banner on the trip's page. Every saved trip starts
      // without one, so nothing looks different. Deleting a trip deletes its image. A replay keeps saved images.
      db.exec(`
        CREATE TABLE IF NOT EXISTS trip_images (
          tripId TEXT PRIMARY KEY REFERENCES trips(id) ON DELETE CASCADE,
          version TEXT NOT NULL, data BLOB NOT NULL,
          cardFocusX REAL NOT NULL CHECK(cardFocusX BETWEEN 0 AND 100), cardFocusY REAL NOT NULL CHECK(cardFocusY BETWEEN 0 AND 100),
          cardZoom REAL NOT NULL CHECK(cardZoom BETWEEN 1 AND ${MAX_PHOTO_ZOOM}),
          bannerFocusX REAL NOT NULL CHECK(bannerFocusX BETWEEN 0 AND 100), bannerFocusY REAL NOT NULL CHECK(bannerFocusY BETWEEN 0 AND 100),
          bannerZoom REAL NOT NULL CHECK(bannerZoom BETWEEN 1 AND ${MAX_PHOTO_ZOOM})
        ) STRICT;
        PRAGMA user_version = 34;
      `);
    }
    if (version < 35) {
      // Each trip's tagline (TRA-134): the line its page shows above its name, saved as typed. Every saved trip starts
      // without one, so its page keeps the default heading. A replay keeps saved taglines.
      if (!hasColumn("trips", "tagline")) db.exec("ALTER TABLE trips ADD COLUMN tagline TEXT NOT NULL DEFAULT '';");
      db.exec("PRAGMA user_version = 35;");
    }
    if (version < 36) {
      // Each destination's monthly climate averages (TRA-135), apart from its seasonal typical weather: at most one record
      // per destination, every month's averages with their source and reference years. Every saved destination starts
      // without one, and its typical weather is unchanged. A replay keeps saved records.
      db.exec(`
        CREATE TABLE IF NOT EXISTS destination_climate (
          destinationId TEXT PRIMARY KEY REFERENCES destinations(id) ON DELETE CASCADE,
          climateJson TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version = 36;
      `);
    }
    if (version < 37) {
      // What each hotel, activity and restaurant idea is (TRA-138), below its name on its cards, saved as typed. Every
      // saved idea starts without one, so its cards look as they did. A replay keeps saved descriptions.
      if (!hasColumn("candidates", "description")) db.exec("ALTER TABLE candidates ADD COLUMN description TEXT NOT NULL DEFAULT '';");
      db.exec("PRAGMA user_version = 37;");
    }
    if (version < 38) {
      // Each hotel's, activity's, restaurant's and church's coordinates (TRA-150), which place it on its destination's map
      // without a lookup: its latitude and longitude in range, whether they are exact or approximate, and whether they wait
      // to be reviewed since its address changed after they were saved. A place has all of them or none. Every saved place
      // starts without, so every map looks as it did. A replay keeps saved coordinates.
      for (const table of ["candidates", "churches"] as const) {
        if (!hasColumn(table, "latitude")) db.exec(`ALTER TABLE ${table} ADD COLUMN latitude REAL CHECK(latitude BETWEEN -90 AND 90);`);
        if (!hasColumn(table, "longitude")) db.exec(`ALTER TABLE ${table} ADD COLUMN longitude REAL CHECK(longitude BETWEEN -180 AND 180);`);
        if (!hasColumn(table, "coordinatesAccuracy")) db.exec(`ALTER TABLE ${table} ADD COLUMN coordinatesAccuracy TEXT CHECK((latitude IS NULL) = (longitude IS NULL) AND (latitude IS NULL) = (coordinatesAccuracy IS NULL) AND (coordinatesAccuracy IS NULL OR coordinatesAccuracy IN ('exact', 'approximate')));`);
        if (!hasColumn(table, "coordinatesReview")) db.exec(`ALTER TABLE ${table} ADD COLUMN coordinatesReview INTEGER NOT NULL DEFAULT 0 CHECK(coordinatesReview IN (0,1) AND (coordinatesReview = 0 OR latitude IS NOT NULL));`);
      }
      db.exec("PRAGMA user_version = 38;");
    }
    if (version < 39) {
      // Each layover's plan (TRA-45), at most one per layover in a connection's itinerary: both flights' scheduled times
      // in the airport's time zone, the traveler's estimates of airport time in minutes, and their activities. Every
      // connection starts without any, so no trip changes. Deleting a connection deletes its plans. A replay keeps saved plans.
      const minutes = (column: string, nullable = false) => `${column} INTEGER${nullable ? "" : " NOT NULL"} CHECK(${column} BETWEEN 0 AND ${MAX_LAYOVER_MINUTES})`;
      db.exec(`
        CREATE TABLE IF NOT EXISTS layover_plans (
          legId TEXT NOT NULL REFERENCES legs(id) ON DELETE CASCADE,
          layoverId TEXT NOT NULL,
          timeZone TEXT NOT NULL, arrival TEXT NOT NULL, departure TEXT NOT NULL,
          ${["immigrationMinutes", "customsMinutes", "securityMinutes", "transferMinutes", "boardingMinutes"].map((column) => minutes(column)).join(", ")},
          ${minutes("returnMinutes", true)},
          activitiesJson TEXT NOT NULL,
          PRIMARY KEY (legId, layoverId)
        ) STRICT;
        PRAGMA user_version = 39;
      `);
    }
    if (version < 40) {
      // Each photo's large version (TRA-154), for frames wider than the photo on high-resolution screens: the whole photo
      // as WebP, scaled down only as far as fitting 2560 × 1920, with its width and the photo's in pixels, all three or
      // none. Destination, idea and church photos, trip headline images and the photos ChatGPT and Claude propose are saved
      // with theirs from now on, when an upload is larger than the photo. Travel keeps no original upload, so every saved
      // photo and image starts without one and shows as it did. A replay keeps saved large versions.
      for (const table of ["destination_images", "candidate_images", "church_images", "trip_images", "ai_proposal_photos"] as const) {
        if (!hasColumn(table, "large")) db.exec(`ALTER TABLE ${table} ADD COLUMN large BLOB;`);
        if (!hasColumn(table, "photoWidth")) db.exec(`ALTER TABLE ${table} ADD COLUMN photoWidth INTEGER;`);
        if (!hasColumn(table, "largeWidth")) db.exec(`ALTER TABLE ${table} ADD COLUMN largeWidth INTEGER CHECK((large IS NULL) = (photoWidth IS NULL) AND (large IS NULL) = (largeWidth IS NULL) AND (largeWidth IS NULL OR (photoWidth > 0 AND largeWidth > photoWidth)));`);
      }
      db.exec("PRAGMA user_version = 40;");
    }
    if (version < 41) {
      // Each connection's airline and flight number (TRA-147), saved as typed and shown while its transportation names an
      // airplane. Every saved connection starts without them, so no trip looks different. A replay keeps saved ones.
      if (!hasColumn("legs", "airline")) db.exec("ALTER TABLE legs ADD COLUMN airline TEXT NOT NULL DEFAULT '';");
      if (!hasColumn("legs", "flightNumber")) db.exec("ALTER TABLE legs ADD COLUMN flightNumber TEXT NOT NULL DEFAULT '';");
      db.exec("PRAGMA user_version = 41;");
    }
    if (version < 42) {
      // Each trip's focus (TRA-168): what it is mostly about, saved as typed and shown after Focus: on its card on All
      // trips. Every saved trip starts without one, so no card looks different. A replay keeps each saved focus.
      if (!hasColumn("trips", "focus")) db.exec("ALTER TABLE trips ADD COLUMN focus TEXT NOT NULL DEFAULT '';");
      db.exec("PRAGMA user_version = 42;");
    }
    if (version < 43) {
      // Each activity's estimated time (TRA-170): about how long it takes, in whole minutes from 1. Only activities have
      // one. Every saved activity starts without one, so nothing looks different. A replay keeps each saved estimate.
      if (!hasColumn("candidates", "estimatedMinutes")) db.exec("ALTER TABLE candidates ADD COLUMN estimatedMinutes INTEGER CHECK(estimatedMinutes IS NULL OR (estimatedMinutes >= 1 AND category = 'activities'));");
      db.exec("PRAGMA user_version = 43;");
    }
    if (version < 44) {
      // Each destination's U.S. travel advisory level (TRA-171): the State Department's level from 1 to 4 that someone
      // chose, in its health and safety record, or null while none is chosen. Every saved record starts with none, and
      // its research, the advisory level typed in it included, is unchanged. A replay keeps each saved level.
      db.exec(`
        UPDATE destination_health_safety SET healthSafetyJson = json_set(healthSafetyJson, '$.usAdvisoryLevel', NULL)
          WHERE json_type(healthSafetyJson, '$.usAdvisoryLevel') IS NULL;
        PRAGMA user_version = 44;
      `);
    }
    if (version < 45) {
      // Each destination's doctors and clinics for non-emergency care (TRA-172), in its health and safety record apart from
      // its emergency contacts. Every saved record starts with none, and its research, its emergency contacts, U.S. travel
      // advisory level, sources and last checked date included, is unchanged. A replay keeps each saved provider.
      db.exec(`
        UPDATE destination_health_safety SET healthSafetyJson = json_set(healthSafetyJson, '$.medicalProviders', json('[]'))
          WHERE json_type(healthSafetyJson, '$.medicalProviders') IS NULL;
        PRAGMA user_version = 45;
      `);
    }
    if (version < 46) {
      // Each trip's entry and visa fees (TRA-159): one optional estimate for the whole party and the whole trip, such as
      // visa applications, electronic travel authorizations and entry fees. Every saved trip starts without one, so no
      // trip's estimate changes. A replay keeps saved amounts.
      if (!hasColumn("trips", "entryVisaFeesCents")) db.exec(`ALTER TABLE trips ADD COLUMN entryVisaFeesCents INTEGER CHECK(entryVisaFeesCents BETWEEN 0 AND ${MAX_AMOUNT_CENTS});`);
      db.exec("PRAGMA user_version = 46;");
    }
    if (version < 47) {
      // Each destination's local emergency number (TRA-173), in its health and safety record apart from its emergency
      // contacts: the number with its source and the date it was verified, or null while none is verified. Every saved
      // record starts with none, since an emergency contact's number was never verified, and its research, emergency
      // contacts included, is unchanged. A replay keeps each saved number.
      db.exec(`
        UPDATE destination_health_safety SET healthSafetyJson = json_set(healthSafetyJson, '$.emergencyNumber', NULL)
          WHERE json_type(healthSafetyJson, '$.emergencyNumber') IS NULL;
        PRAGMA user_version = 47;
      `);
    }
    if (version < 48) {
      // Each trip's packing list (TRA-18), one for everyone who can open the trip: its items, each in a category, with how
      // many to pack for the whole party and whether it is packed. Every trip starts without any, so no trip changes.
      // Deleting a trip deletes its list. A replay keeps saved items.
      db.exec(`
        CREATE TABLE IF NOT EXISTS packing_items (
          id TEXT PRIMARY KEY, tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
          category TEXT NOT NULL CHECK(category IN ('clothing', 'toiletries', 'electronics', 'documents', 'health-safety', 'activity-gear', 'other')),
          name TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 9999),
          packed INTEGER NOT NULL DEFAULT 0 CHECK(packed IN (0,1))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS packing_items_trip ON packing_items(tripId);
        PRAGMA user_version = 48;
      `);
    }
    if (version < 49) {
      // What each account likes (TRA-31): trips, destinations, ideas and churches, each at most once. A like refers to its
      // item and its account, so deleting the item deletes its likes, and nothing else refers to a like. Nothing starts
      // liked, so nothing looks different. A replay keeps saved likes.
      db.exec(`
        CREATE TABLE IF NOT EXISTS trip_likes (
          tripId TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          PRIMARY KEY (tripId, accountId)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS destination_likes (
          destinationId TEXT NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          PRIMARY KEY (destinationId, accountId)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS candidate_likes (
          candidateId TEXT NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          PRIMARY KEY (candidateId, accountId)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS church_likes (
          churchId TEXT NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
          accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          PRIMARY KEY (churchId, accountId)
        ) STRICT;
        PRAGMA user_version = 49;
      `);
    }
    if (version < 50) {
      // Each trip's Best time to go (TRA-178): the calendar months recommended for taking the whole trip, as a JSON list of
      // their names in calendar order, why they are recommended, and the times to avoid. Every saved trip starts without
      // any, so no trip looks different and none shows under a month filter on All trips. A replay keeps saved ones.
      if (!hasColumn("trips", "bestTimeMonthsJson")) db.exec("ALTER TABLE trips ADD COLUMN bestTimeMonthsJson TEXT NOT NULL DEFAULT '[]';");
      if (!hasColumn("trips", "bestTimeReasons")) db.exec("ALTER TABLE trips ADD COLUMN bestTimeReasons TEXT NOT NULL DEFAULT '';");
      if (!hasColumn("trips", "bestTimeAvoid")) db.exec("ALTER TABLE trips ADD COLUMN bestTimeAvoid TEXT NOT NULL DEFAULT '';");
      db.exec("PRAGMA user_version = 50;");
    }
    if (version < 51) {
      // Every hotel, activity and restaurant can be Must do (TRA-181). Schema 16's check on the column refused it for
      // hotels, and SQLite can't change a column's check, so the upgrade puts a column checking only for 0 or 1 in its
      // place, at the end of the table, with every saved value: no idea's Must do changes, so every hotel starts unmarked.
      // Ideas' other values, their order, photos, links and likes, and the table's indexes and references are unchanged.
      // A replay swaps the column again, keeping every saved value.
      db.exec(`
        ALTER TABLE candidates RENAME COLUMN mustDo TO previousMustDo;
        ALTER TABLE candidates ADD COLUMN mustDo INTEGER NOT NULL DEFAULT 0 CHECK(mustDo IN (0,1));
        UPDATE candidates SET mustDo = previousMustDo;
        ALTER TABLE candidates DROP COLUMN previousMustDo;
        PRAGMA user_version = 51;
      `);
    }
    if (version < 52) {
      // Each travel connection's nights spent traveling (TRA-185), such as an overnight flight's one, which move its trip's
      // later days and dates without counting as any stay's nights or adding any cost. Every saved connection starts with
      // none, so no trip's dates, end date, calendar days or budget change. A replay keeps saved nights.
      if (!hasColumn("legs", "travelNights")) db.exec("ALTER TABLE legs ADD COLUMN travelNights INTEGER NOT NULL DEFAULT 0 CHECK(travelNights BETWEEN 0 AND 3652058);");
      db.exec("PRAGMA user_version = 52;");
    }
    if (version < 53) {
      // Each travel connection's estimated miles required (TRA-186): a flight's airline miles for the whole party, apart
      // from its price, which stays its cash price, and never counted in any budget. Every saved connection starts without
      // them, NULL, so no trip looks different and no estimate changes. A replay keeps saved miles.
      if (!hasColumn("legs", "milesRequired")) db.exec(`ALTER TABLE legs ADD COLUMN milesRequired INTEGER CHECK(milesRequired BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER});`);
      db.exec("PRAGMA user_version = 53;");
    }
    if (version < SCHEMA_VERSION && db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("This upgrade would leave saved items without the trip or destination they belong to. Nothing was changed; review the database against a backup before upgrading.");
    }
    db.exec("COMMIT");
  } catch (error) {
    // A failure may come before the transaction begins, or after SQLite has rolled it back itself, as on a full
    // disk. The connection closes either way, so failed starts leave none open.
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } finally {
      db.close();
    }
    throw error;
  }
  db.exec("PRAGMA foreign_keys = ON;");
  /** The designated owner, authorized at startup: the only account that connects AI assistants and decides what they propose. */
  const designatedOwnerId = db.prepare("SELECT id FROM accounts WHERE email = ?").get(owner)!.id as string;

  /** A WHERE clause limiting `column` to the given IDs, with its argument, or nothing when every row is wanted. */
  function among(column: string, ids: readonly string[] | null): [string, string[]] {
    return ids === null ? ["", []] : [` WHERE ${column} IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]];
  }
  /**
   * Each of the given owners' photos in order, or every owner's, with `columns` and their widths (TRA-154): a destination's
   * have their focal points too (TRA-53).
   */
  function photosOf<Photo extends CandidateImage>(table: "destination_images" | "candidate_images" | "church_images", ownerColumn: string, ids: readonly string[] | null, columns = "id, version"): Map<string, Photo[]> {
    const [where, args] = among(ownerColumn, ids);
    const photos = new Map<string, Photo[]>();
    for (const { ownerId, photoWidth, largeWidth, ...photo } of db.prepare(`SELECT ${ownerColumn} AS ownerId, ${columns}, photoWidth, largeWidth FROM ${table}${where} ORDER BY ${ownerColumn}, position, id`).all(...args)) {
      photos.set(ownerId as string, [...(photos.get(ownerId as string) ?? []), { ...photo, widths: widthsOf({ photoWidth, largeWidth }) } as unknown as Photo]);
    }
    return photos;
  }
  /** Each of the given trips' tags in alphabetical order, or every trip's. A trip without tags has no entry. */
  function tagsOf(tripIds: readonly string[] | null): Map<string, string[]> {
    const [where, args] = among("tripId", tripIds);
    const tags = new Map<string, string[]>();
    for (const row of db.prepare(`SELECT tripId, name FROM trip_tags${where} ORDER BY tagKey`).all(...args)) {
      tags.set(row.tripId as string, [...(tags.get(row.tripId as string) ?? []), row.name as string]);
    }
    return tags;
  }
  /**
   * Each of the given trips' headline images (TRA-133), or every trip's, without their bytes, with their widths (TRA-154).
   * A trip without one has no entry.
   */
  function imagesOf(tripIds: readonly string[] | null): Map<string, TripImage> {
    const [where, args] = among("tripId", tripIds);
    return new Map(db.prepare(`SELECT tripId, version, cardFocusX, cardFocusY, cardZoom, bannerFocusX, bannerFocusY, bannerZoom, photoWidth, largeWidth FROM trip_images${where}`).all(...args).map((row) => [row.tripId as string, {
      version: row.version as string,
      card: { focusX: row.cardFocusX as number, focusY: row.cardFocusY as number, zoom: row.cardZoom as number },
      banner: { focusX: row.bannerFocusX as number, focusY: row.bannerFocusY as number, zoom: row.bannerZoom as number },
      widths: widthsOf(row),
    }]));
  }
  /**
   * One spelling of each tag on the given trips, or on every trip, in alphabetical order. A tag spelled differently on
   * two trips is listed once, with the spelling a new tag of the same name reuses.
   */
  function tagNames(tripIds: readonly string[] | null): string[] {
    const [where, args] = among("tripId", tripIds);
    return db.prepare(`SELECT min(name) AS name FROM trip_tags${where} GROUP BY tagKey ORDER BY tagKey`).all(...args).map((row) => row.name as string);
  }
  function readTrips(ids: readonly string[] | null): Trip[] {
    const [where, args] = among("id", ids);
    const tags = tagsOf(ids);
    const images = imagesOf(ids);
    return db.prepare(`SELECT ${TRIP_COLUMNS} FROM trips${where} ORDER BY createdAt DESC, id`).all(...args).map((row) => {
      const trip = tripFromRow(row as unknown as TripRow);
      return { ...trip, tags: tags.get(trip.id) ?? [], image: images.get(trip.id) ?? null, endDate: sequenceDates(trip.startDate, orderedStops(trip.id), routeLegsOf(trip.id)).endDate };
    });
  }
  /** Stops matching a WHERE clause, as plain objects a page can hand to the browser. */
  function stopRows(where: string, ...args: string[]): TripStop[] {
    return db.prepare(`SELECT * FROM trip_stops${where} ORDER BY tripId, position, id`).all(...args).map((row) => ({ ...row }) as unknown as TripStop);
  }
  function readStops(tripIds: readonly string[] | null): TripStop[] {
    const [where, args] = among("tripId", tripIds);
    return stopRows(where, ...args);
  }
  function readLegs(tripIds: readonly string[] | null): TravelLeg[] {
    const [where, args] = among("legs.tripId", tripIds);
    const plans = layoverPlansOf(tripIds);
    return db.prepare(`SELECT legs.* FROM legs LEFT JOIN trip_stops ON trip_stops.id = legs.fromId${where} ORDER BY legs.tripId, coalesce(trip_stops.position, -1)`).all(...args).map((row) => {
      const { itineraryJson, linksJson, ...leg } = row as unknown as StoredLeg;
      const links = storedLinks({ ...leg, linksJson });
      return { ...leg, url: links[0]?.url ?? "", itinerary: JSON.parse(itineraryJson) as ItineraryStop[], links, layoverPlans: plans.get(leg.id) ?? [] };
    });
  }
  /** The layover plans of the given trips' connections, or of every connection, by connection (TRA-45). A connection without any has no entry. */
  function layoverPlansOf(tripIds: readonly string[] | null): Map<string, SavedLayoverPlan[]> {
    const [where, args] = among("legs.tripId", tripIds);
    const plans = new Map<string, SavedLayoverPlan[]>();
    const rows = db.prepare(`SELECT layover_plans.* FROM layover_plans JOIN legs ON legs.id = layover_plans.legId${where} ORDER BY layover_plans.legId, layover_plans.layoverId`).all(...args);
    for (const { legId, activitiesJson, ...plan } of rows as unknown as StoredLayoverPlan[]) {
      plans.set(legId, [...(plans.get(legId) ?? []), { ...plan, activities: JSON.parse(activitiesJson) as LayoverActivity[] }]);
    }
    return plans;
  }
  /** At home items, without whether each is done: Travel keeps that column as saved but no longer shows or changes it (TRA-146). */
  function readHomeItems(tripIds: readonly string[] | null): HomeItem[] {
    const [where, args] = among("tripId", tripIds);
    return db.prepare(`SELECT id, tripId, name, notes, priceCents, createdAt FROM home_items${where} ORDER BY createdAt, id`).all(...args).map((row) => ({ ...row }) as unknown as HomeItem);
  }
  /** Each of the given trips' packing items (TRA-18), or every trip's, in alphabetical order, as their list shows them in each category. */
  function readPackingItems(tripIds: readonly string[] | null): PackingItem[] {
    const [where, args] = among("tripId", tripIds);
    return db.prepare(`SELECT id, tripId, category, name, quantity, packed FROM packing_items${where} ORDER BY tripId, name COLLATE NOCASE, id`).all(...args)
      .map((row) => ({ ...row, packed: row.packed === 1 }) as unknown as PackingItem);
  }
  function readDestinations(ids: readonly string[] | null): Destination[] {
    const [where, args] = among("destinations.id", ids);
    // Entry requirements, health and safety research and monthly climate averages each have at most one record per destination.
    const [researchWhere, researchArgs] = among("destinationId", ids);
    const requirements = new Map(db.prepare("SELECT destinationId, requirementsJson FROM destination_entry_requirements" + researchWhere).all(...researchArgs)
      .map((row) => [row.destinationId as string, JSON.parse(row.requirementsJson as string) as EntryRequirements]));
    const healthSafety = new Map(db.prepare("SELECT destinationId, healthSafetyJson FROM destination_health_safety" + researchWhere).all(...researchArgs)
      .map((row) => [row.destinationId as string, JSON.parse(row.healthSafetyJson as string) as HealthSafety]));
    const climates = new Map(db.prepare("SELECT destinationId, climateJson FROM destination_climate" + researchWhere).all(...researchArgs)
      .map((row) => [row.destinationId as string, climateFromJson(row.climateJson as string)]));
    const photos = photosOf<DestinationImage>("destination_images", "destinationId", ids, "id, version, focusX, focusY");
    return db.prepare(`SELECT ${DESTINATION_COLUMNS}, destination_images.version AS imageVersion, destination_images.id AS mainImageId FROM destinations
      LEFT JOIN destination_images ON destination_images.destinationId = destinations.id AND destination_images.isMain = 1${where} ORDER BY destinations.city COLLATE NOCASE, destinations.id`).all(...args).map((row) => {
      const destination = row as unknown as Omit<Destination, "churchEnabled" | "cityFromSuggestion" | "images" | "entryRequirements" | "healthSafety" | "climate"> & { churchEnabled: number; cityFromSuggestion: number };
      return { ...destination, entryRequirements: requirements.get(destination.id) ?? null, healthSafety: healthSafety.get(destination.id) ?? null, climate: climates.get(destination.id) ?? null, churchEnabled: destination.churchEnabled === 1, cityFromSuggestion: destination.cityFromSuggestion === 1, images: photos.get(destination.id) ?? [] };
    });
  }
  function readCandidates(destinationIds: readonly string[] | null): Candidate[] {
    const [where, args] = among("candidates.destinationId", destinationIds);
    const rows = db.prepare(`SELECT candidates.*, candidate_images.id AS mainImageId FROM candidates LEFT JOIN candidate_images ON candidate_images.candidateId = candidates.id AND candidate_images.isMain = 1${where}
      ORDER BY candidates.destinationId, candidates.category, candidates.position, candidates.id`).all(...args) as unknown as StoredCandidate[];
    const photos = photosOf("candidate_images", "candidateId", destinationIds === null ? null : rows.map((candidate) => candidate.id));
    return rows.map(({ linksJson, restaurantTypesJson, latitude, longitude, coordinatesAccuracy, coordinatesReview, ...candidate }) => {
      const links = storedLinks({ ...candidate, linksJson });
      return { ...candidate, url: links[0]?.url ?? "", included: candidate.included === 1, mustDo: candidate.mustDo === 1, restaurantTypes: JSON.parse(restaurantTypesJson) as RestaurantType[], links, images: photos.get(candidate.id) ?? [],
        coordinates: coordinatesOf({ latitude, longitude, coordinatesAccuracy, coordinatesReview }) };
    });
  }
  function readChurches(destinationIds: readonly string[] | null): Church[] {
    const [where, args] = among("churches.destinationId", destinationIds);
    const rows = db.prepare(`SELECT churches.*, church_images.id AS mainImageId FROM churches LEFT JOIN church_images ON church_images.churchId = churches.id AND church_images.isMain = 1${where}
      ORDER BY churches.name COLLATE NOCASE, churches.id`).all(...args) as unknown as (StoredChurch & { mainImageId: string | null })[];
    const photos = photosOf("church_images", "churchId", destinationIds === null ? null : rows.map((church) => church.id));
    return rows.map(({ massTimesJson, latitude, longitude, coordinatesAccuracy, coordinatesReview, ...church }) => ({ ...church, massTimes: JSON.parse(massTimesJson) as MassTime[], images: photos.get(church.id) ?? [],
      coordinates: coordinatesOf({ latitude, longitude, coordinatesAccuracy, coordinatesReview }) }));
  }
  /**
   * The likes of the given trips, destinations, ideas and churches (TRA-31): how many accounts like each, and whether the
   * account is one of them. Every account that can open an item sees the same count. A kind left out has no likes read.
   */
  function likesOf(accountId: string, ids: Partial<Record<LikeKind, readonly string[]>>): Likes {
    const read = (kind: LikeKind): Record<string, Like> => {
      const { table, column } = LIKES[kind];
      const [where, args] = among(column, ids[kind] ?? []);
      return Object.fromEntries(db.prepare(`SELECT ${column} AS id, count(*) AS count, max(accountId = ?) AS liked FROM ${table}${where} GROUP BY ${column}`).all(accountId, ...args)
        .map((row) => [row.id as string, { count: Number(row.count), liked: row.liked === 1 }]));
    };
    return { trip: read("trip"), destination: read("destination"), candidate: read("candidate"), church: read("church") };
  }
  /**
   * Everything saved but likes, for checks and tests. What the app shows or changes always takes the signed-in account,
   * as reading likes does, since they say whether the account likes each item (TRA-31).
   */
  function getSnapshot(): Snapshot {
    return { trips: readTrips(null), stops: readStops(null), destinations: readDestinations(null), legs: readLegs(null), candidates: readCandidates(null), churches: readChurches(null), homeItems: readHomeItems(null), packingItems: readPackingItems(null), tags: tagNames(null), likes: NO_LIKES };
  }
  /**
   * The trips the account owns or was shared, with their tags and budgets, what the account may do with each, and every
   * tag on them to filter by. Trips are in the account's own order (TRA-16): those it arranged, then any created or
   * shared with it since, in the order it got them.
   */
  function getHomeOverview(accountId: string) {
    const visible = [accountId, accountId];
    const rawTrips = db.prepare(`SELECT ${TRIP_COLUMNS} FROM trips
      LEFT JOIN trip_order ON trip_order.accountId = ? AND trip_order.tripId = trips.id
      LEFT JOIN trip_shares ON trip_shares.accountId = ? AND trip_shares.tripId = trips.id
      WHERE trips.id IN (${VISIBLE_TRIPS}) ORDER BY trip_order.position IS NULL, trip_order.position, coalesce(trip_shares.sharedAt, trips.createdAt), trips.id`)
      .all(accountId, accountId, ...visible).map((row) => tripFromRow(row as unknown as TripRow));
    const stops = db.prepare(`SELECT id, tripId, destinationId, position, nights FROM trip_stops WHERE tripId IN (${VISIBLE_TRIPS}) ORDER BY tripId, position, id`).all(...visible) as unknown as TripStop[];
    const visited = `SELECT destinationId FROM trip_stops WHERE tripId IN (${VISIBLE_TRIPS})`;
    const destinations = db.prepare(`SELECT id,city,cityFromSuggestion,miscDailyMinor,miscCurrency,hotelNightlyMinor,hotelCurrency,activitiesBudgetMode,activitiesGeneralMinor,activitiesCurrency,
      foodBudgetMode,foodDailyMinor,foodCurrency,shoppingMinor,shoppingCurrency FROM destinations WHERE id IN (${visited})`).all(...visible)
      .map((row) => ({ ...row, cityFromSuggestion: row.cityFromSuggestion === 1 })) as unknown as Destination[];
    const tripIds = rawTrips.map((trip) => trip.id);
    const tags = tagsOf(tripIds);
    const images = imagesOf(tripIds);
    // Each trip's end follows its connections' nights spent traveling too (TRA-185).
    const legs = db.prepare(`SELECT tripId,fromId,toId,priceCents,miscCents,travelNights FROM legs WHERE tripId IN (${VISIBLE_TRIPS})`).all(...visible) as unknown as TravelLeg[];
    const trips = rawTrips.map((trip) => ({ ...trip, tags: tags.get(trip.id) ?? [], image: images.get(trip.id) ?? null, endDate: sequenceDates(trip.startDate, stops.filter((stop) => stop.tripId === trip.id), legs.filter((leg) => leg.tripId === trip.id)).endDate }));
    const input: Snapshot = {
      trips, stops, destinations, legs,
      candidates: db.prepare(`SELECT destinationId,category,priceCents,included FROM candidates WHERE destinationId IN (${visited})`).all(...visible).map((row) => ({ ...row, included: row.included === 1 })) as unknown as Candidate[],
      homeItems: db.prepare(`SELECT tripId,priceCents FROM home_items WHERE tripId IN (${VISIBLE_TRIPS})`).all(...visible) as unknown as HomeItem[],
      packingItems: [], churches: [], tags: [], likes: NO_LIKES,
    };
    const budgets = Object.fromEntries(trips.map((trip) => [trip.id, calculateBudget(input, trip.id)]));
    return {
      data: {
        trips,
        stops: stops.map(({ id, tripId, destinationId, position }) => ({ id, tripId, destinationId, position })) as TripStop[],
        destinations: destinations.map(({ id, city, cityFromSuggestion }) => ({ id, city, cityFromSuggestion })) as Destination[],
        legs: [], candidates: [], homeItems: [], packingItems: [], churches: [],
        tags: tagNames(tripIds),
        // Each trip's card has its Like (TRA-31).
        likes: likesOf(accountId, { trip: tripIds }),
      } as Snapshot,
      budgets,
      access: Object.fromEntries(trips.map((trip) => [trip.id, tripAccess(accountId, trip.id)!])) as Record<string, TripAccess>,
    };
  }
  /**
   * One trip's page, or with `stopId` one of its destinations' idea pages, what the account may do there, and the saved
   * destinations its Add destination offers. Undefined when the account can't open the trip.
   */
  function getTripSnapshot(accountId: string, tripId: string, stopId?: string): { data: Snapshot; access: TripAccess; library: LibraryDestination[] } | undefined {
    const access = tripAccess(accountId, tripId);
    if (!access) return undefined;
    const stops = readStops([tripId]);
    // An idea page needs only its own stop's destination; the trip page needs every destination it visits.
    const destinationIds = [...new Set(stops.filter((stop) => stopId === undefined || stop.id === stopId).map((stop) => stop.destinationId))];
    // The trip can reuse any tag on a trip the account can open, and no other.
    const visibleTripIds = db.prepare(VISIBLE_TRIPS).all(accountId, accountId).map((row) => row.id as string);
    const candidates = readCandidates(destinationIds);
    const churches = readChurches(destinationIds);
    // The trip, its destinations, their ideas and their churches each have their Like (TRA-31).
    const likes = likesOf(accountId, { trip: [tripId], destination: destinationIds, candidate: candidates.map((item) => item.id), church: churches.map((item) => item.id) });
    return {
      data: { trips: readTrips([tripId]), stops, destinations: readDestinations(destinationIds), legs: readLegs([tripId]), candidates, churches, homeItems: readHomeItems([tripId]), packingItems: readPackingItems([tripId]), tags: tagNames(visibleTripIds), likes },
      access,
      library: tripLibrary(accountId, tripId),
    };
  }
  /**
   * The saved destinations a trip's Add destination offers (TRA-142): its owner's, since a trip visits only those, that
   * the account can open, in alphabetical order.
   */
  function tripLibrary(accountId: string, tripId: string): LibraryDestination[] {
    return db.prepare(`SELECT id, city, cityFromSuggestion FROM destinations WHERE ownerId = (SELECT ownerId FROM trips WHERE id = ?) AND id IN (${VISIBLE_DESTINATIONS})
      ORDER BY city COLLATE NOCASE, id`).all(tripId, accountId, accountId, accountId)
      .map((row) => ({ id: row.id as string, city: row.city as string, cityFromSuggestion: row.cityFromSuggestion === 1 }));
  }
  /** Every destination the account owns or that a trip it can open visits, and the trips it can open that visit them. */
  function getDestinationsOverview(accountId: string): { data: Snapshot; access: Record<string, DestinationAccess> } {
    const destinationIds = db.prepare(VISIBLE_DESTINATIONS).all(accountId, accountId, accountId).map((row) => row.id as string);
    const stops = stopRows(` WHERE tripId IN (${VISIBLE_TRIPS})`, accountId, accountId);
    return {
      // Each destination's card has its Like (TRA-31).
      data: { trips: readTrips([...new Set(stops.map((stop) => stop.tripId))]), stops, destinations: readDestinations(destinationIds), legs: [], candidates: readCandidates(destinationIds), churches: [], homeItems: [], packingItems: [], tags: [], likes: likesOf(accountId, { destination: destinationIds }) },
      access: Object.fromEntries(destinationIds.map((id) => [id, destinationAccess(accountId, id)!])),
    };
  }
  /**
   * One destination's page and its idea pages, with only the trips the account can open that visit it, and what the
   * account may do there. Undefined when the account can't open the destination.
   */
  function getDestinationSnapshot(accountId: string, destinationId: string): { data: Snapshot; access: DestinationAccess } | undefined {
    const access = destinationAccess(accountId, destinationId);
    if (!access) return undefined;
    const stops = stopRows(` WHERE destinationId = ? AND tripId IN (${VISIBLE_TRIPS})`, destinationId, accountId, accountId);
    const candidates = readCandidates([destinationId]);
    const churches = readChurches([destinationId]);
    // The destination, its ideas and its churches each have their Like (TRA-31).
    const likes = likesOf(accountId, { destination: [destinationId], candidate: candidates.map((item) => item.id), church: churches.map((item) => item.id) });
    return {
      data: { trips: readTrips([...new Set(stops.map((stop) => stop.tripId))]), stops, destinations: readDestinations([destinationId]), legs: [], candidates, churches, homeItems: [], packingItems: [], tags: [], likes },
      access,
    };
  }
  /**
   * Every trip and destination the account can open, in alphabetical order, with its owner and who else can open it, as
   * the account may see (TRA-162): everyone for its own, and only itself for anyone else's, since only an owner sees who
   * else has access. A destination is open to its owner and to everyone a trip visiting it is shared with, and trips
   * visit only their owner's destinations, so its owner sees every trip that opens it to someone.
   */
  function getAccessOverview(accountId: string): AccessOverview {
    const self = member(db.prepare("SELECT email, name FROM accounts WHERE id = ?").get(accountId)!);
    const tripShares = membersBy(db.prepare(`SELECT trip_shares.tripId AS id, accounts.email, accounts.name FROM trip_shares
      JOIN trips ON trips.id = trip_shares.tripId JOIN accounts ON accounts.id = trip_shares.accountId WHERE trips.ownerId = ? ORDER BY accounts.email`).all(accountId));
    const destinationShares = membersBy(db.prepare(`SELECT DISTINCT trip_stops.destinationId AS id, accounts.email, accounts.name FROM trip_stops
      JOIN destinations ON destinations.id = trip_stops.destinationId JOIN trip_shares ON trip_shares.tripId = trip_stops.tripId JOIN accounts ON accounts.id = trip_shares.accountId
      WHERE destinations.ownerId = ? ORDER BY accounts.email`).all(accountId));
    const entry = (row: Record<string, unknown>, shares: Map<string, TripMember[]>): AccessEntry => row.ownerId === accountId
      ? { id: row.id as string, role: "owner", owner: self, sharedWith: shares.get(row.id as string) ?? [] }
      : { id: row.id as string, role: "editor", owner: member({ email: row.ownerEmail, name: row.ownerName }), sharedWith: [self] };
    return {
      trips: db.prepare(`SELECT trips.id, trips.name, trips.ownerId, accounts.email AS ownerEmail, accounts.name AS ownerName FROM trips JOIN accounts ON accounts.id = trips.ownerId
        WHERE trips.id IN (${VISIBLE_TRIPS}) ORDER BY trips.name COLLATE NOCASE, trips.id`).all(accountId, accountId)
        .map((row) => ({ ...entry(row, tripShares), name: row.name as string })),
      destinations: db.prepare(`SELECT destinations.id, destinations.city, destinations.cityFromSuggestion, destinations.ownerId, accounts.email AS ownerEmail, accounts.name AS ownerName FROM destinations
        JOIN accounts ON accounts.id = destinations.ownerId WHERE destinations.id IN (${VISIBLE_DESTINATIONS}) ORDER BY destinations.city COLLATE NOCASE, destinations.id`).all(accountId, accountId, accountId)
        .map((row) => ({ ...entry(row, destinationShares), city: row.city as string, cityFromSuggestion: row.cityFromSuggestion === 1 })),
    };
  }
  /** The people in rows of an ID, an email and a name, by ID, in the rows' order. An ID without rows has no entry. */
  function membersBy(rows: Record<string, unknown>[]): Map<string, TripMember[]> {
    const members = new Map<string, TripMember[]>();
    for (const row of rows) members.set(row.id as string, [...(members.get(row.id as string) ?? []), member(row)]);
    return members;
  }
  function getTripName(accountId: string, id: string): string | undefined {
    if (!tripRole(accountId, id)) return undefined;
    return db.prepare("SELECT name FROM trips WHERE id = ?").get(id)?.name as string | undefined;
  }
  /** A destination's city as its pages show it, from its saved row. */
  function shownCity(row: Record<string, unknown> | undefined): string | undefined {
    return row && formatSavedDestinationLabel({ city: row.city as string, cityFromSuggestion: row.cityFromSuggestion === 1 });
  }
  /** The city of one of a trip's stops, as its pages show it. */
  function getStopName(accountId: string, tripId: string, stopId: string): string | undefined {
    if (!tripRole(accountId, tripId)) return undefined;
    return shownCity(db.prepare("SELECT destinations.city, destinations.cityFromSuggestion FROM trip_stops JOIN destinations ON destinations.id = trip_stops.destinationId WHERE trip_stops.tripId = ? AND trip_stops.id = ?").get(tripId, stopId));
  }
  /** A destination's city, as its pages show it. */
  function getDestinationName(accountId: string, destinationId: string): string | undefined {
    if (!destinationRole(accountId, destinationId)) return undefined;
    return shownCity(db.prepare("SELECT city, cityFromSuggestion FROM destinations WHERE id = ?").get(destinationId));
  }
  /** The trip a saved trip item belongs to. Undefined when the item doesn't exist. */
  function tripOf(table: keyof typeof TRIP_OF, id: string): string | undefined {
    return db.prepare(TRIP_OF[table]).get(id)?.tripId as string | undefined;
  }
  /** The destination a saved destination item belongs to. Undefined when the item doesn't exist. */
  function destinationOf(table: keyof typeof DESTINATION_OF, id: string): string | undefined {
    return db.prepare(DESTINATION_OF[table]).get(id)?.destinationId as string | undefined;
  }
  /** The account's role in a trip, or undefined when the trip doesn't exist or isn't the account's to open. */
  function tripRole(accountId: string, tripId: string | undefined): TripAccess["role"] | undefined {
    if (tripId === undefined) return undefined;
    const row = db.prepare("SELECT CASE WHEN ownerId = ? THEN 'owner' WHEN EXISTS (SELECT 1 FROM trip_shares WHERE tripId = trips.id AND accountId = ?) THEN 'editor' END AS role FROM trips WHERE id = ?")
      .get(accountId, accountId, tripId);
    return (row?.role ?? undefined) as TripAccess["role"] | undefined;
  }
  /**
   * The account's role in a destination: its owner, or an editor through a trip it can open that visits it. Undefined
   * when the destination doesn't exist or isn't the account's to open, which looks the same.
   */
  function destinationRole(accountId: string, destinationId: string | undefined): DestinationAccess["role"] | undefined {
    if (destinationId === undefined) return undefined;
    const row = db.prepare(`SELECT CASE WHEN ownerId = ? THEN 'owner' WHEN EXISTS (SELECT 1 FROM trip_stops WHERE destinationId = destinations.id AND tripId IN (${VISIBLE_TRIPS})) THEN 'editor' END AS role FROM destinations WHERE id = ?`)
      .get(accountId, accountId, accountId, destinationId);
    return (row?.role ?? undefined) as DestinationAccess["role"] | undefined;
  }
  function member(row: Record<string, unknown>): TripMember {
    return { email: row.email as string, name: row.name as string | null };
  }
  /** Who owns a trip, and who it is shared with. */
  function tripMembers(tripId: string): { owner: TripMember; sharedWith: TripMember[] } {
    const owner = member(db.prepare("SELECT accounts.email, accounts.name FROM trips JOIN accounts ON accounts.id = trips.ownerId WHERE trips.id = ?").get(tripId)!);
    const sharedWith = db.prepare("SELECT accounts.email, accounts.name FROM trip_shares JOIN accounts ON accounts.id = trip_shares.accountId WHERE trip_shares.tripId = ? ORDER BY accounts.email")
      .all(tripId).map(member);
    return { owner, sharedWith };
  }
  /** Who owns the trip, and, for its owner only, who it is shared with. */
  function tripAccess(accountId: string, tripId: string): TripAccess | undefined {
    const role = tripRole(accountId, tripId);
    if (!role) return undefined;
    const { owner, sharedWith } = tripMembers(tripId);
    return role === "editor" ? { role, owner } : { role, owner, sharedWith };
  }
  /** Whether the destination is the account's own, or whose it is when a trip shared with the account visits it. */
  function destinationAccess(accountId: string, destinationId: string): DestinationAccess | undefined {
    const role = destinationRole(accountId, destinationId);
    if (role !== "editor") return role && { role };
    return { role, owner: member(db.prepare("SELECT accounts.email, accounts.name FROM destinations JOIN accounts ON accounts.id = destinations.ownerId WHERE destinations.id = ?").get(destinationId)!) };
  }
  function checkHealth(): void { db.prepare("SELECT 1").get(); }

  /** A trip's headline image (TRA-133), served only to the accounts that can open the trip, as everything else in it is. */
  function getTripImage(accountId: string, tripId: string): StoredImage | undefined {
    if (!tripRole(accountId, tripId)) return undefined;
    const row = db.prepare("SELECT version, data FROM trip_images WHERE tripId = ?").get(tripId);
    return row ? { version: row.version as string, data: new Uint8Array(row.data as Uint8Array) } : undefined;
  }
  // Photos are served only from destinations the account can open, the same as everything else in them.
  function getDestinationImage(accountId: string, id: string): StoredImage | undefined {
    if (!destinationRole(accountId, id)) return undefined;
    const row = db.prepare("SELECT version, data FROM destination_images WHERE destinationId = ? AND isMain = 1").get(id);
    return row ? { version: row.version as string, data: new Uint8Array(row.data as Uint8Array) } : undefined;
  }
  function getDestinationPhoto(accountId: string, destinationId: string, imageId: string): StoredImage | undefined {
    if (!destinationRole(accountId, destinationId)) return undefined;
    const row = db.prepare("SELECT version, data FROM destination_images WHERE destinationId = ? AND id = ?").get(destinationId, imageId);
    return row ? { version: row.version as string, data: new Uint8Array(row.data as Uint8Array) } : undefined;
  }
  function getCandidatePhoto(accountId: string, candidateId: string, imageId: string): StoredImage | undefined {
    if (!destinationRole(accountId, destinationOf("candidates", candidateId))) return undefined;
    const row = db.prepare("SELECT version, data FROM candidate_images WHERE candidateId = ? AND id = ?").get(candidateId, imageId);
    return row ? { version: row.version as string, data: new Uint8Array(row.data as Uint8Array) } : undefined;
  }
  function getChurchPhoto(accountId: string, churchId: string, imageId: string): StoredImage | undefined {
    if (!destinationRole(accountId, destinationOf("churches", churchId))) return undefined;
    const row = db.prepare("SELECT version, data FROM church_images WHERE churchId = ? AND id = ?").get(churchId, imageId);
    return row ? { version: row.version as string, data: new Uint8Array(row.data as Uint8Array) } : undefined;
  }
  // Each photo's and headline image's large version (TRA-154) is served to exactly the accounts its photo is.
  function getTripLargeImage(accountId: string, tripId: string): StoredImage | undefined {
    if (!tripRole(accountId, tripId)) return undefined;
    return largeOf(db.prepare("SELECT version, large FROM trip_images WHERE tripId = ?").get(tripId));
  }
  function getDestinationLargePhoto(accountId: string, destinationId: string, imageId: string): StoredImage | undefined {
    if (!destinationRole(accountId, destinationId)) return undefined;
    return largeOf(db.prepare("SELECT version, large FROM destination_images WHERE destinationId = ? AND id = ?").get(destinationId, imageId));
  }
  function getCandidateLargePhoto(accountId: string, candidateId: string, imageId: string): StoredImage | undefined {
    if (!destinationRole(accountId, destinationOf("candidates", candidateId))) return undefined;
    return largeOf(db.prepare("SELECT version, large FROM candidate_images WHERE candidateId = ? AND id = ?").get(candidateId, imageId));
  }
  function getChurchLargePhoto(accountId: string, churchId: string, imageId: string): StoredImage | undefined {
    if (!destinationRole(accountId, destinationOf("churches", churchId))) return undefined;
    return largeOf(db.prepare("SELECT version, large FROM church_images WHERE churchId = ? AND id = ?").get(churchId, imageId));
  }
  /** A photo's large version with the photo's version, or undefined for no photo, or one without a large version. */
  function largeOf(row: Record<string, unknown> | undefined): StoredImage | undefined {
    return row && row.large !== null ? { version: row.version as string, data: new Uint8Array(row.large as Uint8Array) } : undefined;
  }
  // Each photo's thumbnail (TRA-89) is served to exactly the accounts its photo is.
  function getDestinationThumbnail(accountId: string, destinationId: string, imageId: string): StoredThumbnail | undefined {
    if (!destinationRole(accountId, destinationId)) return undefined;
    return thumbnailOf("destination_images", "destinationId", destinationId, imageId);
  }
  function getCandidateThumbnail(accountId: string, candidateId: string, imageId: string): StoredThumbnail | undefined {
    if (!destinationRole(accountId, destinationOf("candidates", candidateId))) return undefined;
    return thumbnailOf("candidate_images", "candidateId", candidateId, imageId);
  }
  function getChurchThumbnail(accountId: string, churchId: string, imageId: string): StoredThumbnail | undefined {
    if (!destinationRole(accountId, destinationOf("churches", churchId))) return undefined;
    return thumbnailOf("church_images", "churchId", churchId, imageId);
  }
  /** A photo's thumbnail, or for a photo saved before thumbnails, the photo itself, which is read only then. */
  function thumbnailOf(table: "destination_images" | "candidate_images" | "church_images", ownerColumn: string, ownerId: string, imageId: string): StoredThumbnail | undefined {
    const row = db.prepare(`SELECT version, thumbnail, CASE WHEN thumbnail IS NULL THEN data END AS photo FROM ${table} WHERE ${ownerColumn} = ? AND id = ?`).get(ownerId, imageId);
    if (!row) return undefined;
    const version = row.version as string;
    return row.thumbnail === null ? { version, photo: new Uint8Array(row.photo as Uint8Array) } : { version, data: new Uint8Array(row.thumbnail as Uint8Array) };
  }
  /** Photos a save adds get their versions from `make`, so an AI proposal's photos replay exactly (TRA-122). */
  function saveDestinationGallery(destinationId: string, gallery: GalleryUpdate | undefined, image: PreparedImage | null | undefined, make: Make) {
    if (gallery === undefined && image === undefined) return;
    const current = db.prepare("SELECT id, position, isMain FROM destination_images WHERE destinationId = ? ORDER BY position, id").all(destinationId) as unknown as { id: string; position: number; isMain: number }[];
    const currentMain = current.find((photo) => photo.isMain === 1)?.id;
    if (gallery === undefined) {
      if (image === null) {
        gallery = { add: [], remove: currentMain ? [currentMain] : [] };
      } else if (image !== undefined && currentMain) {
        // Old clients and URLs continue to replace or remove only the primary photo. A new photo starts centered (TRA-53).
        db.prepare("INSERT INTO destination_images(id,destinationId,version,data,thumbnail,large,photoWidth,largeWidth,position,isMain) VALUES(?,?,?,?,?,?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET version = excluded.version, data = excluded.data, thumbnail = excluded.thumbnail, large = excluded.large, photoWidth = excluded.photoWidth, largeWidth = excluded.largeWidth, focusX = excluded.focusX, focusY = excluded.focusY")
          .run(currentMain, destinationId, make.id(), image.data, image.thumbnail, ...largeColumns(image.large), current.find((photo) => photo.id === currentMain)!.position);
        return;
      } else {
        gallery = { add: image ? [{ id: make.id(), ...image }] : [], remove: [] };
      }
    }
    const existingIds = new Set(current.map((photo) => photo.id));
    if (gallery.remove.some((id) => !existingIds.has(id))) throw new ValidationError("A destination photo has changed or no longer exists. Refresh and try again.");
    // A photo the destination already has was added by a save whose response was lost. Saving again keeps it.
    const added = gallery.add.filter((photo) => !existingIds.has(photo.id));
    for (const photo of added) {
      if (db.prepare("SELECT 1 FROM destination_images WHERE lower(id) = lower(?)").get(photo.id)) throw new ValidationError("This destination photo already exists. Refresh and try again.");
    }
    const removed = new Set(gallery.remove);
    const remaining = [...current.filter((photo) => !removed.has(photo.id)).map((photo) => photo.id), ...added.map((photo) => photo.id)];
    if (remaining.length > MAX_DESTINATION_IMAGES) throw new ValidationError(`A destination can have up to ${MAX_DESTINATION_IMAGES} photos. Remove a photo before adding more.`);
    const order = gallery.order ?? remaining;
    if (order.length !== remaining.length || order.some((id) => !remaining.includes(id))) throw new ValidationError("The destination photos have changed. Refresh before rearranging them.");
    const main = gallery.mainImageId === undefined ? (currentMain && !removed.has(currentMain) ? currentMain : order[0] ?? null) : gallery.mainImageId;
    if ((main === null && order.length > 0) || (main !== null && !order.includes(main))) throw new ValidationError("Choose a primary photo from the remaining destination photos. Refresh if the gallery has changed.");
    if (gallery.focus?.some((photo) => !order.includes(photo.id))) throw new ValidationError("A destination photo has changed or no longer exists. Refresh and try again.");
    for (const id of gallery.remove) db.prepare("DELETE FROM destination_images WHERE destinationId = ? AND id = ?").run(destinationId, id);
    added.forEach((photo) => db.prepare("INSERT INTO destination_images(id,destinationId,version,data,thumbnail,large,photoWidth,largeWidth,position,isMain) VALUES(?,?,?,?,?,?,?,?,?,0)")
      .run(photo.id, destinationId, make.id(), photo.data, photo.thumbnail, ...largeColumns(photo.large), order.indexOf(photo.id)));
    order.forEach((id, position) => db.prepare("UPDATE destination_images SET position = ? WHERE destinationId = ? AND id = ?").run(position, destinationId, id));
    // Photos the save doesn't recenter keep their focal points, and new ones start centered (TRA-53).
    for (const { id, focusX, focusY } of gallery.focus ?? []) db.prepare("UPDATE destination_images SET focusX = ?, focusY = ? WHERE destinationId = ? AND id = ?").run(focusX, focusY, destinationId, id);
    db.prepare("UPDATE destination_images SET isMain = 0 WHERE destinationId = ? AND isMain = 1").run(destinationId);
    if (main) db.prepare("UPDATE destination_images SET isMain = 1 WHERE destinationId = ? AND id = ?").run(destinationId, main);
  }
  /**
   * Changes a trip's headline image as its editor saves it (TRA-133): a new image, with a version from `make`, replaces
   * any saved one; new crops change the saved image's, only while it is the image they were chosen for; and null removes it.
   */
  function saveTripImage(tripId: string, image: TripImageUpdate | undefined, make: Make) {
    if (image === undefined) return;
    if (image === null) {
      db.prepare("DELETE FROM trip_images WHERE tripId = ?").run(tripId);
      return;
    }
    const crops = [image.card.focusX, image.card.focusY, image.card.zoom, image.banner.focusX, image.banner.focusY, image.banner.zoom];
    if ("data" in image) {
      db.prepare("INSERT OR REPLACE INTO trip_images(tripId, version, data, large, photoWidth, largeWidth, cardFocusX, cardFocusY, cardZoom, bannerFocusX, bannerFocusY, bannerZoom) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(tripId, make.id(), image.data, ...largeColumns(image.large), ...crops);
      return;
    }
    const cropped = db.prepare("UPDATE trip_images SET cardFocusX = ?, cardFocusY = ?, cardZoom = ?, bannerFocusX = ?, bannerFocusY = ?, bannerZoom = ? WHERE tripId = ? AND version = ?").run(...crops, tripId, image.version);
    if (cropped.changes === 0) throw new ValidationError("This trip's headline image has changed since you opened the editor. Refresh and try again.");
  }
  /** New photos go last, unless the save rearranges the gallery, giving the order of every photo it keeps and adds (TRA-126). */
  function saveGallery(kind: "candidate" | "church", ownerId: string, gallery: GalleryUpdate | undefined, make: Make) {
    const { table, ownerColumn, label } = kind === "candidate"
      ? { table: "candidate_images", ownerColumn: "candidateId", label: "An idea" }
      : { table: "church_images", ownerColumn: "churchId", label: "A church" };
    if (gallery === undefined) return;
    const current = db.prepare(`SELECT id, position, isMain FROM ${table} WHERE ${ownerColumn} = ? ORDER BY position, id`).all(ownerId) as unknown as { id: string; position: number; isMain: number }[];
    const currentMain = current.find((photo) => photo.isMain === 1)?.id;
    const existingIds = new Set(current.map((photo) => photo.id));
    if (gallery.remove.some((id) => !existingIds.has(id))) throw new ValidationError("A photo has changed or no longer exists. Refresh and try again.");
    // A photo the item already has was added by a save whose response was lost. Saving again keeps it.
    const added = gallery.add.filter((photo) => !existingIds.has(photo.id));
    for (const photo of added) {
      if (db.prepare(`SELECT 1 FROM ${table} WHERE lower(id) = lower(?)`).get(photo.id)) throw new ValidationError("This photo already exists. Refresh and try again.");
    }
    const removed = new Set(gallery.remove);
    const retained = current.filter((photo) => !removed.has(photo.id));
    const remaining = [...retained.map((photo) => photo.id), ...added.map((photo) => photo.id)];
    if (remaining.length > MAX_CANDIDATE_IMAGES) throw new ValidationError(`${label} can have up to ${MAX_CANDIDATE_IMAGES} photos. Remove a photo before adding more.`);
    if (gallery.order && (gallery.order.length !== remaining.length || gallery.order.some((id) => !remaining.includes(id)))) throw new ValidationError("The photos have changed. Refresh before rearranging them.");
    const finalIds = gallery.order ?? remaining;
    const main = gallery.mainImageId === undefined ? (currentMain && !removed.has(currentMain) ? currentMain : finalIds[0] ?? null) : gallery.mainImageId;
    if ((main === null && finalIds.length > 0) || (main !== null && !finalIds.includes(main))) throw new ValidationError("Choose a main photo from the remaining photos. Refresh if the gallery has changed.");
    for (const id of gallery.remove) db.prepare(`DELETE FROM ${table} WHERE ${ownerColumn} = ? AND id = ?`).run(ownerId, id);
    const nextPosition = current.reduce((next, photo) => Math.max(next, photo.position + 1), 0);
    added.forEach((photo, index) => db.prepare(`INSERT INTO ${table}(id,${ownerColumn},version,data,thumbnail,large,photoWidth,largeWidth,position,isMain) VALUES(?,?,?,?,?,?,?,?,?,0)`)
      .run(photo.id, ownerId, make.id(), photo.data, photo.thumbnail, ...largeColumns(photo.large), nextPosition + index));
    gallery.order?.forEach((id, position) => db.prepare(`UPDATE ${table} SET position = ? WHERE ${ownerColumn} = ? AND id = ?`).run(position, ownerId, id));
    db.prepare(`UPDATE ${table} SET isMain = 0 WHERE ${ownerColumn} = ? AND isMain = 1`).run(ownerId);
    if (main) db.prepare(`UPDATE ${table} SET isMain = 1 WHERE ${ownerColumn} = ? AND id = ?`).run(ownerId, main);
  }
  /** Writes a hotel's, activity's, restaurant's or church's coordinate columns (TRA-150), and nothing else of it. */
  function saveCoordinates(table: "candidates" | "churches", id: string, columns: StoredCoordinates) {
    db.prepare(`UPDATE ${table} SET latitude = ?, longitude = ?, coordinatesAccuracy = ?, coordinatesReview = ? WHERE id = ?`)
      .run(columns.latitude, columns.longitude, columns.coordinatesAccuracy, columns.coordinatesReview, id);
  }
  function existing<T>(table: "trips" | "destinations" | "trip_stops" | "legs" | "candidates" | "home_items" | "packing_items" | "churches", id: string): T {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    if (!row) throw new ValidationError("This item no longer exists. Please refresh and try again.");
    return row as unknown as T;
  }
  /**
   * Whether a save changes a saved item rather than adding a new one: always without `create`, and with it once the
   * new item is saved, so saving it again after a response is lost changes it instead of adding another.
   */
  function changesSaved(table: "trips" | "home_items" | "packing_items" | "churches" | "candidates", input: { id: string; create?: true }): boolean {
    return !input.create || db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(input.id) !== undefined;
  }
  function homeItemForTrip(id: string, tripId: string): HomeItem {
    const item = existing<HomeItem>("home_items", id);
    if (item.tripId !== tripId) throw new ValidationError("This home item belongs to a different trip.");
    return item;
  }
  /** A saved packing item of the trip a change names (TRA-18), refusing one that is gone or another trip's. */
  function packingItemForTrip(id: string, tripId: string): void {
    if (existing<PackingItem>("packing_items", id).tripId !== tripId) throw new ValidationError("This packing item belongs to a different trip.");
  }
  function orderedStops(tripId: string): TripStop[] {
    return db.prepare("SELECT * FROM trip_stops WHERE tripId = ? ORDER BY position, id").all(tripId) as unknown as TripStop[];
  }
  /** A trip's connections, each with where it leaves and arrives and its nights spent traveling, which its dates count (TRA-185). */
  function routeLegsOf(tripId: string): RouteLeg[] {
    return db.prepare("SELECT fromId, toId, travelNights FROM legs WHERE tripId = ?").all(tripId) as unknown as RouteLeg[];
  }
  function reconcileRoute(tripId: string, make: Make) {
    const stops = orderedStops(tripId);
    stops.forEach((stop, position) => db.prepare("UPDATE trip_stops SET position = ? WHERE id = ?").run(position, stop.id));
    const route: (string | null)[] = stops.length ? [null, ...stops.map((stop) => stop.id), null] : [];
    const desired = new Set<string>();
    for (let index = 1; index < route.length; index += 1) desired.add(JSON.stringify([route[index - 1], route[index]]));
    const current = db.prepare("SELECT * FROM legs WHERE tripId = ?").all(tripId) as unknown as StoredLeg[];
    const retained = new Set<string>();
    for (const leg of current) {
      const key = JSON.stringify([leg.fromId, leg.toId]);
      if (desired.has(key)) retained.add(key);
      else db.prepare("DELETE FROM legs WHERE id = ?").run(leg.id);
    }
    for (let index = 1; index < route.length; index += 1) {
      if (!retained.has(JSON.stringify([route[index - 1], route[index]]))) {
        db.prepare("INSERT INTO legs(id,tripId,fromId,toId) VALUES(?,?,?,?)").run(make.id(), tripId, route[index - 1], route[index]);
      }
    }
  }
  function refreshDates(tripId: string) {
    const trip = db.prepare("SELECT startDate FROM trips WHERE id = ?").get(tripId);
    if (!trip) return;
    try {
      const schedule = sequenceDates(trip.startDate as string | null, orderedStops(tripId), routeLegsOf(tripId));
      for (const stop of schedule.destinations) {
        db.prepare("UPDATE trip_stops SET arrivalDate = ?, departureDate = ? WHERE id = ?").run(stop.arrivalDate, stop.departureDate, stop.id);
      }
    } catch (error) {
      throw new ValidationError(error instanceof Error ? error.message : "This trip's dates cannot be calculated.");
    }
  }
  /** Every subtotal multiplies a daily or nightly amount by nights, and each must stay exact for every stay at the destination. */
  function checkSubtotals(nightsOfStays: (number | null)[], miscMinor: number | null, hotelMinor: number | null, foodMinor: number | null) {
    for (const nights of nightsOfStays) {
      const days = nightsToBudgetDays(nights);
      if (miscMinor !== null && days !== null && !Number.isSafeInteger(Math.round(miscMinor * days))) {
        throw new ValidationError("The miscellaneous subtotal is too large. Reduce the daily amount or number of nights.");
      }
      if (foodMinor !== null && days !== null && !Number.isSafeInteger(Math.round(foodMinor * days))) {
        throw new ValidationError("The food subtotal is too large. Reduce the daily amount or number of nights.");
      }
      if (hotelMinor !== null && nights !== null && !Number.isSafeInteger(hotelMinor * nights)) {
        throw new ValidationError("The hotel estimate is too large. Reduce the nightly amount or number of nights.");
      }
    }
  }
  function clearLeg(id: string) {
    const before = existing<StoredLeg>("legs", id);
    db.prepare("UPDATE legs SET method = '', airline = '', flightNumber = '', priceCents = NULL, milesRequired = NULL, miscCents = NULL, departure = '', arrival = '', travelNights = 0, url = '', notes = '', itineraryJson = '[]', linksJson = '[]' WHERE id = ?").run(id);
    // Its layovers go with its itinerary, and so do their plans (TRA-45).
    db.prepare("DELETE FROM layover_plans WHERE legId = ?").run(id);
    // Its nights spent traveling go too, which moves its trip's later dates earlier (TRA-185).
    if (before.travelNights !== 0) refreshDates(before.tripId);
  }
  function clearHotelSelection(destinationId: string) {
    db.prepare("UPDATE candidates SET included = 0 WHERE destinationId = ? AND category = 'hotels'").run(destinationId);
  }
  type DestinationSave = Extract<Mutation, { type: "destination.save" }>;
  /** A destination's columns after a save: the fields it sends, and the saved values of the rest. */
  function destinationColumns(input: DestinationFields, before?: StoredDestination) {
    const fields = EDITABLE_FIELDS.destinations;
    const misc = destinationAmount(input.miscDailyAmount, fields.miscDailyAmount.noun, before?.miscDailyMinor, before?.miscCurrency);
    const hotel = destinationAmount(input.hotelNightlyAmount, fields.hotelNightlyAmount.noun, before?.hotelNightlyMinor, before?.hotelCurrency);
    const activities = destinationAmount(input.activitiesGeneralAmount, fields.activitiesGeneralAmount.noun, before?.activitiesGeneralMinor, before?.activitiesCurrency);
    const food = destinationAmount(input.foodDailyAmount, fields.foodDailyAmount.noun, before?.foodDailyMinor, before?.foodCurrency);
    const shopping = destinationAmount(input.shoppingAmount, fields.shoppingAmount.noun, before?.shoppingMinor, before?.shoppingCurrency);
    const weatherHighF = input.weatherHighF === undefined ? before?.weatherHighF ?? null : input.weatherHighF;
    const weatherLowF = input.weatherLowF === undefined ? before?.weatherLowF ?? null : input.weatherLowF;
    if (weatherHighF !== null && weatherLowF !== null && weatherHighF < weatherLowF) {
      throw new ValidationError("Typical high (°F) must be greater than or equal to typical low (°F).");
    }
    const city = input.city ?? before?.city ?? "";
    return {
      city, cityKey: destinationKey(city),
      // Only a chosen suggestion's label is shown shorter (TRA-76). An unchanged city keeps its record; a new one sent
      // without it was entered some other way.
      cityFromSuggestion: input.cityFromSuggestion ? 1 : before && city === before.city ? before.cityFromSuggestion : 0,
      tagline: input.tagline ?? before?.tagline ?? "",
      notes: input.notes ?? before?.notes ?? "",
      miscDailyMinor: misc.minor, miscCurrency: misc.currency, hotelNightlyMinor: hotel.minor, hotelCurrency: hotel.currency,
      activitiesBudgetMode: input.activitiesBudgetMode ?? before?.activitiesBudgetMode ?? "itemized", activitiesGeneralMinor: activities.minor, activitiesCurrency: activities.currency,
      foodBudgetMode: input.foodBudgetMode ?? before?.foodBudgetMode ?? "itemized", foodDailyMinor: food.minor, foodCurrency: food.currency,
      shoppingMinor: shopping.minor, shoppingCurrency: shopping.currency,
      weatherHighF, weatherLowF, weatherRainfall: input.weatherRainfall ?? before?.weatherRainfall ?? "", weatherPeriod: input.weatherPeriod ?? before?.weatherPeriod ?? "", weatherSource: input.weatherSource ?? before?.weatherSource ?? "",
      // Visibility persists through every date change. Each trip's dates decide whether Church can appear.
      churchEnabled: before?.churchEnabled ?? 1,
    };
  }
  /** Each owner has one destination per city, so a destination can't take another one's city. */
  function claimCity(ownerId: string, cityKey: string, id: string) {
    const saved = db.prepare("SELECT city FROM destinations WHERE ownerId = ? AND cityKey = ? AND id != ?").get(ownerId, cityKey, id);
    if (saved) throw new ValidationError(`“${saved.city as string}” is already a saved destination. Choose a different city, or keep this one's name.`);
  }
  /**
   * An owner's destination for a city: the one saved for it, unchanged, or a new one with this ID, saved with only its
   * city and whether that is a chosen suggestion's label.
   */
  function destinationFor(ownerId: string, place: { city: string; cityFromSuggestion?: true }, id: string): string {
    const columns = destinationColumns(place);
    const saved = db.prepare("SELECT id FROM destinations WHERE ownerId = ? AND cityKey = ?").get(ownerId, columns.cityKey);
    if (saved) return saved.id as string;
    const row = { id, ownerId, ...columns };
    db.prepare(`INSERT INTO destinations(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
    return id;
  }
  /**
   * Adds a city to a trip as its last stop, or directly before its stop `before` (TRA-153), without stay notes or
   * nights. A trip visits its owner's destinations, whoever on the trip adds the city, so this is the owner's saved
   * destination for it, with everything saved for it, or a new one whose first stop shares its ID. A city the trip
   * already visits returns that stop instead of adding another, so adding it again after a lost response adds it once.
   */
  function addStop(tripId: string, place: { city: string; cityFromSuggestion?: true }, before: string | undefined, make: Make): string {
    const trip = existing<Trip & { ownerId: string }>("trips", tripId);
    const id = make.id();
    return stopAt(trip.id, destinationFor(trip.ownerId, place, id), id, before, make);
  }
  /**
   * Adds one of the trip owner's saved destinations to a trip as its last stop, or directly before its stop `before`
   * (TRA-153), with everything saved for it, without stay notes or nights (TRA-142). A destination the trip already
   * visits returns that stop instead of adding another.
   */
  function visitDestination(tripId: string, destinationId: string, before: string | undefined, make: Make): string {
    const trip = existing<Trip & { ownerId: string }>("trips", tripId);
    const destination = existing<StoredDestination>("destinations", destinationId);
    if (destination.ownerId !== trip.ownerId) throw new ValidationError("A trip can only visit its owner's destinations.");
    return stopAt(trip.id, destination.id, make.id(), before, make);
  }
  /**
   * A trip's stop at one of its owner's destinations: its first stay there, which stays where it is, or a new stop with
   * this ID, last or directly before the trip's stop `before` (TRA-153). The other stops keep their order, and only the
   * connection where the new stop goes is replaced, by connections to and from it.
   */
  function stopAt(tripId: string, destinationId: string, id: string, before: string | undefined, make: Make): string {
    const visiting = db.prepare("SELECT id FROM trip_stops WHERE tripId = ? AND destinationId = ? ORDER BY position, id").get(tripId, destinationId);
    if (visiting) return visiting.id as string;
    const route = orderedStops(tripId).map((stop) => stop.id);
    const position = before === undefined ? route.length : route.indexOf(before);
    // A page opened before its stop was removed, or one naming another trip's stop.
    if (position === -1) throw new ValidationError("This trip's route has changed. Refresh to see it, then add the destination again.");
    route.splice(position, 0, id);
    db.prepare("INSERT INTO trip_stops(id,tripId,destinationId,position,stay,nights) VALUES(?,?,?,?,'',NULL)").run(id, tripId, destinationId, position);
    route.forEach((stopId, index) => db.prepare("UPDATE trip_stops SET position = ? WHERE id = ?").run(index, stopId));
    reconcileRoute(tripId, make);
    return id;
  }
  /** Changes a destination everywhere it is used, and with a stop, that trip's stay notes and nights too. */
  function saveDestination(input: DestinationSave, make: Make): string {
    const stop = input.stopId === undefined ? undefined : existing<TripStop>("trip_stops", input.stopId);
    if (stop && stop.destinationId !== input.id) throw new ValidationError("This stop belongs to a different destination.");
    const before = existing<StoredDestination>("destinations", input.id);
    const columns = destinationColumns(input, before);
    claimCity(before.ownerId, columns.cityKey, input.id);
    const nights = input.nights === undefined ? stop?.nights ?? null : input.nights;
    // Shared amounts apply to every trip's stay here, and this stop's with its new nights.
    const stays = db.prepare("SELECT id, nights FROM trip_stops WHERE destinationId = ?").all(input.id) as unknown as TripStop[];
    checkSubtotals(stays.map((other) => other.id === stop?.id ? nights : other.nights), columns.miscDailyMinor, columns.hotelNightlyMinor, columns.foodDailyMinor);
    db.prepare(`UPDATE destinations SET ${Object.keys(columns).map((column) => column + " = ?").join(", ")} WHERE id = ?`).run(...Object.values(columns), input.id);
    if (before.city !== columns.city) {
      // A new city changes the connections to and from it, in every trip that visits it.
      const adjacentLegs = db.prepare("SELECT legs.id FROM legs JOIN trip_stops ON trip_stops.id IN (legs.fromId, legs.toId) WHERE trip_stops.destinationId = ?").all(input.id);
      for (const leg of adjacentLegs) clearLeg(leg.id as string);
    }
    if (stop) db.prepare("UPDATE trip_stops SET stay = ?, nights = ? WHERE id = ?").run(input.stay ?? stop.stay, nights, stop.id);
    saveDestinationGallery(input.id, input.gallery, input.image, make);
    return input.id;
  }
  function mutate(accountId: string, input: Mutation, make: Make): string | undefined {
    switch (input.type) {
      case "trip.save": {
        const id = input.id;
        if (changesSaved("trips", input)) {
          const before = existing<Trip>("trips", id);
          const returnCity = input.returnCity === undefined ? before.returnCity : input.returnCity;
          db.prepare("UPDATE trips SET name = ?, tagline = ?, focus = ?, dateLabel = ?, homeCity = ?, returnCity = ?, travelers = ?, entryVisaFeesCents = ?, notes = ? WHERE id = ?").run(input.name, input.tagline ?? before.tagline, input.focus ?? before.focus, input.dateLabel, input.homeCity, returnCity, input.travelers, entryVisaFeesCents(input.entryVisaFeesAmount, before.entryVisaFeesCents), input.notes, id);
          const departingChanged = before.homeCity !== input.homeCity;
          const returningChanged = (before.returnCity ?? before.homeCity) !== (returnCity ?? input.homeCity);
          const affectedLegs = db.prepare("SELECT id FROM legs WHERE tripId = ? AND ((? AND fromId IS NULL) OR (? AND toId IS NULL))").all(id, Number(departingChanged), Number(returningChanged));
          for (const leg of affectedLegs) clearLeg(leg.id as string);
        } else {
          // A new trip belongs to the account that creates it.
          db.prepare("INSERT INTO trips(id,name,tagline,focus,dateLabel,homeCity,returnCity,travelers,entryVisaFeesCents,notes,createdAt,ownerId) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(id, input.name, input.tagline ?? "", input.focus ?? "", input.dateLabel, input.homeCity, input.returnCity ?? null, input.travelers, entryVisaFeesCents(input.entryVisaFeesAmount, null), input.notes, make.now(), accountId);
        }
        if (input.startDate !== undefined) db.prepare("UPDATE trips SET startDate = ? WHERE id = ?").run(input.startDate, id);
        saveTripImage(id, input.image, make);
        return id;
      }
      case "trip.delete":
        existing<Trip>("trips", input.id);
        db.prepare("DELETE FROM trips WHERE id = ?").run(input.id);
        return;
      // Only the headline image changes (TRA-174): a new one replaces any saved one, uncropped in both frames, as the trip
      // editor starts every new image, and null removes it.
      case "trip.image":
        existing<Trip>("trips", input.id);
        saveTripImage(input.id, input.image && { data: input.image.data, large: input.image.large, card: UNCROPPED, banner: UNCROPPED }, make);
        return input.id;
      // Only the Best time to go changes (TRA-178): never the trip's dates, destinations, travel or budget.
      case "trip.bestTime":
        existing<Trip>("trips", input.id);
        db.prepare("UPDATE trips SET bestTimeMonthsJson = ?, bestTimeReasons = ?, bestTimeAvoid = ? WHERE id = ?").run(JSON.stringify(input.bestTime.months), input.bestTime.reasons, input.bestTime.avoid, input.id);
        return input.id;
      case "trip.share": {
        // Sharing authorizes the email to sign in, even before that person ever has. Nothing is sent to them.
        const recipient = authorizeAccount(input.email, make);
        if (db.prepare("SELECT 1 FROM trips WHERE id = ? AND ownerId = ?").get(input.tripId, recipient.id)) throw new ValidationError("You own this trip, so you already have access.");
        const shared = db.prepare("INSERT INTO trip_shares(tripId, accountId, sharedAt) VALUES(?, ?, ?) ON CONFLICT DO NOTHING").run(input.tripId, recipient.id, make.now());
        if (shared.changes === 0) throw new ValidationError(`This trip is already shared with ${recipient.email}.`);
        return input.tripId;
      }
      case "trip.unshare": {
        // Only this trip's access ends. The email stays authorized, and nothing in the trip changes. Its place in their
        // trip order goes too, so sharing it again adds it at the end, as a new share (TRA-16).
        const removed = db.prepare("DELETE FROM trip_shares WHERE tripId = ? AND accountId = (SELECT id FROM accounts WHERE email = ?)").run(input.tripId, input.email);
        if (removed.changes === 0) throw new ValidationError(`This trip isn't shared with ${input.email}. Refresh to see who has access.`);
        db.prepare("DELETE FROM trip_order WHERE tripId = ? AND accountId = (SELECT id FROM accounts WHERE email = ?)").run(input.tripId, input.email);
        return input.tripId;
      }
      case "trip.order": {
        // The account's own order lists every trip it can open, so a page opened before one was added or removed must refresh.
        const visible = new Set(db.prepare(VISIBLE_TRIPS).all(accountId, accountId).map((row) => row.id as string));
        if (input.tripIds.length !== visible.size || input.tripIds.some((id) => !visible.has(id))) throw new ValidationError("Your trips have changed. Refresh before rearranging them.");
        db.prepare("DELETE FROM trip_order WHERE accountId = ?").run(accountId);
        const place = db.prepare("INSERT INTO trip_order(accountId, tripId, position) VALUES(?, ?, ?)");
        input.tripIds.forEach((tripId, position) => place.run(accountId, tripId, position));
        return;
      }
      case "trip.tag": {
        const key = tagKey(input.name);
        const own = db.prepare("SELECT name FROM trip_tags WHERE tripId = ? AND tagKey = ?").get(input.tripId, key);
        if (own) throw new ValidationError(alreadyTagged(own.name as string));
        // A tag keeps the spelling it has on a trip this account can open. Other accounts' trips play no part.
        const saved = db.prepare(`SELECT name FROM trip_tags WHERE tagKey = ? AND tripId IN (${VISIBLE_TRIPS}) ORDER BY name LIMIT 1`).get(key, accountId, accountId);
        db.prepare("INSERT INTO trip_tags(tripId, tagKey, name) VALUES(?, ?, ?)").run(input.tripId, key, (saved?.name as string | undefined) ?? input.name);
        return input.tripId;
      }
      case "trip.untag": {
        // Only this trip's tag goes. Other trips keep theirs.
        const removed = db.prepare("DELETE FROM trip_tags WHERE tripId = ? AND tagKey = ?").run(input.tripId, tagKey(input.name));
        if (removed.changes === 0) throw new ValidationError(`This trip isn't tagged “${input.name}”. Refresh to see its tags.`);
        return input.tripId;
      }
      case "homeItem.save": {
        const id = input.id;
        if (changesSaved("home_items", input)) {
          homeItemForTrip(id, input.tripId);
          db.prepare("UPDATE home_items SET name = ?, priceCents = ?, notes = ? WHERE id = ? AND tripId = ?").run(input.name, priceCents(input.price), input.notes, id, input.tripId);
        } else {
          existing<Trip>("trips", input.tripId);
          // Whether an item is done is no longer tracked (TRA-146), so a new one takes the column's default.
          db.prepare("INSERT INTO home_items(id,tripId,name,priceCents,notes,createdAt) VALUES(?,?,?,?,?,?)").run(id, input.tripId, input.name, priceCents(input.price), input.notes, make.now());
        }
        return id;
      }
      case "homeItem.delete":
        homeItemForTrip(input.id, input.tripId);
        db.prepare("DELETE FROM home_items WHERE id = ? AND tripId = ?").run(input.id, input.tripId);
        return;
      // A packing item's save keeps whether it is packed, and a new one starts not packed (TRA-18).
      case "packingItem.save": {
        if (changesSaved("packing_items", input)) {
          packingItemForTrip(input.id, input.tripId);
          db.prepare("UPDATE packing_items SET name = ?, category = ?, quantity = ? WHERE id = ?").run(input.name, input.category, input.quantity, input.id);
        } else {
          existing<Trip>("trips", input.tripId);
          db.prepare("INSERT INTO packing_items(id, tripId, category, name, quantity) VALUES(?, ?, ?, ?, ?)").run(input.id, input.tripId, input.category, input.name, input.quantity);
        }
        return input.id;
      }
      case "packingItem.pack":
        packingItemForTrip(input.id, input.tripId);
        db.prepare("UPDATE packing_items SET packed = ? WHERE id = ?").run(Number(input.packed), input.id);
        return input.id;
      case "packingItem.delete":
        packingItemForTrip(input.id, input.tripId);
        db.prepare("DELETE FROM packing_items WHERE id = ?").run(input.id);
        return;
      // Only new items are added: an item already saved under its ID, as when the same add is sent again after a lost
      // response, stays as it is now, packed or not. Nothing else on the list changes.
      case "packingList.add": {
        existing<Trip>("trips", input.tripId);
        const saved = db.prepare("SELECT tripId FROM packing_items WHERE id = ?");
        const insert = db.prepare("INSERT INTO packing_items(id, tripId, category, name, quantity) VALUES(?, ?, ?, ?, ?)");
        for (const item of input.items) {
          const row = saved.get(item.id);
          if (row && row.tripId !== input.tripId) throw new ValidationError("This packing item belongs to a different trip.");
          if (!row) insert.run(item.id, input.tripId, item.category, item.name, item.quantity);
        }
        return input.tripId;
      }
      case "destination.save":
        return saveDestination(input, make);
      case "destination.create":
        // A destination outside any trip belongs to the account that creates it. A city it already has opens that one.
        return destinationFor(accountId, input, make.id());
      case "destination.delete": {
        const before = existing<StoredDestination>("destinations", input.id);
        // A destination a trip visits keeps everything saved for it.
        if (db.prepare("SELECT 1 FROM trip_stops WHERE destinationId = ?").get(input.id)) {
          throw new ValidationError(`“${before.city}” is in a trip, so it can't be deleted. Remove it from every trip that visits it first.`);
        }
        // Its ideas, churches, photos, entry requirements, health and safety research and monthly climate averages go with it.
        db.prepare("DELETE FROM destinations WHERE id = ?").run(input.id);
        return;
      }
      case "destination.entryRequirements": {
        existing<StoredDestination>("destinations", input.id);
        if (input.requirements === null) {
          db.prepare("DELETE FROM destination_entry_requirements WHERE destinationId = ?").run(input.id);
        } else {
          db.prepare("INSERT INTO destination_entry_requirements(destinationId, requirementsJson) VALUES(?,?) ON CONFLICT(destinationId) DO UPDATE SET requirementsJson = excluded.requirementsJson")
            .run(input.id, JSON.stringify(input.requirements));
        }
        return input.id;
      }
      case "destination.healthSafety": {
        existing<StoredDestination>("destinations", input.id);
        if (input.healthSafety === null) {
          db.prepare("DELETE FROM destination_health_safety WHERE destinationId = ?").run(input.id);
        } else {
          db.prepare("INSERT INTO destination_health_safety(destinationId, healthSafetyJson) VALUES(?,?) ON CONFLICT(destinationId) DO UPDATE SET healthSafetyJson = excluded.healthSafetyJson")
            .run(input.id, JSON.stringify(input.healthSafety));
        }
        return input.id;
      }
      case "destination.climate": {
        // Only the monthly averages change: the destination's seasonal typical weather and everything else stay.
        existing<StoredDestination>("destinations", input.id);
        if (input.climate === null) {
          db.prepare("DELETE FROM destination_climate WHERE destinationId = ?").run(input.id);
        } else {
          db.prepare("INSERT INTO destination_climate(destinationId, climateJson) VALUES(?,?) ON CONFLICT(destinationId) DO UPDATE SET climateJson = excluded.climateJson")
            .run(input.id, climateJson(input.climate));
        }
        return input.id;
      }
      case "destination.churchVisibility":
        existing<Destination>("destinations", input.id);
        db.prepare("UPDATE destinations SET churchEnabled = ? WHERE id = ?").run(Number(input.enabled), input.id);
        return input.id;
      case "church.save": {
        const id = input.id;
        const before = changesSaved("churches", input) ? existing<StoredChurch>("churches", id) : undefined;
        if (before) {
          if (before.destinationId !== input.destinationId) throw new ValidationError("This church belongs to a different destination.");
          db.prepare("UPDATE churches SET name = ?, address = ?, denomination = ?, url = ?, massTimesJson = ? WHERE id = ? AND destinationId = ?").run(input.name, input.address, input.denomination, input.url, JSON.stringify(input.massTimes), id, input.destinationId);
        } else {
          existing<Destination>("destinations", input.destinationId);
          db.prepare("INSERT INTO churches(id,destinationId,name,address,denomination,url,massTimesJson) VALUES(?,?,?,?,?,?,?)").run(id, input.destinationId, input.name, input.address, input.denomination, input.url, JSON.stringify(input.massTimes));
        }
        saveCoordinates("churches", id, savedCoordinateColumns(input.coordinates, before, input.address));
        saveGallery("church", id, input.gallery, make);
        return id;
      }
      case "church.delete": {
        const before = existing<StoredChurch>("churches", input.id);
        if (before.destinationId !== input.destinationId) throw new ValidationError("This church belongs to a different destination.");
        db.prepare("DELETE FROM churches WHERE id = ? AND destinationId = ?").run(input.id, input.destinationId);
        return;
      }
      case "stop.add":
        return addStop(input.tripId, input, input.before, make);
      case "stop.visit":
        return visitDestination(input.tripId, input.destinationId, input.before, make);
      case "stop.remove": {
        // Only this trip's stay goes. The destination and everything saved with it stay, for other trips and Destinations.
        const stop = existing<TripStop>("trip_stops", input.id);
        db.prepare("DELETE FROM trip_stops WHERE id = ?").run(input.id);
        reconcileRoute(stop.tripId, make);
        return;
      }
      case "stop.move": {
        const stop = existing<TripStop>("trip_stops", input.id);
        const ordered = orderedStops(stop.tripId);
        const index = ordered.findIndex((item) => item.id === input.id);
        const nextIndex = index + (input.direction === "up" ? -1 : 1);
        if (nextIndex >= 0 && nextIndex < ordered.length) {
          [ordered[index], ordered[nextIndex]] = [ordered[nextIndex], ordered[index]];
          ordered.forEach((item, position) => db.prepare("UPDATE trip_stops SET position = ? WHERE id = ?").run(position, item.id));
          reconcileRoute(stop.tripId, make);
        }
        return input.id;
      }
      case "leg.save": {
        const before = existing<StoredLeg>("legs", input.id);
        const itineraryJson = input.itinerary === undefined ? before.itineraryJson : JSON.stringify(input.itinerary);
        const links = savedLinks(input, before, make.id);
        const misc = input.miscAmount === undefined ? before.miscCents : miscCents(input.miscAmount);
        // Null clears a flight's miles (TRA-186); only leaving them out keeps the saved number.
        const miles = input.milesRequired === undefined ? before.milesRequired : input.milesRequired;
        db.prepare("UPDATE legs SET method = ?, airline = ?, flightNumber = ?, priceCents = ?, milesRequired = ?, miscCents = ?, departure = ?, arrival = ?, travelNights = ?, url = ?, notes = ?, itineraryJson = ?, linksJson = ? WHERE id = ?").run(input.method, input.airline ?? before.airline, input.flightNumber ?? before.flightNumber, priceCents(input.price), miles, misc, input.departure, input.arrival, input.travelNights ?? before.travelNights, links[0]?.url ?? "", input.notes, itineraryJson, JSON.stringify(links), input.id);
        // A layover the new itinerary removes, or makes another kind of stop, takes its plan with it (TRA-45).
        if (input.itinerary !== undefined) {
          const layovers = input.itinerary.filter((stop) => stop.kind === "layover").map((stop) => stop.id);
          db.prepare("DELETE FROM layover_plans WHERE legId = ? AND layoverId NOT IN (SELECT value FROM json_each(?))").run(input.id, JSON.stringify(layovers));
        }
        return input.id;
      }
      case "leg.clear":
        existing<TravelLeg>("legs", input.id);
        clearLeg(input.id);
        return input.id;
      case "leg.layoverPlan": {
        // Only a layover in the connection's saved itinerary has a plan. Removing one that has none changes nothing.
        const leg = existing<StoredLeg>("legs", input.id);
        const layover = (JSON.parse(leg.itineraryJson) as ItineraryStop[]).find((stop) => stop.id === input.layoverId);
        if (layover?.kind !== "layover") throw new ValidationError("This layover is no longer in the connection's itinerary. Refresh and try again.");
        if (input.plan === null) {
          db.prepare("DELETE FROM layover_plans WHERE legId = ? AND layoverId = ?").run(input.id, input.layoverId);
          return input.id;
        }
        const { activities, ...fields } = input.plan;
        const row = { legId: input.id, layoverId: input.layoverId, ...fields, activitiesJson: JSON.stringify(activities) };
        const columns = Object.keys(row);
        db.prepare(`INSERT INTO layover_plans(${columns.join(", ")}) VALUES(${columns.map(() => "?").join(", ")})
          ON CONFLICT(legId, layoverId) DO UPDATE SET ${columns.slice(2).map((column) => `${column} = excluded.${column}`).join(", ")}`).run(...Object.values(row));
        return input.id;
      }
      case "candidate.save": {
        const id = input.id;
        const before = changesSaved("candidates", input) ? existing<StoredCandidate>("candidates", id) : undefined;
        if (before) {
          if (before.destinationId !== input.destinationId || before.category !== input.category) throw new ValidationError("This idea belongs to a different destination or list.");
        } else {
          existing<Destination>("destinations", input.destinationId);
        }
        const links = savedLinks(input, before, make.id);
        const url = links[0]?.url ?? "";
        const mustDo = input.mustDo === undefined ? (before?.mustDo ?? 0) : Number(input.mustDo);
        if (input.category !== "restaurants" && input.restaurantTypes?.length) throw new ValidationError("Restaurant types are available for restaurants only.");
        if (input.category !== "activities" && input.estimatedMinutes) throw new ValidationError("Estimated time is available for activities only.");
        const restaurantTypesJson = input.restaurantTypes === undefined ? (before?.restaurantTypesJson ?? "[]") : JSON.stringify(input.restaurantTypes);
        const estimatedMinutes = input.estimatedMinutes === undefined ? (before?.estimatedMinutes ?? null) : input.estimatedMinutes;
        if (input.included && input.category === "hotels") clearHotelSelection(input.destinationId);
        if (before) {
          db.prepare("UPDATE candidates SET name = ?, description = ?, priceCents = ?, estimatedMinutes = ?, address = ?, url = ?, notes = ?, included = ?, mustDo = ?, restaurantTypesJson = ?, linksJson = ? WHERE id = ?").run(input.name, input.description ?? before.description, priceCents(input.price), estimatedMinutes, input.address, url, input.notes, Number(input.included), mustDo, restaurantTypesJson, JSON.stringify(links), id);
        } else {
          const position = Number(db.prepare("SELECT coalesce(max(position), -1) + 1 AS position FROM candidates WHERE destinationId = ? AND category = ?").get(input.destinationId, input.category)!.position);
          db.prepare("INSERT INTO candidates(id,destinationId,category,name,description,priceCents,estimatedMinutes,address,url,notes,included,mustDo,restaurantTypesJson,position,linksJson) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id, input.destinationId, input.category, input.name, input.description ?? "", priceCents(input.price), estimatedMinutes, input.address, url, input.notes, Number(input.included), mustDo, restaurantTypesJson, position, JSON.stringify(links));
        }
        saveCoordinates("candidates", id, savedCoordinateColumns(input.coordinates, before, input.address));
        saveGallery("candidate", id, input.gallery, make);
        return id;
      }
      case "candidate.move": {
        const candidate = existing<StoredCandidate>("candidates", input.id);
        const ordered = db.prepare("SELECT id FROM candidates WHERE destinationId = ? AND category = ? ORDER BY position, id").all(candidate.destinationId, candidate.category);
        const index = ordered.findIndex((item) => item.id === input.id);
        const nextIndex = index + (input.direction === "up" ? -1 : 1);
        if (nextIndex >= 0 && nextIndex < ordered.length) {
          [ordered[index], ordered[nextIndex]] = [ordered[nextIndex], ordered[index]];
          const update = db.prepare("UPDATE candidates SET position = ? WHERE id = ?");
          ordered.forEach((item, position) => update.run(position, item.id));
        }
        return input.id;
      }
      case "candidate.mustDo": {
        existing<StoredCandidate>("candidates", input.id);
        db.prepare("UPDATE candidates SET mustDo = ? WHERE id = ?").run(Number(input.mustDo), input.id);
        return input.id;
      }
      case "candidate.delete":
        existing<Candidate>("candidates", input.id);
        db.prepare("DELETE FROM candidates WHERE id = ?").run(input.id);
        return;
      case "candidate.include": {
        const candidate = existing<Candidate>("candidates", input.id);
        if (input.included && candidate.category === "hotels") clearHotelSelection(candidate.destinationId);
        db.prepare("UPDATE candidates SET included = ? WHERE id = ?").run(Number(input.included), input.id);
        return input.id;
      }
      // Only the photos change, by the gallery editors' own rules (TRA-122).
      case "destination.photos":
        existing<StoredDestination>("destinations", input.id);
        saveDestinationGallery(input.id, input.gallery, undefined, make);
        return input.id;
      case "candidate.photos":
        existing<StoredCandidate>("candidates", input.id);
        saveGallery("candidate", input.id, input.gallery, make);
        return input.id;
      case "church.photos":
        existing<StoredChurch>("churches", input.id);
        saveGallery("church", input.id, input.gallery, make);
        return input.id;
      // Only the coordinates change, and none waits for review (TRA-150).
      case "candidate.coordinates":
        existing<StoredCandidate>("candidates", input.id);
        saveCoordinates("candidates", input.id, coordinateColumns(input.coordinates));
        return input.id;
      case "church.coordinates":
        existing<StoredChurch>("churches", input.id);
        saveCoordinates("churches", input.id, coordinateColumns(input.coordinates));
        return input.id;
      case "trip.like": return saveLike(accountId, "trip", input);
      case "destination.like": return saveLike(accountId, "destination", input);
      case "candidate.like": return saveLike(accountId, "candidate", input);
      case "church.like": return saveLike(accountId, "church", input);
    }
  }
  /**
   * Saves whether the account likes an item (TRA-31), and changes nothing else. Each account likes an item at most once,
   * so liking it again, as a save sent again after a lost response does, keeps its like, and removing a like it doesn't
   * have changes nothing.
   */
  function saveLike(accountId: string, kind: LikeKind, input: { id: string; liked: boolean }): string {
    const { table, column, items } = LIKES[kind];
    existing(items, input.id);
    if (input.liked) db.prepare(`INSERT INTO ${table}(${column}, accountId) VALUES(?, ?) ON CONFLICT DO NOTHING`).run(input.id, accountId);
    else db.prepare(`DELETE FROM ${table} WHERE ${column} = ? AND accountId = ?`).run(input.id, accountId);
    return input.id;
  }
  /**
   * The trip or destination a change applies to, found from the most specific saved item it names, so a browser can't
   * claim an item belongs to one it can open. `mutate` still checks that the item matches the rest, comparing a trip or
   * destination the change names with the saved item's before checking that it exists, so one the account can't open is
   * refused as a missing one is (TRA-190). A new item's save applies to the trip or destination it names until the item
   * is saved, and then, sent again, to the one it was saved in.
   */
  function mutationScope(input: Mutation): { trip: string | undefined } | { destination: string | undefined } {
    switch (input.type) {
      // Liking a trip, or a destination, idea or church, below, is a change to it, open to whoever can open it (TRA-31).
      case "trip.save": case "trip.delete": case "trip.image": case "trip.bestTime": case "trip.like": return { trip: tripOf("trips", input.id) };
      // Adding a saved destination to a trip is a change to the trip. `authorize` also checks the account can open the destination.
      case "trip.share": case "trip.unshare": case "trip.tag": case "trip.untag": case "stop.add": case "stop.visit": return { trip: tripOf("trips", input.tripId) };
      // An account's own trip order names every trip it can open, not one, so nothing places it; authorize lets each
      // account arrange its own, and mutate checks the trips it names (TRA-16).
      case "trip.order": return { trip: undefined };
      case "homeItem.save": return { trip: tripOf("home_items", input.id) ?? (input.create && tripOf("trips", input.tripId)) };
      case "homeItem.delete": return { trip: tripOf("home_items", input.id) };
      case "packingItem.save": return { trip: tripOf("packing_items", input.id) ?? (input.create && tripOf("trips", input.tripId)) };
      case "packingItem.pack": case "packingItem.delete": return { trip: tripOf("packing_items", input.id) };
      case "packingList.add": return { trip: tripOf("trips", input.tripId) };
      case "stop.move": case "stop.remove": return { trip: tripOf("trip_stops", input.id) };
      case "leg.save": case "leg.clear": case "leg.layoverPlan": return { trip: tripOf("legs", input.id) };
      // Changing a trip's stay there along with it is a change to that trip.
      case "destination.save":
        return input.stopId === undefined ? { destination: destinationOf("destinations", input.id) } : { trip: tripOf("trip_stops", input.stopId) };
      case "destination.churchVisibility": case "destination.entryRequirements": case "destination.healthSafety": case "destination.climate": case "destination.delete": return { destination: destinationOf("destinations", input.id) };
      // Creating a destination outside a trip changes no saved trip or destination, so nothing places it; authorize
      // lets an account create its own, as it does a new trip.
      case "destination.create": return { destination: undefined };
      case "church.save": return { destination: destinationOf("churches", input.id) ?? (input.create && destinationOf("destinations", input.destinationId)) };
      case "church.delete": return { destination: destinationOf("churches", input.id) };
      case "candidate.save": return { destination: destinationOf("candidates", input.id) ?? (input.create && destinationOf("destinations", input.destinationId)) };
      case "candidate.move": case "candidate.mustDo": case "candidate.delete": case "candidate.include": return { destination: destinationOf("candidates", input.id) };
      case "destination.photos": case "destination.like": return { destination: destinationOf("destinations", input.id) };
      case "candidate.photos": case "candidate.coordinates": case "candidate.like": return { destination: destinationOf("candidates", input.id) };
      case "church.photos": case "church.coordinates": case "church.like": return { destination: destinationOf("churches", input.id) };
    }
  }
  /**
   * Owners and the accounts they shared a trip with may change it and the destinations it visits; deleting a trip or
   * destination and changing who has a trip are for its owner. Each account puts its own trips in order (TRA-16).
   */
  function authorize(accountId: string, input: Mutation): void {
    if (addsOwnItem(input) || input.type === "trip.order") return;
    const scope = mutationScope(input);
    const role = "trip" in scope ? tripRole(accountId, scope.trip) : destinationRole(accountId, scope.destination);
    if (!role) throw new ValidationError(NOT_AVAILABLE);
    // A saved destination joins a trip only when the account can open it, as Add destination offers it (TRA-142).
    if (input.type === "stop.visit" && !destinationRole(accountId, input.destinationId)) throw new ValidationError(NOT_AVAILABLE);
    const ownerOnly = OWNER_ONLY[input.type];
    if (ownerOnly && role !== "owner") throw new ValidationError(ownerOnly);
  }
  /** A new trip, or a destination created outside a trip: each belongs to the account that creates it, and changes no saved trip or destination. */
  function addsOwnItem(input: Mutation): boolean {
    return (input.type === "trip.save" && input.create === true && !tripOf("trips", input.id)) || input.type === "destination.create";
  }
  /** Runs `work` in one immediate transaction, committing only when it returns. */
  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      // SQLite has already rolled back after some failures, such as a full disk, and a second ROLLBACK would throw
      // and hide the real error.
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Makes one checked change inside the caller's transaction, and works out again the dates of a trip it reschedules. */
  function execute(accountId: string, valid: Mutation, make: Make): string | undefined {
    let scheduleTrip: string | undefined;
    if (valid.type === "trip.save" && valid.startDate !== undefined) {
      // A new trip's start, or a changed one, sets its dates.
      if (db.prepare("SELECT startDate FROM trips WHERE id = ?").get(valid.id)?.startDate !== valid.startDate) scheduleTrip = valid.id;
    } else if (valid.type === "destination.save") {
      if (valid.stopId !== undefined && valid.nights !== undefined) {
        const stop = db.prepare("SELECT tripId, nights FROM trip_stops WHERE id = ?").get(valid.stopId);
        if (stop && stop.nights !== valid.nights) scheduleTrip = stop.tripId as string;
      }
    } else if (valid.type === "stop.add" || valid.type === "stop.visit") {
      scheduleTrip = valid.tripId;
    } else if (valid.type === "stop.remove" || valid.type === "stop.move") {
      scheduleTrip = existing<TripStop>("trip_stops", valid.id).tripId;
    } else if (valid.type === "leg.save" && valid.travelNights !== undefined) {
      // A connection's nights spent traveling move its trip's later dates (TRA-185). Clearing one works them out itself.
      const leg = db.prepare("SELECT tripId, travelNights FROM legs WHERE id = ?").get(valid.id);
      if (leg && leg.travelNights !== valid.travelNights) scheduleTrip = leg.tripId as string;
    }
    const id = mutate(accountId, valid, make);
    if (scheduleTrip) refreshDates(scheduleTrip);
    return id;
  }
  /** `accountId` is the signed-in account from the server's session, never anything the browser sent. */
  function applyMutation(accountId: string, input: unknown): { id?: string } {
    const valid = validate(input);
    return transaction(() => {
      authorize(accountId, valid);
      const id = execute(accountId, valid, LIVE);
      return id ? { id } : {};
    });
  }

  /*
   * ChatGPT and Claude (TRA-115). An AI connection reads every trip, destination and account, whoever owns them, but
   * never an account's Google subject, a session, or the AI integration's own credentials. It changes nothing itself:
   * it proposes changes, which Travel's designated owner approves or rejects on Travel's own page. Approving makes them
   * as the owner, through the planner's own rules, without the owner and sharing checks that limit what each signed-in
   * account may change; `applyMutation` keeps those for everyone.
   */

  /** Whether an account is Travel's designated owner, who alone connects AI assistants and decides their proposals. */
  function isAiOwner(accountId: string): boolean {
    return accountId === designatedOwnerId;
  }
  /** Every authorized account: its email, its Google name, whether it has signed in, and which is the designated owner. */
  function aiAccounts() {
    return db.prepare("SELECT email, name, googleSubject IS NOT NULL AS signedIn FROM accounts ORDER BY email").all()
      .map((row) => ({ email: row.email as string, name: row.name as string | null, hasSignedIn: row.signedIn === 1, designatedOwner: row.email === owner }));
  }
  /** Every trip, with its owner, who it is shared with, and its stays in route order. */
  function aiTrips() {
    const stops = readStops(null);
    const cities = new Map(db.prepare("SELECT id, city FROM destinations").all().map((row) => [row.id as string, row.city as string]));
    return readTrips(null).map((trip) => ({
      ...trip, ...tripMembers(trip.id),
      stops: stops.filter((stop) => stop.tripId === trip.id)
        .map((stop) => ({ id: stop.id, destinationId: stop.destinationId, city: cities.get(stop.destinationId)!, stay: stop.stay, nights: stop.nights, arrivalDate: stop.arrivalDate, departureDate: stop.departureDate })),
    }));
  }
  /** One trip with everything its page has, and its budget. Undefined when there is no such trip. */
  function aiTrip(tripId: string) {
    if (!tripOf("trips", tripId)) return undefined;
    const stops = readStops([tripId]);
    const destinationIds = [...new Set(stops.map((stop) => stop.destinationId))];
    const data: Snapshot = { trips: readTrips([tripId]), stops, destinations: readDestinations(destinationIds), legs: readLegs([tripId]), candidates: readCandidates(destinationIds), churches: readChurches(destinationIds), homeItems: readHomeItems([tripId]), packingItems: readPackingItems([tripId]), tags: [], likes: NO_LIKES };
    return { trip: data.trips[0], ...tripMembers(tripId), stops, travel: data.legs, atHome: data.homeItems, packing: data.packingItems, destinations: data.destinations, ideas: data.candidates, churches: data.churches, budget: calculateBudget(data, tripId) };
  }
  /** Each trip's stays at the given destinations, or at every destination, with the trip's name. */
  function visitsOf(destinationIds: readonly string[] | null) {
    const [where, args] = among("trip_stops.destinationId", destinationIds);
    return db.prepare(`SELECT trip_stops.destinationId, trip_stops.id AS stopId, trip_stops.tripId, trips.name AS tripName, trip_stops.nights, trip_stops.arrivalDate, trip_stops.departureDate
      FROM trip_stops JOIN trips ON trips.id = trip_stops.tripId${where} ORDER BY trips.createdAt DESC, trips.id, trip_stops.position`).all(...args).map((row) => ({ ...row }));
  }
  /** Every destination, with its owner, the trips that stay there, and how many ideas and churches it has. */
  function aiDestinations() {
    const owners = new Map(db.prepare("SELECT destinations.id, accounts.email, accounts.name FROM destinations JOIN accounts ON accounts.id = destinations.ownerId").all().map((row) => [row.id as string, member(row)]));
    const visits = visitsOf(null);
    const ideas = db.prepare("SELECT destinationId, category, count(*) AS count FROM candidates GROUP BY destinationId, category").all();
    const churches = db.prepare("SELECT destinationId, count(*) AS count FROM churches GROUP BY destinationId").all();
    const count = (rows: Record<string, unknown>[], id: string, category?: Category) => Number(rows.find((row) => row.destinationId === id && (category === undefined || row.category === category))?.count ?? 0);
    return db.prepare("SELECT id, city FROM destinations ORDER BY city COLLATE NOCASE, id").all().map((row) => {
      const id = row.id as string;
      return { id, city: row.city as string, owner: owners.get(id)!, visits: visits.filter((visit) => visit.destinationId === id),
        hotels: count(ideas, id, "hotels"), activities: count(ideas, id, "activities"), restaurants: count(ideas, id, "restaurants"), churches: count(churches, id) };
    });
  }
  /** One destination with everything its page has, and every trip's stay there. Undefined when there is no such destination. */
  function aiDestination(destinationId: string) {
    const [destination] = readDestinations([destinationId]);
    if (!destination) return undefined;
    const owner = member(db.prepare("SELECT accounts.email, accounts.name FROM destinations JOIN accounts ON accounts.id = destinations.ownerId WHERE destinations.id = ?").get(destinationId)!);
    return { destination, owner, visits: visitsOf([destinationId]), ideas: readCandidates([destinationId]), churches: readChurches([destinationId]) };
  }
  /**
   * One of a destination's, idea's or church's photos, by its ID, or a trip's headline image, by its version (TRA-174).
   * Undefined when there is no such photo.
   */
  function aiPhoto(kind: "trip" | "destination" | "idea" | "church", ownerId: string, photoId: string): StoredImage | undefined {
    const [table, column, key] = { trip: ["trip_images", "tripId", "version"], destination: ["destination_images", "destinationId", "id"], idea: ["candidate_images", "candidateId", "id"], church: ["church_images", "churchId", "id"] }[kind];
    const row = db.prepare(`SELECT version, data FROM ${table} WHERE ${column} = ? AND ${key} = ?`).get(ownerId, photoId);
    return row ? { version: row.version as string, data: new Uint8Array(row.data as Uint8Array) } : undefined;
  }

  /** Every row of Travel's own data, which a proposal's effects are worked out from: no photo bytes or Google subjects. */
  function readTables(): Tables {
    return Object.fromEntries(DATA_TABLES.map((table) => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string; pk: number }[];
      const key = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
      const read = columns.map((column) => column.name).filter((name) => !UNREAD_COLUMNS[table].includes(name));
      const rows = db.prepare(`SELECT ${read.join(", ")} FROM ${table}`).all().map((row) => ({ ...row }) as Row);
      return [table, new Map(rows.map((row) => [JSON.stringify(key.map((column) => row[column])), row]))];
    })) as Tables;
  }
  /** The IDs and time a proposal gives the rows it adds: the same every time it runs, so approving it makes exactly the rows it previewed. */
  function replay(proposalId: string, createdAt: number): Make {
    let count = 0;
    return {
      id: () => {
        const bytes = createHash("sha256").update(`${proposalId}/${count++}`).digest().subarray(0, 16);
        bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
        bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 9562 variant
        const hex = bytes.toString("hex");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      },
      now: () => new Date(createdAt).toISOString(),
    };
  }
  /**
   * Places an AI change as `authorize` places a signed-in account's, refusing one that names no saved trip or
   * destination, but whoever owns it. An item or photo a change adds must be new: a proposal never changes a saved item
   * it says it adds, as an editor's repeated save does.
   */
  function placeAiChange(change: Mutation): void {
    if ("create" in change && change.create) {
      const table = ({ "trip.save": "trips", "homeItem.save": "home_items", "packingItem.save": "packing_items", "church.save": "churches", "candidate.save": "candidates" } as const)[change.type];
      if (db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(change.id)) throw new ValidationError("This id is already a saved item's. Leave out create to change it, or give the new item a new UUID.");
    }
    // The packing items an add proposes are all new: a proposal never adds an item that is already saved (TRA-18).
    if (change.type === "packingList.add") {
      const saved = db.prepare("SELECT 1 FROM packing_items WHERE id = ?");
      if (change.items.some((item) => saved.get(item.id))) throw new ValidationError("A new packing item's id is already a saved item's. Give each new item a new UUID.");
    }
    if (change.type === "destination.photos" || change.type === "candidate.photos" || change.type === "church.photos") {
      const saved = db.prepare(`SELECT 1 FROM ${PHOTO_CHANGES[change.type]} WHERE lower(id) = lower(?)`);
      if (change.gallery.add.some((photo) => saved.get(photo.id))) throw new ValidationError("A new photo's id is already a saved photo's. Give each new photo a new UUID.");
    }
    if (addsOwnItem(change)) return;
    const scope = mutationScope(change);
    if (("trip" in scope ? scope.trip : scope.destination) === undefined) throw new ValidationError("This item doesn't exist. Read Travel again for current IDs.");
  }
  /**
   * Makes a proposal's changes in order, as the designated owner, inside the caller's transaction, with the IDs and
   * time the proposal gives new rows. Returns what each change did to Travel's data, and how the owner sees it.
   */
  function runAiChanges(proposalId: string, createdAt: number, changes: Mutation[]): { effects: Effect[][]; preview: PreviewChange[] } {
    const make = replay(proposalId, createdAt);
    let before = readTables();
    const effects: Effect[][] = [];
    const preview: PreviewChange[] = [];
    changes.forEach((change, index) => numbered(index, () => {
      placeAiChange(change);
      execute(designatedOwnerId, change, make);
      const after = readTables();
      effects.push(effectsBetween(before, after));
      preview.push(previewChange(change, effects[index], before, after));
      before = after;
    }));
    return { effects, preview };
  }
  type StoredProposal = { id: string; summary: string; changesJson: string; previewJson: string; effectsJson: string; createdAt: number; expiresAt: number; status: "pending" | "applied" | "rejected" | "failed"; decidedAt: number | null; error: string | null; platform: AiPlatform };
  /** What an approval must name: a digest of everything the proposal holds, which can't change once it is made. */
  function proposalDigest(row: StoredProposal): string {
    return createHash("sha256").update(JSON.stringify([row.id, row.summary, row.changesJson, row.previewJson, row.effectsJson, row.createdAt, row.expiresAt])).digest("base64url");
  }
  function proposalOf(row: StoredProposal, now: number): AiProposal {
    return {
      id: row.id, platform: row.platform, summary: row.summary, preview: JSON.parse(row.previewJson) as PreviewChange[],
      status: row.status === "pending" && row.expiresAt <= now ? "expired" : row.status,
      createdAt: row.createdAt, expiresAt: row.expiresAt, decidedAt: row.decidedAt, error: row.error, digest: proposalDigest(row),
    };
  }
  const PROPOSALS = "SELECT ai_proposals.*, ai_connections.platform FROM ai_proposals JOIN ai_connections ON ai_connections.id = ai_proposals.connectionId";
  /**
   * Records the changes an AI connection proposes, for the designated owner to approve within a day. Each change is
   * checked by the planner's rules, in order, by making them all and undoing them, so the preview shows exactly what
   * approving makes. A change may name an item an earlier one adds. `photos` holds the photos its changes add, by their
   * IDs, downloaded and prepared by Travel (TRA-122); they are kept beside the proposal, never in its changes. Nothing in
   * Travel changes until approval.
   */
  function proposeAiChanges(connectionId: string, input: Input, photos: ReadonlyMap<string, PreparedImage>, now: number): AiProposal {
    checkAiProposal(input);
    const { summary, changes: proposed } = proposalChanges(input);
    const changes = proposed.map((change, index) => numbered(index, () => aiChange(change, photos)));
    const id = randomUUID();
    db.exec("BEGIN IMMEDIATE");
    let rehearsal: { effects: Effect[][]; preview: PreviewChange[] };
    try {
      rehearsal = runAiChanges(id, now, changes);
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
    transaction(() => {
      // New photos are kept only for proposals that can still be approved, so expired ones' photos go first.
      sweepProposalPhotos(now);
      db.prepare("INSERT INTO ai_proposals(id, connectionId, summary, changesJson, previewJson, effectsJson, createdAt, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, connectionId, summary, JSON.stringify(changes.map(recorded)), JSON.stringify(rehearsal.preview), JSON.stringify(rehearsal.effects), now, now + PROPOSAL_MS);
      const keep = db.prepare("INSERT INTO ai_proposal_photos(proposalId, id, data, thumbnail, large, photoWidth, largeWidth) VALUES(?, ?, ?, ?, ?, ?, ?)");
      for (const photo of changes.flatMap(addedPhotos)) keep.run(id, photo.id, photo.data, photo.thumbnail, ...largeColumns(photo.large));
    });
    return proposalOf(db.prepare(`${PROPOSALS} WHERE ai_proposals.id = ?`).get(id) as unknown as StoredProposal, now);
  }
  /** Deletes the photos of proposals no one can approve now: decided ones, which made them or never will, and expired ones. */
  function sweepProposalPhotos(now: number): void {
    db.prepare("DELETE FROM ai_proposal_photos WHERE proposalId IN (SELECT id FROM ai_proposals WHERE status != 'pending' OR expiresAt <= ?)").run(now);
  }
  /**
   * The photos a proposal adds, by their IDs, with their thumbnails and large versions. A photo proposed before thumbnails
   * (TRA-89) has none, so it is left out, and approving its proposal fails, asking for the photos to be proposed again. A
   * photo proposed before large versions (TRA-154) has none, and is saved without one.
   */
  function proposalPhotos(proposalId: string): Map<string, PreparedImage> {
    return new Map(db.prepare("SELECT id, data, thumbnail, large, photoWidth, largeWidth FROM ai_proposal_photos WHERE proposalId = ? AND thumbnail IS NOT NULL").all(proposalId)
      .map((row) => [row.id as string, { data: new Uint8Array(row.data as Uint8Array), thumbnail: new Uint8Array(row.thumbnail as Uint8Array), large: storedLarge(row) }]));
  }
  /**
   * A photo the designated owner sees while deciding a proposal (TRA-122): one it adds, a saved photo it changes or
   * deletes, or, by its version, a trip's saved headline image it replaces or removes (TRA-174). Undefined for anyone
   * else, once the proposal is decided or expired, and for any photo it doesn't change.
   */
  function getAiProposalPhoto(accountId: string, proposalId: string, photoId: string, now: number): StoredImage | undefined {
    if (getAiProposal(accountId, proposalId, now)?.status !== "pending") return undefined;
    const added = db.prepare("SELECT data FROM ai_proposal_photos WHERE proposalId = ? AND id = ?").get(proposalId, photoId);
    if (added) return { version: photoId, data: new Uint8Array(added.data as Uint8Array) };
    const effects = (JSON.parse(db.prepare("SELECT effectsJson FROM ai_proposals WHERE id = ?").get(proposalId)!.effectsJson as string) as Effect[][]).flat();
    const photo = effects.find((effect) => PHOTO_TABLES.includes(effect.table) && effect.key === JSON.stringify([photoId]));
    const headline = effects.find((effect) => effect.table === "trip_images" && effect.before?.version === photoId);
    const row = photo ? db.prepare(`SELECT version, data FROM ${photo.table} WHERE id = ?`).get(photoId)
      : headline && db.prepare("SELECT version, data FROM trip_images WHERE tripId = ? AND version = ?").get((JSON.parse(headline.key) as string[])[0], photoId);
    return row ? { version: row.version as string, data: new Uint8Array(row.data as Uint8Array) } : undefined;
  }
  /** A proposal and what has become of it. Undefined when there is no such proposal, or the account isn't the designated owner. */
  function getAiProposal(accountId: string, proposalId: string, now: number): AiProposal | undefined {
    if (!isAiOwner(accountId)) return undefined;
    const row = db.prepare(`${PROPOSALS} WHERE ai_proposals.id = ?`).get(proposalId);
    return row ? proposalOf(row as unknown as StoredProposal, now) : undefined;
  }
  /**
   * The designated owner's decision on a proposal. `digest` must be the one the owner was shown, so a decision applies
   * only to the proposal as shown. Rejecting changes nothing in Travel. Approving makes every change and records the
   * approval in one transaction, and only when they make exactly the rows previewed; when they don't, or the planner
   * refuses one, nothing changes and the proposal fails with the reason. A proposal is decided once.
   */
  function decideAiProposal(accountId: string, proposalId: string, digest: string, approve: boolean, now: number): AiProposal {
    const proposal = getAiProposal(accountId, proposalId, now);
    if (!proposal) throw new ValidationError("This proposal doesn't exist.");
    if (proposal.digest !== digest) throw new ValidationError("This isn't the proposal you were shown. Reload the page, review it, and decide again.");
    if (proposal.status === "expired") throw new ValidationError("This proposal has expired. Ask the assistant to propose the changes again.");
    if (proposal.status !== "pending") throw new ValidationError("This proposal has already been decided.");
    const stored = db.prepare("SELECT changesJson, effectsJson, createdAt FROM ai_proposals WHERE id = ?").get(proposalId)!;
    try {
      transaction(() => {
        // Only the first decision finds the proposal pending, even when two arrive at once.
        const decided = db.prepare("UPDATE ai_proposals SET status = ?, decidedAt = ? WHERE id = ? AND status = 'pending' AND expiresAt > ?").run(approve ? "applied" : "rejected", now, proposalId, now);
        if (decided.changes !== 1) throw new ValidationError("This proposal has already been decided, or has expired.");
        if (!approve) return;
        const photos = proposalPhotos(proposalId);
        const changes = (JSON.parse(stored.changesJson as string) as unknown[]).map((change, index) => numbered(index, () => aiChange(change, photos)));
        const { effects } = runAiChanges(proposalId, stored.createdAt as number, changes);
        if (JSON.stringify(effects) !== stored.effectsJson) {
          throw new ValidationError("Travel has changed since this was proposed, so approving it would no longer make exactly the changes shown. Ask the assistant to propose them again.");
        }
      });
    } catch (error) {
      // A refused approval fails for good, since trying again can't succeed; anything else, such as a full disk, leaves
      // the proposal, with its photos, to approve again. Either way nothing in Travel changed.
      if (!approve || !isValidationError(error)) throw error;
      db.prepare("UPDATE ai_proposals SET status = 'failed', decidedAt = ?, error = ? WHERE id = ? AND status = 'pending'").run(now, error.message, proposalId);
    }
    // A decided proposal's photos are in Travel now, or never will be.
    sweepProposalPhotos(now);
    return getAiProposal(accountId, proposalId, now)!;
  }
  /** The designated owner's live AI connections and the latest proposals. Undefined for any other account. */
  function aiOverview(accountId: string, now: number): { connections: AiConnection[]; proposals: AiProposal[] } | undefined {
    if (!isAiOwner(accountId)) return undefined;
    return {
      connections: db.prepare("SELECT id, platform, connectedAt, lastUsedAt FROM ai_connections WHERE accountId = ? AND refreshExpiresAt > ? ORDER BY connectedAt DESC, id")
        .all(accountId, now).map((row) => ({ ...row }) as unknown as AiConnection),
      proposals: db.prepare(`${PROPOSALS} ORDER BY ai_proposals.createdAt DESC, ai_proposals.id LIMIT 50`).all().map((row) => proposalOf(row as unknown as StoredProposal, now)),
    };
  }

  /**
   * Registers an assistant's OAuth client (RFC 7591), which grants nothing until the designated owner allows it. Only
   * Claude's and ChatGPT's own callbacks can be registered. A registration never allowed is removed after a day, and at
   * most 100 wait at once, so registering can't fill the database.
   */
  function registerAiClient(input: unknown, now: number): { clientId: string; redirectUris: string[] } {
    const redirectUris = input && typeof input === "object" && !Array.isArray(input) ? (input as Input).redirect_uris : undefined;
    if (!Array.isArray(redirectUris) || redirectUris.length < 1 || redirectUris.length > 5 || !redirectUris.every((uri) => typeof uri === "string" && aiPlatform(uri))) {
      throw new ValidationError("Travel connects only to Claude and ChatGPT, through their own OAuth callbacks.");
    }
    return transaction(() => {
      db.prepare("DELETE FROM ai_clients WHERE registeredAt <= ? AND id NOT IN (SELECT clientId FROM ai_connections) AND id NOT IN (SELECT clientId FROM ai_authorization_codes)").run(now - DAY_MS);
      if (Number(db.prepare("SELECT count(*) AS count FROM ai_clients WHERE id NOT IN (SELECT clientId FROM ai_connections)").get()!.count) >= 100) {
        throw new ValidationError("Too many connections are waiting to be allowed. Try again tomorrow.");
      }
      const clientId = randomUUID();
      db.prepare("INSERT INTO ai_clients(id, redirectUrisJson, registeredAt) VALUES(?, ?, ?)").run(clientId, JSON.stringify(redirectUris), now);
      return { clientId, redirectUris: redirectUris as string[] };
    });
  }
  /** The assistant a registered client is, when it registered this callback. Undefined otherwise. */
  function aiClientPlatform(clientId: string, redirectUri: string): AiPlatform | undefined {
    const row = db.prepare("SELECT redirectUrisJson FROM ai_clients WHERE id = ?").get(clientId);
    if (!row || !(JSON.parse(row.redirectUrisJson as string) as string[]).includes(redirectUri)) return undefined;
    return aiPlatform(redirectUri);
  }
  /** The code a client exchanges for its connection's tokens, once the designated owner allows it. The code works once, for ten minutes. */
  function allowAiConnection(accountId: string, request: { clientId: string; redirectUri: string; codeChallenge: string }, now: number): string {
    if (!isAiOwner(accountId)) throw new ValidationError("Only Travel's owner can connect AI assistants.");
    if (!aiClientPlatform(request.clientId, request.redirectUri)) throw new ValidationError("This connection request isn't from Claude or ChatGPT.");
    if (!isPkceChallenge(request.codeChallenge)) throw new ValidationError("This connection request has no valid code challenge.");
    const code = randomBytes(32).toString("base64url");
    db.prepare("DELETE FROM ai_authorization_codes WHERE expiresAt <= ?").run(now);
    db.prepare("INSERT INTO ai_authorization_codes(codeHash, clientId, accountId, redirectUri, codeChallenge, expiresAt) VALUES(?, ?, ?, ?, ?, ?)")
      .run(tokenHash(code), request.clientId, accountId, request.redirectUri, request.codeChallenge, now + AUTHORIZATION_CODE_MS);
    return code;
  }
  type AiTokens = { accessToken: string; refreshToken: string; expiresIn: number };
  function newTokens(): AiTokens {
    return { accessToken: randomBytes(32).toString("base64url"), refreshToken: randomBytes(32).toString("base64url"), expiresIn: ACCESS_TOKEN_MS / 1000 };
  }
  /**
   * Exchanges an authorization code for a new connection's tokens. The code works once, whatever comes of it.
   * Undefined when the code is unknown or expired, or the client, callback or PKCE verifier doesn't match it.
   */
  function exchangeAiCode(input: { code: string; clientId: string; redirectUri: string; codeVerifier: string }, now: number): AiTokens | undefined {
    return transaction(() => {
      const hash = tokenHash(input.code);
      const code = db.prepare("SELECT * FROM ai_authorization_codes WHERE codeHash = ?").get(hash);
      db.prepare("DELETE FROM ai_authorization_codes WHERE codeHash = ?").run(hash);
      if (!code || (code.expiresAt as number) <= now || code.clientId !== input.clientId || code.redirectUri !== input.redirectUri || !isAiOwner(code.accountId as string) || !pkceMatches(input.codeVerifier, code.codeChallenge as string)) return undefined;
      // Connections unused for thirty days are swept on the way, with their proposals.
      db.prepare("DELETE FROM ai_connections WHERE refreshExpiresAt <= ?").run(now);
      const tokens = newTokens();
      db.prepare("INSERT INTO ai_connections(id, clientId, accountId, platform, connectedAt, lastUsedAt, accessTokenHash, accessExpiresAt, refreshTokenHash, refreshExpiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), input.clientId, designatedOwnerId, aiPlatform(input.redirectUri)!, now, now, tokenHash(tokens.accessToken), now + ACCESS_TOKEN_MS, tokenHash(tokens.refreshToken), now + CONNECTION_MS);
      return tokens;
    });
  }
  /**
   * New tokens for a connection, from the refresh token it was last given, which then stops working. Undefined when the
   * token is unknown, used, expired or revoked, or isn't this client's.
   */
  function refreshAiTokens(input: { refreshToken: string; clientId: string }, now: number): AiTokens | undefined {
    return transaction(() => {
      const connection = db.prepare("SELECT id FROM ai_connections WHERE refreshTokenHash = ? AND refreshExpiresAt > ? AND clientId = ? AND accountId = ?")
        .get(tokenHash(input.refreshToken), now, input.clientId, designatedOwnerId);
      if (!connection) return undefined;
      const tokens = newTokens();
      db.prepare("UPDATE ai_connections SET accessTokenHash = ?, accessExpiresAt = ?, refreshTokenHash = ?, refreshExpiresAt = ?, lastUsedAt = ? WHERE id = ?")
        .run(tokenHash(tokens.accessToken), now + ACCESS_TOKEN_MS, tokenHash(tokens.refreshToken), now + CONNECTION_MS, now, connection.id);
      return tokens;
    });
  }
  /** The connection an access token belongs to. Undefined when the token is unknown, expired or revoked, or isn't the designated owner's. */
  function readAiConnection(accessToken: string, now: number): { id: string; accountId: string; platform: AiPlatform } | undefined {
    const row = db.prepare("SELECT id, accountId, platform FROM ai_connections WHERE accessTokenHash = ? AND accessExpiresAt > ? AND accountId = ?").get(tokenHash(accessToken), now, designatedOwnerId);
    return row ? { id: row.id as string, accountId: row.accountId as string, platform: row.platform as AiPlatform } : undefined;
  }
  /** Ends a connection at once: its tokens stop working, and its proposals go with it, so none can be approved. */
  function revokeAiConnection(accountId: string, connectionId: string): void {
    if (!isAiOwner(accountId)) throw new ValidationError("Only Travel's owner can manage AI connections.");
    db.prepare("DELETE FROM ai_connections WHERE id = ?").run(connectionId);
  }

  // Declared, not assigned, because the startup transaction above already authorizes the owner.
  function account(row: Record<string, unknown>): AuthorizedAccount {
    return { id: row.id as string, email: row.email as string, name: row.name as string | null };
  }
  function authorizeAccount(email: string, make: Make = LIVE): AuthorizedAccount {
    const address = emailAddress(email);
    db.prepare("INSERT INTO accounts(id, email, authorizedAt) VALUES(?, ?, ?) ON CONFLICT(email) DO NOTHING").run(make.id(), address, make.now());
    return account(db.prepare("SELECT id, email, name FROM accounts WHERE email = ?").get(address)!);
  }
  function getAccountByGoogleSubject(subject: string): AuthorizedAccount | undefined {
    const row = db.prepare("SELECT id, email, name FROM accounts WHERE googleSubject = ?").get(subject);
    return row ? account(row) : undefined;
  }
  function authorizeGoogleSignIn(identity: GoogleIdentity): AuthorizedAccount | undefined {
    if (!identity.emailVerified || !identity.subject) return undefined;
    // A verified email claims its authorization once. Later sign-ins match the stable subject,
    // so an address reassigned to a different Google account never inherits access.
    db.prepare("UPDATE accounts SET googleSubject = ? WHERE email = ? AND googleSubject IS NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE googleSubject = ?)")
      .run(identity.subject, normalizeEmail(identity.email), identity.subject);
    db.prepare("UPDATE accounts SET name = ? WHERE googleSubject = ?").run(identity.name, identity.subject);
    return getAccountByGoogleSubject(identity.subject);
  }

  const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
  /** Starts a session and returns the token for the browser's cookie. Expired sessions are swept on the way. */
  function createSession(accountId: string, now: number): string {
    db.prepare("DELETE FROM sessions WHERE expiresAt <= ?").run(now);
    const token = randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO sessions(tokenHash, accountId, expiresAt) VALUES(?, ?, ?)").run(tokenHash(token), accountId, now + SESSION_MS);
    return token;
  }
  /** The account a session token belongs to, or undefined when it is unknown, expired or signed out. */
  function readSession(token: string, now: number): AuthorizedAccount | undefined {
    const hash = tokenHash(token);
    const row = db.prepare("SELECT accounts.id, accounts.email, accounts.name, sessions.expiresAt FROM sessions JOIN accounts ON accounts.id = sessions.accountId WHERE sessions.tokenHash = ?").get(hash);
    if (!row) return undefined;
    const expiresAt = row.expiresAt as number;
    if (expiresAt <= now) {
      db.prepare("DELETE FROM sessions WHERE tokenHash = ?").run(hash);
      return undefined;
    }
    // Thirty days from last use, written at most once a day so reading a trip isn't a write.
    if (expiresAt - now <= SESSION_MS - DAY_MS) db.prepare("UPDATE sessions SET expiresAt = ? WHERE tokenHash = ?").run(now + SESSION_MS, hash);
    return account(row);
  }
  function deleteSession(token: string): void {
    db.prepare("DELETE FROM sessions WHERE tokenHash = ?").run(tokenHash(token));
  }

  // getSnapshot reads everything, for checks and tests. Everything the app shows or changes takes the signed-in account,
  // or an AI connection of the designated owner's.
  return {
    getSnapshot, getHomeOverview, getTripSnapshot, getDestinationsOverview, getDestinationSnapshot, getAccessOverview, getTripName, getStopName, getDestinationName, checkHealth, getTripImage, getDestinationImage, getDestinationPhoto, getCandidatePhoto, getChurchPhoto, getDestinationThumbnail, getCandidateThumbnail, getChurchThumbnail, getTripLargeImage, getDestinationLargePhoto, getCandidateLargePhoto, getChurchLargePhoto, applyMutation, authorizeAccount, getAccountByGoogleSubject, authorizeGoogleSignIn, createSession, readSession, deleteSession,
    isAiOwner, aiAccounts, aiTrips, aiTrip, aiDestinations, aiDestination, aiPhoto, proposeAiChanges, getAiProposal, getAiProposalPhoto, decideAiProposal, aiOverview,
    registerAiClient, aiClientPlatform, allowAiConnection, exchangeAiCode, refreshAiTokens, readAiConnection, revokeAiConnection,
    close: () => db.close(),
  };
}

/** The Google account authorized during initial setup. src/instrumentation.ts checks it as the server starts. */
export function ownerEmail(): string {
  try { return emailAddress(process.env.TRAVEL_OWNER_EMAIL ?? ""); }
  catch { throw new Error("TRAVEL_OWNER_EMAIL must be the email address of the Google account authorized during initial setup."); }
}

type Store = ReturnType<typeof createStore>;
const globalStore = globalThis as typeof globalThis & { travelStore?: Store };
function defaultStore(): Store {
  if (!globalStore.travelStore) {
    const configuredPath = process.env.TRAVEL_DATABASE_PATH?.trim();
    if (process.env.NODE_ENV === "production" && !configuredPath) {
      throw new Error("TRAVEL_DATABASE_PATH must point to persistent storage in production.");
    }
    const owner = ownerEmail();
    globalStore.travelStore = createStore(configuredPath || resolve(process.cwd(), "data", "travel.sqlite"), owner);
  }
  return globalStore.travelStore;
}
// Each takes the signed-in account's ID from the server's session, and sees only that account's trips and destinations.
export function getTripImage(accountId: string, tripId: string): StoredImage | undefined {
  return defaultStore().getTripImage(accountId, tripId);
}
export function getDestinationImage(accountId: string, id: string): StoredImage | undefined {
  return defaultStore().getDestinationImage(accountId, id);
}
export function getDestinationPhoto(accountId: string, destinationId: string, imageId: string): StoredImage | undefined {
  return defaultStore().getDestinationPhoto(accountId, destinationId, imageId);
}
export function getCandidatePhoto(accountId: string, candidateId: string, imageId: string): StoredImage | undefined {
  return defaultStore().getCandidatePhoto(accountId, candidateId, imageId);
}
export function getChurchPhoto(accountId: string, churchId: string, imageId: string): StoredImage | undefined {
  return defaultStore().getChurchPhoto(accountId, churchId, imageId);
}
export function getDestinationThumbnail(accountId: string, destinationId: string, imageId: string): StoredThumbnail | undefined {
  return defaultStore().getDestinationThumbnail(accountId, destinationId, imageId);
}
export function getCandidateThumbnail(accountId: string, candidateId: string, imageId: string): StoredThumbnail | undefined {
  return defaultStore().getCandidateThumbnail(accountId, candidateId, imageId);
}
export function getChurchThumbnail(accountId: string, churchId: string, imageId: string): StoredThumbnail | undefined {
  return defaultStore().getChurchThumbnail(accountId, churchId, imageId);
}
export function getTripLargeImage(accountId: string, tripId: string): StoredImage | undefined {
  return defaultStore().getTripLargeImage(accountId, tripId);
}
export function getDestinationLargePhoto(accountId: string, destinationId: string, imageId: string): StoredImage | undefined {
  return defaultStore().getDestinationLargePhoto(accountId, destinationId, imageId);
}
export function getCandidateLargePhoto(accountId: string, candidateId: string, imageId: string): StoredImage | undefined {
  return defaultStore().getCandidateLargePhoto(accountId, candidateId, imageId);
}
export function getChurchLargePhoto(accountId: string, churchId: string, imageId: string): StoredImage | undefined {
  return defaultStore().getChurchLargePhoto(accountId, churchId, imageId);
}
export function applyMutation(accountId: string, input: unknown): { id?: string } {
  return defaultStore().applyMutation(accountId, input);
}
export function getTripSnapshot(accountId: string, tripId: string, stopId?: string) { return defaultStore().getTripSnapshot(accountId, tripId, stopId); }
export function getHomeOverview(accountId: string) { return defaultStore().getHomeOverview(accountId); }
export function getDestinationsOverview(accountId: string) { return defaultStore().getDestinationsOverview(accountId); }
export function getDestinationSnapshot(accountId: string, destinationId: string) { return defaultStore().getDestinationSnapshot(accountId, destinationId); }
export function getAccessOverview(accountId: string) { return defaultStore().getAccessOverview(accountId); }
export function getTripName(accountId: string, id: string) { return defaultStore().getTripName(accountId, id); }
export function getStopName(accountId: string, tripId: string, stopId: string) { return defaultStore().getStopName(accountId, tripId, stopId); }
export function getDestinationName(accountId: string, destinationId: string) { return defaultStore().getDestinationName(accountId, destinationId); }
export function checkHealth(): void { defaultStore().checkHealth(); }
export function authorizeGoogleSignIn(identity: GoogleIdentity) { return defaultStore().authorizeGoogleSignIn(identity); }
export function createSession(accountId: string) { return defaultStore().createSession(accountId, Date.now()); }
export function readSession(token: string) { return defaultStore().readSession(token, Date.now()); }
export function deleteSession(token: string) { defaultStore().deleteSession(token); }

// ChatGPT and Claude (TRA-115). Pages and actions pass the signed-in account; the MCP endpoint reads as a connection of
// the designated owner's, which `readAiConnection` found from its access token.
export function isAiOwner(accountId: string) { return defaultStore().isAiOwner(accountId); }
export function aiAccounts() { return defaultStore().aiAccounts(); }
export function aiTrips() { return defaultStore().aiTrips(); }
export function aiTrip(tripId: string) { return defaultStore().aiTrip(tripId); }
export function aiDestinations() { return defaultStore().aiDestinations(); }
export function aiDestination(destinationId: string) { return defaultStore().aiDestination(destinationId); }
export function aiPhoto(kind: "trip" | "destination" | "idea" | "church", ownerId: string, photoId: string) { return defaultStore().aiPhoto(kind, ownerId, photoId); }
export function proposeAiChanges(connectionId: string, input: Record<string, unknown>, photos: ReadonlyMap<string, PreparedImage>) { return defaultStore().proposeAiChanges(connectionId, input, photos, Date.now()); }
export function getAiProposalPhoto(accountId: string, proposalId: string, photoId: string) { return defaultStore().getAiProposalPhoto(accountId, proposalId, photoId, Date.now()); }
export function getAiProposal(accountId: string, proposalId: string) { return defaultStore().getAiProposal(accountId, proposalId, Date.now()); }
export function decideAiProposal(accountId: string, proposalId: string, digest: string, approve: boolean) { return defaultStore().decideAiProposal(accountId, proposalId, digest, approve, Date.now()); }
export function aiOverview(accountId: string) { return defaultStore().aiOverview(accountId, Date.now()); }
export function registerAiClient(input: unknown) { return defaultStore().registerAiClient(input, Date.now()); }
export function aiClientPlatform(clientId: string, redirectUri: string) { return defaultStore().aiClientPlatform(clientId, redirectUri); }
export function allowAiConnection(accountId: string, request: { clientId: string; redirectUri: string; codeChallenge: string }) { return defaultStore().allowAiConnection(accountId, request, Date.now()); }
export function exchangeAiCode(input: { code: string; clientId: string; redirectUri: string; codeVerifier: string }) { return defaultStore().exchangeAiCode(input, Date.now()); }
export function refreshAiTokens(input: { refreshToken: string; clientId: string }) { return defaultStore().refreshAiTokens(input, Date.now()); }
export function readAiConnection(accessToken: string) { return defaultStore().readAiConnection(accessToken, Date.now()); }
export function revokeAiConnection(accountId: string, connectionId: string) { defaultStore().revokeAiConnection(accountId, connectionId); }
