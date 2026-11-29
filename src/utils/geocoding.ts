/**
 * Try to get country code from country name
 */
export function getCountryCode(countryName: string): string | undefined {
  if (!countryName) return undefined;

  const countryMap: Record<string, string> = {
    'netherlands': 'NL',
    'belgium': 'BE',
    'belgië': 'BE',
    'belgie': 'BE',
    'belgique': 'BE',
    'belgien': 'BE',
    'nederland': 'NL',
    'pays-bas': 'NL',
    'deutschland': 'DE',
    'duitsland': 'DE',
    'allemagne': 'DE',
    'frankrijk': 'FR',
    'frankreich': 'FR',
    'luxemburg': 'LU',
    'germany': 'DE',
    'france': 'FR',
    'united kingdom': 'GB',
    'uk': 'GB',
    'united states': 'US',
    'usa': 'US',
    'canada': 'CA',
    'spain': 'ES',
    'italy': 'IT',
    'portugal': 'PT',
    'austria': 'AT',
    'switzerland': 'CH',
    'luxembourg': 'LU',
    'denmark': 'DK',
    'sweden': 'SE',
    'norway': 'NO',
    'finland': 'FI',
    'poland': 'PL',
    'czech republic': 'CZ',
    'czechia': 'CZ',
    'ireland': 'IE',
    'australia': 'AU',
    'new zealand': 'NZ',
    'japan': 'JP',
    'south korea': 'KR',
    'korea': 'KR',
    'india': 'IN',
    'china': 'CN',
    'brazil': 'BR',
    'mexico': 'MX',
    'argentina': 'AR',
  };

  const normalized = countryName.trim().toLowerCase();
  if (countryMap[normalized]) return countryMap[normalized];
  // "België" / "Belgïe" / "Česko": compare without diacritics too.
  const folded = normalized.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return countryMap[folded];
}

export type GeocodedPoint = { lat: number; lng: number };

/**
 * Server-side Google geocode of a free-text address. Returns null when the
 * key is missing, the request fails or Google has no result — callers must
 * then treat the location as unknown (never as [0, 0]).
 */
export async function geocodeAddress(address: string): Promise<GeocodedPoint | null> {
  const query = typeof address === "string" ? address.trim() : "";
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!query || !apiKey) return null;
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(query)}&key=${apiKey}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return null;
    const data: any = await response.json();
    const location = data?.status === "OK" ? data.results?.[0]?.geometry?.location : null;
    const lat = Number(location?.lat);
    const lng = Number(location?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    return { lat, lng };
  } catch {
    return null;
  }
}

/** [0, 0] is the legacy "no coordinates" placeholder, never a real customer location. */
export function isUsableLngLat(coordinates: unknown): coordinates is [number, number] {
  if (!Array.isArray(coordinates) || coordinates.length !== 2) return false;
  const [lng, lat] = coordinates.map(Number);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return false;
  if (lng === 0 && lat === 0) return false;
  return lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90;
}
