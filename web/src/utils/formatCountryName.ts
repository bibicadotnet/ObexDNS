const displayNamesCache = new Map<string, Intl.DisplayNames | null>();

function getDisplayNames(locale: string): Intl.DisplayNames | null {
  const key = locale || "en";
  if (displayNamesCache.has(key)) {
    return displayNamesCache.get(key) ?? null;
  }
  let instance: Intl.DisplayNames | null = null;
  try {
    instance = new Intl.DisplayNames([key], { type: "region" });
  } catch {
    instance = null;
  }
  displayNamesCache.set(key, instance);
  return instance;
}

export function formatCountryName(countryCode: string, locale: string = "en"): string {
  if (!countryCode) return "";
  const upper = countryCode.toUpperCase().trim();
  if (upper === "ANYCAST") return "Anycast";
  try {
    return getDisplayNames(locale)?.of(upper) || countryCode;
  } catch {
    return countryCode;
  }
}
