// Map helpers for Ticketzila locations.
//
// Rendering uses Meta's map control (bundled HatchMaps, loaded in main.tsx)
// through the copied map_helpers module — never another tile source.
// Google Maps is used ONLY for the outbound "Get directions" / "Open in
// Google Maps" handoff links, built by the same helpers, exactly as the
// user asked: buyers tap through to Google Maps for turn-by-turn directions
// to the promoter's exact pin.

import {
mapsDirectionsUrl,
mapsSearchUrl,
mountMap,
} from "./map_helpers.mjs";

export type PlaceRef = {
  label: string;
  venue?: string;
  address?: string;
  locality?: string;
  region?: string;
  country?: string;
  lat?: number;
  lng?: number;
};

export type MapHandle = {
  destroy: () => void;
  selectPlace: (index: number | null) => void;
};

function toHelperPlace(place: PlaceRef): Record<string, unknown> {
  return {
    label: place.label,
    venue: place.venue,
    address: place.address,
    locality: place.locality,
    region: place.region,
    country: place.country,
    lat: place.lat,
    lng: place.lng,
  };
}

/** Google Maps directions link to this place (pin coordinates win). */
export function directionsUrl(
  place: PlaceRef,
  travelmode?: "driving" | "walking" | "bicycling" | "transit",
): string | null {
  return mapsDirectionsUrl(toHelperPlace(place), travelmode ? { travelmode } : {});
}

/** Google Maps search link for this place. */
export function placeSearchUrl(place: PlaceRef): string | null {
  return mapsSearchUrl(toHelperPlace(place));
}

/**
 * Mounts the interactive map showing `places` as pins. Selecting a pin (or
 * calling selectPlace) reports through onSelect. When the surface cannot
 * run the vector map (no WebGL / worker), onUnavailable fires and the
 * caller shows its address/list fallback instead.
 */
export function mountVenueMap(
  container: HTMLElement,
  places: PlaceRef[],
  onUnavailable: () => void,
  onSelect?: (index: number | null) => void,
): MapHandle | null {
  const options: Record<string, unknown> = {
    places: places.map(toHelperPlace),
    baseStyle: "light",
  };
  if (onSelect) options.onSelectPlace = onSelect;
  return mountMap(container, options, onUnavailable);
}

/** PlaceRef for an event's stored location (pin if dropped, else venue text). */
export function eventPlace(event: {
  venue: string;
  city: string;
  venueAddress: string;
  latitude: number | null;
  longitude: number | null;
}): PlaceRef {
  const hasPin = event.latitude != null && event.longitude != null;
  return {
    label: event.venue,
    venue: event.venue,
    address: event.venueAddress || undefined,
    locality: event.city,
    lat: hasPin ? (event.latitude as number) : undefined,
    lng: hasPin ? (event.longitude as number) : undefined,
  };
}
