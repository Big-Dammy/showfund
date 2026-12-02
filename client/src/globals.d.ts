declare module "*.css";
declare module "*.jpg";
declare module "*.png";
declare module "*.webp";
declare module "*.mjs" {
  export function buildStaticMapUrl(opts: Record<string, unknown>): string;
  export function mapsSearchUrl(place: Record<string, unknown>): string | null;
  export function mapsDirectionsUrl(
    destination: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): string | null;
  export function mountMap(
    container: HTMLElement,
    options: Record<string, unknown>,
    onUnavailable: () => void,
  ): { destroy: () => void; selectPlace: (index: number | null) => void } | null;
  export function mountPlaceListMap(
    container: HTMLElement,
    options: Record<string, unknown>,
    onUnavailable: () => void,
  ): { destroy: () => void; selectPlace: (index: number | null) => void } | null;
}
